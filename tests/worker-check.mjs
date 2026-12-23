/**
 * The notification worker's queue handling, run against a fake Firestore REST API and fake push
 * services. Nothing touches the network.
 *
 * What it holds to: a message is claimed by exactly one run; dead devices are dropped; a blip at
 * a push service puts the message back; test messages and week-old messages go nowhere; a device
 * switched off (null) is not sent to; and on Cloudflare's free plan no run makes more than 50
 * outbound requests — anything past the budget waits for the next run instead of failing.
 *
 *   node tests/worker-check.mjs
 */
import { flush } from '../worker/index.js';
import { generateKeyPairSync, createECDH, randomBytes } from 'node:crypto';

let pass = 0;
const failures = [];
const check = (name, ok, detail) => { if (ok) pass += 1; else failures.push(`${name}${detail ? ` — ${detail}` : ''}`); };

const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwk = pair.publicKey.export({ format: 'jwk' });
const env = {
  VAPID_PRIVATE_KEY: pair.privateKey.export({ format: 'jwk' }).d,
  VAPID_PUBLIC_KEY: Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url'),
};

/* ---- a tiny Firestore: documents as plain objects, updateTime bumped on every write ---- */
let docs, clock, requests, pushes, pushStatus, raceOnce;
function reset() {
  docs = {}; clock = 1; requests = 0; pushes = []; pushStatus = () => 201; raceOnce = null;
}
const enc = (v) => {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return { integerValue: String(v) };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(enc) } };
  return { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x)])) } };
};
const dec = (v) => {
  if ('nullValue' in v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('arrayValue' in v) return (v.arrayValue.values ?? []).map(dec);
  return Object.fromEntries(Object.entries(v.mapValue.fields ?? {}).map(([k, x]) => [k, dec(x)]));
};
const unquote = (s) => s.replace(/^`|`$/g, '');
function write(path, data) { docs[path] = { data, updateTime: `t${clock++}` }; }

globalThis.fetch = async (url, init = {}) => {
  requests += 1;
  const u = new URL(url);
  if (u.hostname === 'firestore.googleapis.com') {
    const path = decodeURIComponent(u.pathname).split('/documents/')[1];
    const method = init.method ?? 'GET';
    if (method === 'GET') {
      const d = docs[path];
      if (!d) return { ok: false, status: 404, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ fields: enc(d.data).mapValue.fields, updateTime: d.updateTime }) };
    }
    // PATCH with an update mask and an optional precondition
    if (raceOnce && path === 'config/push-outbox' && u.searchParams.get('currentDocument.updateTime')) {
      const r = raceOnce; raceOnce = null; r();   // someone else writes between our read and our claim
    }
    const want = u.searchParams.get('currentDocument.updateTime');
    const cur = docs[path];
    if (want && (!cur || cur.updateTime !== want)) return { ok: false, status: 400, text: async () => 'FAILED_PRECONDITION' };
    const body = dec({ mapValue: { fields: JSON.parse(init.body).fields } });
    const data = structuredClone(cur?.data ?? {});
    for (const fp of u.searchParams.getAll('updateMask.fieldPaths')) {
      const segs = fp.split('.').map(unquote);
      let src = body, dst = data;
      for (let i = 0; i < segs.length - 1; i += 1) { src = src?.[segs[i]]; dst = dst[segs[i]] = dst[segs[i]] ?? {}; }
      const last = segs[segs.length - 1];
      if (src && last in src) dst[last] = src[last]; else delete dst[last];
    }
    write(path, data);
    return { ok: true, status: 200, text: async () => '' };
  }
  // a push service
  const status = pushStatus(url);
  pushes.push({ url, status });
  return { ok: status < 300, status };
};

function device(personId, n) {
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
  return { endpoint: `https://web.push.apple.com/${personId}-${n}`, deviceId: `${personId}-d${n}`,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } };
}
const now = () => new Date().toISOString();
const msg = (to, extra = {}) => ({ to, kind: 'arrival', title: 'T', body: 'B', url: '?job=25-0150', tag: 'job-25-0150', createdAt: now(), ...extra });

/* ---- 1. the plain case: everyone on the message is told on every device, once ---- */
reset();
write('config/push-subs', { subs: { p1: { a: device('p1', 1), b: device('p1', 2) }, p2: { a: device('p2', 1) } } });
write('config/push-outbox', { pending: { m1: msg(['p1', 'p2']) } });
let r = await flush(env);
check('every device on the message is sent to', r.delivered === 3 && pushes.length === 3, JSON.stringify(r));
check('the queue is empty afterwards', Object.keys(docs['config/push-outbox'].data.pending ?? {}).length === 0);
r = await flush(env);
check('a second run sends nothing more', r.claimed === 0 && pushes.length === 3);

