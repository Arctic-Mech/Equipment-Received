/**
 * The push encryption, checked against an independent implementation.
 *
 * Ported from the Fantasy Contests site (scripts/push-check.ts), types removed.
 *
 * This is the part of the notification path that fails silently: if the
 * payload is encrypted even slightly wrong, the push service still accepts the
 * request and the phone simply never shows anything. So rather than trust that
 * the spec was read correctly, what this file encrypts is decrypted by
 * `http_ece` — the library the reference `web-push` package itself uses, vendored in
 * tests/vendor — and the VAPID token is verified with Node's own ECDSA.
 *
 *   node tests/push-check.mjs
 */
import { createECDH, createPublicKey, createVerify, generateKeyPairSync, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { fromBase64Url, sendPush, toBase64Url } from '../worker/webpush.js';

const ece = createRequire(import.meta.url)('./vendor/http_ece-1.2.0.cjs');

let pass = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) pass += 1;
  else failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
}

/*
 * A key pair made fresh for this run. The site's real signing key lives only
 * as a secret on the notification worker; the check needs a pair, not that one.
 */
const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwkPublic = pair.publicKey.export({ format: 'jwk' });
const VAPID_PUBLIC = Buffer.concat([
  Buffer.from([4]),
  Buffer.from(jwkPublic.x, 'base64url'),
  Buffer.from(jwkPublic.y, 'base64url'),
]).toString('base64url');
const VAPID_PRIVATE = pair.privateKey.export({ format: 'jwk' }).d;
const SUBJECT = 'https://arctic-mech.github.io/Equipment-Received/';

/* base64url round trip, which everything else rests on */
const sample = randomBytes(64);
check('base64url round trips', Buffer.from(fromBase64Url(toBase64Url(sample))).equals(sample));
check('base64url has no padding or unsafe characters', !/[+/=]/.test(toBase64Url(sample)));

/**
 * A subscriber, invented here so its private key is known and the message can
 * actually be decrypted at the other end.
 */
const subscriber = createECDH('prime256v1');
subscriber.generateKeys();
const authSecret = randomBytes(16);
const subscription = {
  endpoint: 'https://web.push.apple.com/fake-endpoint-for-this-check',
  keys: {
    p256dh: subscriber.getPublicKey().toString('base64url'),
    auth: authSecret.toString('base64url'),
  },
};

/* The request is captured rather than sent: nothing here touches the network. */
let captured = null;
globalThis.fetch = async (url, init) => {
  captured = { url: String(url), headers: init.headers, body: Buffer.from(init.body) };
  return { ok: true, status: 201 };
};

const payload = {
  title: '25-0150 Riverside Medical',
  body: '2 new arrivals: Ductwork, Grilles',
  url: '?job=25-0150',
  tag: 'job-25-0150',
};
const result = await sendPush(subscription, payload, { publicKey: VAPID_PUBLIC, privateKey: VAPID_PRIVATE, subject: SUBJECT });
check('send reports success', result.ok && result.status === 201);

