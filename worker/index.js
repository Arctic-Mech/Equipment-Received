/**
 * The notification sender, as a Cloudflare Worker.
 *
 * Adapted from the Fantasy Contests worker (worker/src/index.ts), which runs in production. The
 * claim / send / requeue / drop-dead-devices flow is that file's, unchanged. What is gone is what
 * only made sense there: who-may-notify-whom rules, the reminder and odds jobs, and the per-person
 * history document — this site already keeps that history, as the NEW marks on My Jobs, synced
 * per person through people/{id}.seenIds.
 *
 * Why a worker at all: the app cannot send a push itself — Apple's push service refuses a
 * browser's cross-origin request — and the email importer runs in GitHub Actions, which has no
 * signing key. Both leave each message in config/push-outbox and ping this worker, which sends it
 * within a second or two. A once-a-minute schedule drains the queue as well, so a ping that never
 * arrives costs a minute, not the message.
 *
 * A queued message:  { to: [personId], kind: 'arrival', title, body, url?, tag?, createdAt }
 * A device:          config/push-subs  subs.{personId}.{deviceId} = { endpoint, keys, deviceId }
 *                    (null = switched off on that device)
 */
import { sendPush } from './webpush.js';
import { DELETE, getDoc, patchDoc, PreconditionFailed } from './firestore.js';

/* The public half of this site's VAPID pair. The private half is the VAPID_PRIVATE_KEY secret,
   set on the worker once and never stored in this repository. Push subscriptions are bound to the
   key that made them, so this pair belongs to this site alone. */
const PUBLIC_KEY = 'BDfDvd_sySknDaxiINuZvaM1oc2Xy2ip4ihm3SreVjJ_LNanSWCu79YuIOdEFHo1As2-Kf8elWBinQwGMsL_9ng';
/* RFC 8292 lets the contact be a URL instead of an email address; the site itself is the contact. */
const SUBJECT = 'https://arctic-mech.github.io/Equipment-Received/';
const SITE = 'https://arctic-mech.github.io/Equipment-Received/';
const ORIGIN = 'https://arctic-mech.github.io';
const STALE_MS = 2 * 24 * 60 * 60 * 1000;

/* Cloudflare's free plan allows 50 outbound requests per run. Reading the queue and the devices,
   claiming, and the two tidy-up writes use about six of them, so at most this many sends go out
   per run; anything past it is put back and goes a minute later. On Workers Paid the limit is in
   the thousands, so a bigger number is safe there. */
const SEND_BUDGET = 40;

/**
 * Take what is queued, so that no other run can take it too.
 *
 * The removal only succeeds if the queue is exactly as it was read; if anyone
 * changed it meanwhile — a new message, or another run claiming first — read
 * again and retry. Whatever a run claims, it alone sends.
 */
async function claim() {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const { data, updateTime } = await getDoc('config/push-outbox');
    const pending = data.pending ?? {};
    const ids = Object.keys(pending).filter((id) => pending[id]);
    if (ids.length === 0 || !updateTime) return {};
    try {
      await patchDoc('config/push-outbox', ids.map((id) => [['pending', id], DELETE]), updateTime);
      return Object.fromEntries(ids.map((id) => [id, pending[id]]));
    } catch (error) {
      if (!(error instanceof PreconditionFailed)) throw error;
    }
  }
  return {};
}

export async function flush(env) {
  const claimed = await claim();
  // Oldest first, so whatever has to wait for the next run is the newest.
  const ids = Object.keys(claimed).sort((a, b) =>
    String(claimed[a]?.createdAt ?? '').localeCompare(String(claimed[b]?.createdAt ?? '')));
  const result = { claimed: ids.length, delivered: 0, failed: 0, gone: 0, requeued: 0, dropped: 0 };
  if (ids.length === 0) return result;

  const subsDoc = await getDoc('config/push-subs');
  const subs = subsDoc.data.subs ?? {};

  const gone = [];
  const requeue = [];
  let budget = SEND_BUDGET;

  for (const id of ids) {
    const item = claimed[id];
    if (!item || Date.now() - Date.parse(item.createdAt) > STALE_MS) { result.dropped += 1; continue; }
    // Test notifications are switched off for everyone. Nothing in this site sends one, and an
    // old or hand-made message that tries goes nowhere.
    if (item.kind === 'test') { result.dropped += 1; continue; }

    const payload = {
      title: item.title,
      body: item.body,
      url: `${SITE}${(item.url ?? '').replace(/^\//, '')}`,
      icon: `${SITE}icon-192.png`,
      tag: item.tag,
    };

    const to = [...new Set(item.to ?? [])];
    const sentTo = [];
    let retry = false;
    for (const key of to) {
      // [key it is stored under, record]. A dead device is deleted by that key, not by the deviceId
      // written inside the record: the two are always equal when the app wrote them, but the key
      // is what actually exists.
      const devices = Object.entries(subs[key] ?? {}).filter(([, record]) => record && record.endpoint);
      // Out of room this run. The one exception is a run that has sent nothing yet, so a person
      // with more devices than the whole budget is never stuck on the queue for good.
      if (devices.length > budget && budget < SEND_BUDGET) break;
      budget -= devices.length;
      sentTo.push(key);
      await Promise.all(devices.map(async ([slot, record]) => {
        const sent = await sendPush(record, payload, {
          // env.VAPID_PUBLIC_KEY exists only so the checks can sign with a throwaway pair;
          // the deployed worker has no such variable and uses this site's own key.
          publicKey: env.VAPID_PUBLIC_KEY || PUBLIC_KEY,
          privateKey: env.VAPID_PRIVATE_KEY,
          subject: SUBJECT,
        });
        if (sent.ok) result.delivered += 1;
        else if (sent.gone) {
          result.gone += 1;
          gone.push([['subs', key, slot], DELETE]);
        } else {
          result.failed += 1;
          if (sent.status === 0 || sent.status >= 500 || sent.status === 429) retry = true;
        }
      }));
    }
    // People not reached this run — out of budget — go back on the queue for the next one.
    const left = to.filter((key) => !sentTo.includes(key));
    // A blip at the push service puts the whole message back. Someone already told may be told
    // again; the shared tag means the phone replaces the notification rather than adding one.
    if (retry || left.length) {
      requeue.push([['pending', id], { ...item, to: retry ? to : left }]);
      result.requeued += 1;
    }
  }

  await Promise.all([
    gone.length ? patchDoc('config/push-subs', gone) : Promise.resolve(),
    requeue.length ? patchDoc('config/push-outbox', requeue) : Promise.resolve(),
  ]);
  return result;
}

const cors = {
  'Access-Control-Allow-Origin': ORIGIN,
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    // The ping carries nothing: it only says "look at the queue now", so
    // anyone sending one can do no more than make a send happen sooner.
    if (url.pathname === '/flush' && request.method === 'POST') {
      try {
        return Response.json(await flush(env), { headers: cors });
      } catch (error) {
        return Response.json({ error: String(error) }, { status: 500, headers: cors });
      }
    }
    return new Response('ok', { headers: cors });
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(flush(env).catch(() => undefined));
  },
};
