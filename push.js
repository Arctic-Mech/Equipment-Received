/* ============================================================================
   Push notifications, the browser half.

   Ported from the Fantasy Contests site (src/lib/push/notify.ts), where it runs in production.
   What changed: plain JS instead of TypeScript, this site's Firestore handle is passed in rather
   than imported, a person is keyed by their people/{id}, and switching a device off writes null
   (the worker skips nulls) because this site's Firestore build has no deleteField.

   The browser only ever subscribes and queues. It cannot send: Apple's push service refuses a
   browser's cross-origin request outright, so a phone has no way to post to another phone's
   endpoint. Instead the app leaves the message in config/push-outbox and pings the notification
   worker (worker/), which signs and delivers it within a second or two; the worker also checks
   the queue every minute in case a ping is lost. No signing key ships here: only the public half
   is needed to subscribe, and the private half is a secret on the worker.
   ============================================================================ */
import { doc, setDoc } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore.js";
import { fromBase64Url } from "./worker/webpush.js";

/** The public half of this site's VAPID pair; subscriptions are bound to it. */
export const VAPID_PUBLIC_KEY = 'BDfDvd_sySknDaxiINuZvaM1oc2Xy2ip4ihm3SreVjJ_LNanSWCu79YuIOdEFHo1As2-Kf8elWBinQwGMsL_9ng';

/** Messages waiting for the sender. */
export const OUTBOX_DOC = "push-outbox";
const SUBS_DOC = "push-subs";
/** The worker that sends them (worker/, on this site's own Cloudflare account). If a ping is
    lost, the worker's once-a-minute check sends the message anyway. */
export const SENDER_URL = "https://equipment-received-push.arctic-equipment.workers.dev";

/**
 * Tell the sender to look at the queue now. Carries nothing, so it can do no
 * harm; if it is lost the worker's once-a-minute check sends the message anyway.
 */
function pingSender(){
  if(!SENDER_URL) return;
  try{ void fetch(`${SENDER_URL}/flush`, { method:"POST", keepalive:true }).catch(()=>undefined); }
  catch(_){ /* the minute-by-minute check will pick it up */ }
}

/* --------------------------------------------------------------- support -- */

export function isStandalone(){
  return navigator.standalone===true || window.matchMedia("(display-mode: standalone)").matches;
}
function isApple(){
  // iPadOS reports itself as a Mac, so a touch screen is what tells them apart.
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform==="MacIntel" && navigator.maxTouchPoints>1);
}
const INSTALL_FIRST = "On iPhone, put this on your Home Screen first, then open it from the icon.";

/**
 * Whether this device can be notified, and what is in the way if not:
 *   { state: "ready" | "needs-install" | "unsupported" | "denied", reason? }
 * The answer people most need is the iPhone one: the site has to be on the Home Screen first.
 * That is Apple's rule, not a choice made here, and saying so plainly beats a dead switch.
 */
export function pushSupport(){
  if(typeof window==="undefined") return { state:"unsupported", reason:"Not a browser." };
  if(!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)){
    if(isApple() && !isStandalone()) return { state:"needs-install", reason:INSTALL_FIRST };
    return { state:"unsupported", reason:"This browser can't show notifications." };
  }
  if(isApple() && !isStandalone()) return { state:"needs-install", reason:INSTALL_FIRST };
  if(Notification.permission==="denied")
    return { state:"denied", reason:"Notifications are blocked for this site. Turn them back on in your phone's Settings." };
  return { state:"ready" };
}

/* ------------------------------------------------------------ the worker -- */

let registration=null;
/**
 * Register the service worker. Called on every launch, not just when someone opts in, and asks
 * for an update each time, so a fix to sw.js reaches a Home Screen app nobody ever closes.
 * Relative to the page, so it lands at /Equipment-Received/sw.js on GitHub Pages.
 */
export async function registerWorker(){
  if(registration) return registration;
  if(!("serviceWorker" in navigator)) return null;
  registration=await navigator.serviceWorker.register("sw.js", { scope:"./" });
  try{ await registration.update(); }catch(_){ /* offline: the next launch tries again */ }
  return registration;
}
async function worker(){
  const r=await registerWorker();
  await navigator.serviceWorker.ready;
  return r;
}