/* ---- 2. a device switched off (null) is not sent to; nobody subscribed is fine ---- */
reset();
write('config/push-subs', { subs: { p1: { a: null, b: device('p1', 2) } } });
write('config/push-outbox', { pending: { m1: msg(['p1', 'p9']) } });
r = await flush(env);
check('a switched-off device is skipped', pushes.length === 1 && pushes[0].url.endsWith('p1-2'));
check('someone with no devices causes no error and no requeue', r.requeued === 0);

/* ---- 3. a dead device is removed; a blip puts the message back ---- */
reset();
write('config/push-subs', { subs: { p1: { a: device('p1', 1) }, p2: { a: device('p2', 1) } } });
write('config/push-outbox', { pending: { m1: msg(['p1', 'p2']) } });
pushStatus = (url) => (url.endsWith('p1-1') ? 410 : 201);
r = await flush(env);
check('a 410 device is deleted from the store', !docs['config/push-subs'].data.subs.p1.a, JSON.stringify(docs['config/push-subs'].data.subs.p1));
check('a 410 is not retried', r.requeued === 0);
reset();
write('config/push-subs', { subs: { p1: { a: device('p1', 1) } } });
write('config/push-outbox', { pending: { m1: msg(['p1']) } });
pushStatus = () => 503;
r = await flush(env);
check('a 503 puts the message back on the queue', r.requeued === 1 && !!docs['config/push-outbox'].data.pending.m1);
pushStatus = () => 201;
r = await flush(env);
check('and the next run delivers it', r.delivered === 1 && Object.keys(docs['config/push-outbox'].data.pending).length === 0);

/* ---- 4. test messages and stale ones go nowhere ---- */
reset();
write('config/push-subs', { subs: { p1: { a: device('p1', 1) } } });
write('config/push-outbox', { pending: {
  t: msg(['p1'], { kind: 'test' }),
  old: msg(['p1'], { createdAt: new Date(Date.now() - 3 * 86400000).toISOString() }) } });
r = await flush(env);
check('a test message and a 3-day-old message are dropped, not sent', pushes.length === 0 && r.dropped === 2, JSON.stringify(r));

/* ---- 5. two runs never both take the same message ---- */
reset();
write('config/push-subs', { subs: { p1: { a: device('p1', 1) } } });
write('config/push-outbox', { pending: { m1: msg(['p1']) } });
raceOnce = () => { const d = docs['config/push-outbox']; write('config/push-outbox', { pending: { ...d.data.pending, m2: msg(['p1']) } }); };
r = await flush(env);
check('a message arriving mid-claim is not lost: both go out', r.delivered === 2 && Object.keys(docs['config/push-outbox'].data.pending).length === 0, JSON.stringify(r));

/* ---- 6. the free plan's 50-request ceiling ---- */
reset();
const subs = {}; const to = [];
for (let i = 0; i < 70; i += 1) { subs[`p${i}`] = { a: device(`p${i}`, 1) }; to.push(`p${i}`); }
subs.q = { a: device('q', 1) };
write('config/push-subs', { subs });
write('config/push-outbox', { pending: { big: msg(to), small: msg(['q'], { createdAt: new Date(Date.now() + 1000).toISOString() }) } });
r = await flush(env);
check('one run stays under 50 outbound requests', requests <= 50, `${requests} requests`);
check('it sends what fits', r.delivered === 40, JSON.stringify(r));
const left = docs['config/push-outbox'].data.pending;
check('the people not reached are queued for next time, and only them',
  left.big && left.big.to.length === 30 && left.big.to[0] === 'p40', JSON.stringify(left.big?.to?.slice(0, 3)));
check('a later message waits its turn rather than being lost', !!left.small);
requests = 0; r = await flush(env);
check('the next run finishes the job, again under 50', requests <= 50 && r.delivered === 31 && Object.keys(docs['config/push-outbox'].data.pending).length === 0,
  `${requests} requests, ${JSON.stringify(r)}`);
const each = new Map(); for (const p of pushes) each.set(p.url, (each.get(p.url) ?? 0) + 1);
check('across both runs, nobody was told twice', [...each.values()].every((n) => n === 1) && each.size === 71, `${each.size} devices`);

console.log(`\n${pass} checks passed`);
if (failures.length) { console.error(`${failures.length} FAILED:`); failures.forEach((f) => console.error(`  ✗ ${f}`)); process.exit(1); }
console.log('PASS  worker-check');