if (!captured) {
  failures.push('no request was made');
} else {
  const sent = captured;
  check('posts to the subscription endpoint', sent.url === subscription.endpoint);
  check('declares aes128gcm', sent.headers['Content-Encoding'] === 'aes128gcm');
  check('sets a TTL', Number(sent.headers.TTL) > 0);

  /* ---- the payload really is readable by the subscriber, and only them ---- */
  let decrypted = '';
  try {
    // aes128gcm carries the sender's key in the body, so the receiver needs
    // only its own private key and the shared auth secret.
    decrypted = ece.decrypt(sent.body, { privateKey: subscriber, authSecret, version: 'aes128gcm' }).toString('utf8');
  } catch (error) {
    failures.push(`http_ece could not decrypt what we encrypted — ${error.message}`);
  }
  check('an independent implementation decrypts the payload', decrypted === JSON.stringify(payload),
    decrypted ? `got ${decrypted.slice(0, 80)}` : 'nothing came back');

  /* ---- the VAPID token ---- */
  const authorization = sent.headers.Authorization ?? '';
  check('authorization is a vapid token', authorization.startsWith('vapid t='));
  check('authorization carries the public key', authorization.includes(`k=${VAPID_PUBLIC}`));

  const token = authorization.slice('vapid t='.length).split(',')[0];
  const [headerPart, claimsPart, signaturePart] = token.split('.');
  const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString());
  const claims = JSON.parse(Buffer.from(claimsPart, 'base64url').toString());
  check('token is ES256', header.alg === 'ES256' && header.typ === 'JWT');
  // The audience is the push service, not the subscriber and not this site:
  // the usual cause of a 401 that is hard to read.
  check('audience is the push service origin', claims.aud === 'https://web.push.apple.com', claims.aud);
  check('token expires within a day', claims.exp > Date.now() / 1000 && claims.exp <= Date.now() / 1000 + 86400);
  check('token names a subject', typeof claims.sub === 'string' && claims.sub.length > 0);
  // Apple rejects a subject that is neither mailto: nor https:.
  check('subject is a URL Apple accepts', /^(mailto:|https:\/\/)/.test(claims.sub), claims.sub);

  // Verify the signature with Node rather than with the same code that made it.
  const raw = Buffer.from(fromBase64Url(VAPID_PUBLIC));
  const publicKey = createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33, 65).toString('base64url') },
    format: 'jwk',
  });
  const signature = Buffer.from(fromBase64Url(signaturePart));
  const verifier = createVerify('SHA256');
  verifier.update(`${headerPart}.${claimsPart}`);
  check('signature verifies against the public key', verifier.verify({ key: publicKey, dsaEncoding: 'ieee-p1363' }, signature));

  /* ---- a different subscriber must not be able to read it ---- */
  const stranger = createECDH('prime256v1');
  stranger.generateKeys();
  let leaked = false;
  try {
    ece.decrypt(sent.body, { privateKey: stranger, authSecret: randomBytes(16), version: 'aes128gcm' });
    leaked = true;
  } catch {
    leaked = false;
  }
  check('somebody else cannot decrypt it', !leaked);

  /* ---- each message is encrypted afresh ---- */
  const first = sent.body.toString('base64');
  captured = null;
  await sendPush(subscription, payload, { publicKey: VAPID_PUBLIC, privateKey: VAPID_PRIVATE, subject: SUBJECT });
  check('two sends of the same text differ', captured?.body.toString('base64') !== first);
}

/* ---- a dead subscription is reported, not thrown ---- */
globalThis.fetch = async () => ({ ok: false, status: 410 });
const dead = await sendPush(subscription, { a: 1 }, { publicKey: VAPID_PUBLIC, privateKey: VAPID_PRIVATE, subject: SUBJECT });
check('a gone subscription is flagged', !dead.ok && dead.gone);

globalThis.fetch = async () => { throw new Error('offline'); };
const offline = await sendPush(subscription, { a: 1 }, { publicKey: VAPID_PUBLIC, privateKey: VAPID_PRIVATE, subject: SUBJECT });
check('a network failure never throws', !offline.ok && !offline.gone);

/* ---- the key the site ships is a real P-256 public point ---- */
const shipped = (await import('node:fs')).readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8')
  .match(/const PUBLIC_KEY = '([^']+)'/)?.[1] ?? '';
const point = Buffer.from(shipped, 'base64url');
check('worker public key is an uncompressed P-256 point', point.length === 65 && point[0] === 4, `${point.length} bytes`);
const pushJs = (await import('node:fs')).readFileSync(new URL('../push.js', import.meta.url), 'utf8');
check('the app subscribes with the same public key the worker signs with', pushJs.includes(`'${shipped}'`));

console.log(`\n${pass} checks passed`);
if (failures.length > 0) {
  console.error(`${failures.length} FAILED:`);
  for (const failure of failures) console.error(`  ✗ ${failure}`);
  process.exit(1);
}
console.log('PASS  push-check');