/* ------------------------------------------------------------- the store -- */

/** Which device this is, so one person can be reached on several (phone and office PC). */
export function deviceId(){
  const K="er_push_device";
  try{
    let id=localStorage.getItem(K);
    if(!id){ id=Array.from(crypto.getRandomValues(new Uint8Array(9)),b=>b.toString(16).padStart(2,"0")).join(""); localStorage.setItem(K,id); }
    return id;
  }catch(_){ return "nostore"; }
}

/** Whether this device is currently opted in. */
export async function isSubscribed(){
  if(pushSupport().state!=="ready") return false;
  try{
    const existing=await (await worker()).pushManager.getSubscription();
    return existing!==null && Notification.permission==="granted";
  }catch(_){ return false; }
}

/**
 * Turn notifications on for this device.
 *
 * Must be called straight from a tap: Apple only grants permission in response
 * to a real gesture, and a request made any other way is refused outright.
 */
export async function subscribe(db, personId){
  const support=pushSupport();
  if(support.state!=="ready") return { ok:false, reason:support.reason };
  if(!personId) return { ok:false, reason:"Pick your name first." };

  const permission=await Notification.requestPermission();
  if(permission!=="granted") return { ok:false, reason:"Notifications weren't allowed." };

  try{
    const registered=await worker();
    const existing=await registered.pushManager.getSubscription();
    const subscription=existing || await registered.pushManager.subscribe({
      // Required, and the only value any browser accepts.
      userVisibleOnly:true,
      applicationServerKey:fromBase64Url(VAPID_PUBLIC_KEY),
    });
    const raw=subscription.toJSON();
    if(!raw.endpoint || !raw.keys || !raw.keys.p256dh || !raw.keys.auth)
      return { ok:false, reason:"This browser didn't return a usable subscription." };
    const id=deviceId();
    const record={ endpoint:raw.endpoint, keys:{ p256dh:raw.keys.p256dh, auth:raw.keys.auth },
      deviceId:id, label:isApple()?"iPhone/iPad":(/Android/.test(navigator.userAgent)?"Android":"Computer"),
      savedAt:new Date().toISOString() };
    // Keyed by device, so a phone and a laptop are both reached and opting in twice on one
    // device does not double up.
    await setDoc(doc(db,"config",SUBS_DOC), { subs:{ [personId]:{ [id]:record } } }, { merge:true });
    return { ok:true };
  }catch(e){
    return { ok:false, reason:(e && e.message) || "Couldn't turn notifications on." };
  }
}

/** Turn them off again, on this device only. */
export async function unsubscribe(db, personId){
  try{
    const existing=await (await worker()).pushManager.getSubscription();
    if(existing) await existing.unsubscribe();
  }catch(_){ /* even if the browser will not let go, stop sending to it */ }
  try{
    if(!personId) return;
    await setDoc(doc(db,"config",SUBS_DOC), { subs:{ [personId]:{ [deviceId()]:null } } }, { merge:true });
  }catch(_){ /* the next send drops a dead endpoint anyway */ }
}

/* -------------------------------------------------------------- sending -- */

function newId(){
  return Array.from(crypto.getRandomValues(new Uint8Array(9)),b=>b.toString(16).padStart(2,"0")).join("");
}

/**
 * Queue a notification for some people: { title, body, url?, tag? }.
 *
 * Each message is written under its own random key with a merge, so two people
 * logging at the same moment cannot overwrite each other, and the sender can
 * remove exactly what it delivered without touching anything that arrived
 * meanwhile. Never throws: an arrival that can't be announced is still logged.
 */
export async function notifyPeople(db, personIds, message, kind="arrival"){
  const to=[...new Set((personIds||[]).filter(Boolean))];
  if(!to.length) return false;
  const item={ to, kind, title:message.title, body:message.body,
    ...(message.url?{url:message.url}:{}), ...(message.tag?{tag:message.tag}:{}),
    createdAt:new Date().toISOString() };
  try{
    await setDoc(doc(db,"config",OUTBOX_DOC), { pending:{ [newId()]:item } }, { merge:true });
    pingSender();
    return true;
  }catch(_){ return false; }
}
