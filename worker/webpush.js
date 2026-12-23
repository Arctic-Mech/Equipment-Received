/**
 * Sending a Web Push message.
 *
 * Copied from the Fantasy Contests site (src/lib/push/webpush.ts), where it runs in production.
 * Only the TypeScript annotations were removed; tests/push-check.mjs proves the logic is the
 * same by decrypting what it produces with http_ece, the library the reference web-push package
 * uses.
 *
 * Push is the one way to reach somebody for free: there is no per-message cost
 * the way there is with SMS, and a site saved to the Home Screen can receive
 * them on an iPhone since iOS 16.4. What it needs is a signed, encrypted
 * request to the push service the subscriber's browser nominated.
 *
 * Two specs are implemented here, both in WebCrypto, so this file runs unchanged in a browser,
 * in Node and in a Cloudflare Worker:
 *
 *   - RFC 8292 (VAPID): a short-lived ES256 token identifying the sender.
 *   - RFC 8291: the payload is encrypted end to end with a key derived from
 *     the subscriber's own public key, so the push service relays the message
 *     without being able to read it.
 *
 * The signing (private) key never ships to the browser: it is a secret on the worker. The
 * browser only needs fromBase64Url, to hand the public key to pushManager.subscribe().
 */

const encoder = new TextEncoder();

/* ------------------------------------------------------------- base64url -- */

export function toBase64Url(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(value) {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
  return out;
}

function concat(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/* ------------------------------------------------------------------ HKDF -- */

async function hmac(key, data) {
  const imported = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, data));
}

/** One round of HKDF, which is all RFC 8291 ever needs. */
async function hkdf(salt, ikm, info, length) {
  const prk = await hmac(salt, ikm);
  const okm = await hmac(prk, concat(info, Uint8Array.of(1)));
  return okm.slice(0, length);
}

/* ------------------------------------------------------------------ VAPID -- */

/**
 * The `Authorization: vapid` token.
 *
 * `aud` is the push service's origin — not the subscriber, and not this site.
 * Getting that wrong is the usual cause of a 401 from a push service.
 */
async function vapidHeader(endpoint, publicKey, privateKey, subject) {
  const audience = new URL(endpoint).origin;
  const header = { typ: 'JWT', alg: 'ES256' };
  const claims = {
    aud: audience,
    // Twelve hours; the spec caps this at 24 and services reject longer.
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
    sub: subject,
  };
  const unsigned = `${toBase64Url(encoder.encode(JSON.stringify(header)))}.${toBase64Url(
    encoder.encode(JSON.stringify(claims)),
  )}`;

  const raw = fromBase64Url(publicKey);
  const key = await crypto.subtle.importKey(
    'jwk',
    {
      kty: 'EC',
      crv: 'P-256',
      // The public point is uncompressed: 0x04 || x || y.
      x: toBase64Url(raw.slice(1, 33)),
      y: toBase64Url(raw.slice(33, 65)),
      d: privateKey,
      ext: true,
    },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    encoder.encode(unsigned),
  );
  return `vapid t=${unsigned}.${toBase64Url(signature)}, k=${publicKey}`;
}

/* -------------------------------------------------------------- encryption -- */

/** RFC 8291: encrypt `payload` so only this subscriber can read it. */
async function encrypt(subscription, payload) {
  const userPublic = fromBase64Url(subscription.keys.p256dh);
  const authSecret = fromBase64Url(subscription.keys.auth);

  // A fresh key pair per message, as the spec requires.
  const ephemeral = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const ephemeralPublic = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));

  const userKey = await crypto.subtle.importKey(
    'raw',
    userPublic,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: userKey }, ephemeral.privateKey, 256),
  );

  // The key derivation is keyed by the subscriber's auth secret, which is why
  // the push service cannot decrypt what it relays.
  const keyInfo = concat(encoder.encode('WebPush: info'), Uint8Array.of(0), userPublic, ephemeralPublic);
  const ikm = await hkdf(authSecret, shared, keyInfo, 32);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const contentKey = await hkdf(salt, ikm, encoder.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode('Content-Encoding: nonce\0'), 12);

  const aesKey = await crypto.subtle.importKey('raw', contentKey, 'AES-GCM', false, ['encrypt']);
  // 0x02 is the final-record delimiter; no padding beyond it.
  const plaintext = concat(encoder.encode(payload), Uint8Array.of(2));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, plaintext),
  );

  // Header: salt | record size (4) | key id length (1) | key id | ciphertext
  const recordSize = new Uint8Array(4);
  new DataView(recordSize.buffer).setUint32(0, 4096);
  return concat(salt, recordSize, Uint8Array.of(ephemeralPublic.length), ephemeralPublic, ciphertext);
}

/* ------------------------------------------------------------------- send -- */

/**
 * Deliver one notification. Never throws: one person whose subscription has
 * expired must not stop everybody else being told.
 *
 * Resolves to { ok, status, gone }; gone is true when the push service says this subscription
 * is dead for good.
 */
export async function sendPush(subscription, payload, options) {
  try {
    const body = await encrypt(subscription, JSON.stringify(payload));
    const authorization = await vapidHeader(
      subscription.endpoint,
      options.publicKey,
      options.privateKey,
      options.subject,
    );
    const response = await fetch(subscription.endpoint, {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(options.ttlSeconds ?? 24 * 60 * 60),
      },
      body: body,
    });
    return {
      ok: response.ok,
      status: response.status,
      // 404 and 410 are the push service saying this endpoint is retired.
      gone: response.status === 404 || response.status === 410,
    };
  } catch {
    return { ok: false, status: 0, gone: false };
  }
}
