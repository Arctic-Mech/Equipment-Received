/* ============================================================================
   Superintendent console — manpower assignment + tracking across every job.

   Standalone: its own page, its own Firestore collections (all prefixed `su`),
   its own dark styles. It shares only the Firebase project, the signed-in
   identity (er_user), the member list (people) and the job numbers/names the
   main app already knows from equipment data.

   Visibility: this page is not linked from anywhere and is not mentioned in the
   admin screens. Anyone who is not the superintendent gets a 404 and the console
   is never rendered. That is a UI gate, not a security boundary — the real lock
   is the Firestore rules on the su* collections.

   Model:
     suJobs/{jobNumber}  one doc per job: foreman, PM, address, start time,
                         notes, status.
     suCrew/{id}         the roster. Each person carries a classification
                         (foreman | journeyman | apprentice), an optional
                         address, and the FOREMAN they have been sent to
                         ("" = on the bench). A foreman instead carries the
                         jobs he runs.
     suMarks/{id}        a day flag on a job: extra help, less help, or a
                         critical day (shutdown, inspection, pour…).

   Men are sent to a foreman, not to a job. A foreman often runs more than one
   job and moves his own men between them day to day, off the site, so the only
   number the superintendent sets is how many men each foreman has. Jobs still
   carry everything else about themselves: who runs them, the PM, the address,
   the days to watch. A worker is with exactly one foreman, so sending him to
   another takes him off the first — the site asks before it does that.

   Apprentice ratio (checked per foreman, and shown only when it is broken):
     - the first 4 apprentices need 1 journeyman each,
     - every apprentice after that needs 3 more journeymen.
============================================================================ */
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-app.js";
import { getFirestore, initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
         collection, onSnapshot, doc, setDoc, deleteDoc, serverTimestamp }
  from "https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore.js";
import { esc, normJob, isRealJob, MON } from "./format.js";
import { isSuper } from "./super-access.js";

const DOW = ["Mon","Tue","Wed","Thu","Fri","Sat","Sun"];
const SCHED_WEEKS = 4;                      // how far the schedule looks ahead
const KINDS = {
  extra:    { lbl:"Extra help",   short:"help",  sign:"+" },
  less:     { lbl:"Less help",    short:"help",  sign:"−" },
  critical: { lbl:"Critical day", short:"",      sign:"" },
};
const STATUSES = [["active","Active"],["upcoming","Upcoming"],["complete","Complete"]];
/* Crew classifications. A foreman is journey-level, so foremen count on the journeyman side of
   the apprentice ratio — they're just tracked apart so you can see who runs each job. */
const CLS = { fm:{lbl:"Foreman",badge:"FM"}, jw:{lbl:"Journeyman",badge:"JW"}, app:{lbl:"Apprentice",badge:"APP"} };
const clsOf = c => (c && CLS[c.cls]) ? c.cls : "jw";
const isApp = c => clsOf(c)==="app";
const isFm  = c => clsOf(c)==="fm";

/* ---------- tiny DOM helpers ---------- */
const $ = id => document.getElementById(id);
const rid = () => "s"+Math.random().toString(36).slice(2,9);
function toast(msg){ const h=$("svToastHost"); if(!h) return; const d=document.createElement("div");
  d.textContent=msg; h.appendChild(d); setTimeout(()=>d.remove(), 2600); }

/* ---------- Firebase (same project + offline cache as the rest of the app) ---------- */
const firebaseConfig={apiKey:"AIzaSyBwf2lyLcJWz8qfuEHn76-tIbOm117Tltg",authDomain:"equipment-received.firebaseapp.com",projectId:"equipment-received",storageBucket:"equipment-received.firebasestorage.app",messagingSenderId:"164676400073",appId:"1:164676400073:web:552cc0e3dcc8e06951ae18"};
let db=null, fbReady=false;
try{
  const app=initializeApp(firebaseConfig);
  try{ db=initializeFirestore(app,{localCache:persistentLocalCache({tabManager:persistentMultipleTabManager()})}); }
  catch(e){ db=getFirestore(app); }
  fbReady=true;
}catch(e){ console.error("FB",e); }

let fbDead=false;
const DEAD_RE=/terminated|failed-precondition|INTERNAL ASSERTION|persistence/i;
function fbIsDead(e){ return !!e && (e.code==="failed-precondition" || DEAD_RE.test(String(e.message||e.code||e))); }
function fbNote(e,where){ console.error("firestore",where||"",e);
  if(fbDead||!fbIsDead(e)) return; fbDead=true;
  const bar=document.createElement("div"); bar.className="fb-dead";
  bar.innerHTML=`<span>The connection to the database stopped. Nothing you saved is lost — it just can't reach the server until this page is reloaded.</span>`;
  const b=document.createElement("button"); b.textContent="Reload now"; b.onclick=()=>location.reload();
  bar.appendChild(b); document.body.appendChild(bar);
}

/* ---------- identity + the gate ---------- */
function loadUser(){ try{ const n=JSON.parse(localStorage.getItem("er_user")||localStorage.getItem("er_name")||"null"); return (n&&n.first)?n:null; }catch(e){ return null; } }
const USER=loadUser();

/* ---------- dates ---------- */
function isoD(d){ return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`; }
function mondayOf(d){ const x=new Date(d); const off=(x.getDay()+6)%7; x.setDate(x.getDate()-off); x.setHours(0,0,0,0); return x; }
function addDays(iso,n){ const d=new Date(iso+"T00:00:00"); d.setDate(d.getDate()+n); return isoD(d); }
const TODAY = isoD(new Date());
const WEEK0 = isoD(mondayOf(new Date()));
function dObj(iso){ return new Date(iso+"T00:00:00"); }
function dowOf(iso){ return (dObj(iso).getDay()+6)%7; }
function shortDate(iso){ const d=dObj(iso); return MON[d.getMonth()]+" "+d.getDate(); }
function dowShort(iso){ return DOW[dowOf(iso)]; }
function daysFromToday(iso){ return Math.round((dObj(iso)-dObj(TODAY))/86400000); }
function relDay(iso){ const n=daysFromToday(iso);
  return n===0?"Today":n===1?"Tomorrow":n<0?`${-n}d ago`:`in ${n}d`; }
function prettyTime(t){ // "07:00" -> "7:00 AM"
  if(!t) return ""; const m=/^(\d{1,2}):(\d{2})$/.exec(t); if(!m) return t;
  let h=+m[1]; const ap=h>=12?"PM":"AM"; h=h%12||12; return `${h}:${m[2]} ${ap}`; }

/* ---------- live state ---------- */
let SU_JOBS=[], SU_CREW=[], SU_MARKS=[], PEOPLE=[], LA_WEEKS=[];
let JOBDIR={}, JOBDIR_SRC={arrivals:{},rentals:{},toolRentals:{}};
let loaded={jobs:false,crew:false,marks:false};
let TAB="board", viewJob=null;
let jobGroup="foreman";          // the Jobs tab opens grouped by who runs each job
const SV_OPEN=new Set();         // which folded sections on a job are open, kept across redraws

function rebuildJobDir(){ const m={}; ["arrivals","rentals","toolRentals"].forEach(k=>{
  Object.entries(JOBDIR_SRC[k]).forEach(([n,name])=>{ if(name) m[n]=name; else if(!(n in m)) m[n]=""; }); }); JOBDIR=m; }
function ingestJobs(key,snap){ const m={}; snap.forEach(d=>{ const v=d.data(); const num=normJob(v.jobNumber||"");
  if(!isRealJob(num)) return; const nm=String(v.jobName||"").trim(); if(nm||!(num in m)) m[num]=nm||m[num]||""; });
  JOBDIR_SRC[key]=m; rebuildJobDir(); render(); }

function startSync(){
  if(!fbReady){ loaded={jobs:true,crew:true,marks:true}; render(); return; }
  onSnapshot(collection(db,"suJobs"), s=>{ const l=[]; s.forEach(d=>l.push({id:d.id,...d.data()})); SU_JOBS=l; loaded.jobs=true;
      adoptAskedJobs(); render(); },
    e=>{ loaded.jobs=true; fbNote(e,"suJobs"); render(); });
  onSnapshot(collection(db,"suCrew"), s=>{ const l=[]; s.forEach(d=>l.push({id:d.id,...d.data()})); SU_CREW=l; loaded.crew=true; render(); },
    e=>{ loaded.crew=true; fbNote(e,"suCrew"); render(); });
  onSnapshot(collection(db,"suMarks"), s=>{ const l=[]; s.forEach(d=>l.push({id:d.id,...d.data()})); SU_MARKS=l; loaded.marks=true; render(); },
    e=>{ loaded.marks=true; fbNote(e,"suMarks"); render(); });
  /* The foremen already say how many people they need, day by day, on their look-aheads.
     That is the number to plan to, so it is read straight from there. */
  onSnapshot(collection(db,"laWeeks"), s=>{ const l=[]; s.forEach(d=>l.push({id:d.id,...d.data()})); LA_WEEKS=l;
      adoptAskedJobs(); render(); },
    e=>fbNote(e,"laWeeks"));
  onSnapshot(collection(db,"people"), s=>{ const l=[]; s.forEach(d=>{const v=d.data();
    l.push({id:d.id,first:v.first||"",last:v.last||"",email:v.email||""});}); PEOPLE=l; render(); },
    e=>{ fbNote(e,"people"); render(); });
  onSnapshot(collection(db,"arrivals"),    s=>ingestJobs("arrivals",s),    e=>fbNote(e,"arrivals"));
  onSnapshot(collection(db,"rentals"),     s=>ingestJobs("rentals",s),     e=>fbNote(e,"rentals"));
  onSnapshot(collection(db,"toolRentals"), s=>ingestJobs("toolRentals",s), e=>fbNote(e,"toolRentals"));
  setTimeout(()=>{ if(!loaded.jobs||!loaded.crew||!loaded.marks){ loaded={jobs:true,crew:true,marks:true}; render(); } }, 4000);
}

/* ---------- writes ----------
   The change goes into the on-screen list first, then to Firestore. The Firestore promise only
   settles once the server has the write, which on a phone with a weak signal can take a while —
   waiting on it is what made a new job or crew member not show up until the page was refreshed.
   The snapshot that comes back later simply confirms what is already on screen. */
function upsertLocal(list,rec){ const i=list.findIndex(x=>x.id===rec.id);
  if(i<0) list.push({...rec}); else list[i]={...list[i],...rec}; }
function dropLocal(list,id){ const i=list.findIndex(x=>x.id===id); if(i>=0) list.splice(i,1); }
/* A foreman putting a job on his look-ahead is the first anyone here hears of it. Rather than
   leaving it to show up only under "asked for", it joins the job list on its own, marked active,
   with whatever name the equipment side knows. Only ever added, never changed afterwards —
   once it is on the board it is the superintendent's to edit. */
const adopted=new Set();
function adoptAskedJobs(){
  if(!loaded.jobs) return;                       // wait until the real job list has arrived
  Object.keys(askedByJob().byJob).forEach(num=>{
    if(!num || jobByNum(num) || adopted.has(num)) return;
    adopted.add(num);
    saveJob({id:num, jobNumber:num, jobName:JOBDIR[num]||"", foreman:"", pm:"",
             address:"", startTime:"", notes:"", status:"active", fromLookAhead:true});
  });
}
function saveJob(j){ upsertLocal(SU_JOBS,j); render();
  if(!fbReady) return Promise.resolve();
  const {id,...rest}=j; return setDoc(doc(db,"suJobs",id),{...rest,updatedAt:serverTimestamp()})
    .catch(e=>{ fbNote(e,"saveJob"); toast("Couldn't save"); }); }
function saveCrew(c){ upsertLocal(SU_CREW,c); render();
  if(!fbReady) return Promise.resolve();
  const {id,...rest}=c; return setDoc(doc(db,"suCrew",id),{...rest,updatedAt:serverTimestamp()})
    .catch(e=>{ fbNote(e,"saveCrew"); toast("Couldn't save"); }); }
function saveMark(m){ upsertLocal(SU_MARKS,m); render();
  if(!fbReady) return Promise.resolve();
  const {id,...rest}=m; return setDoc(doc(db,"suMarks",id),{...rest,updatedAt:serverTimestamp()})
    .catch(e=>{ fbNote(e,"saveMark"); toast("Couldn't save"); }); }
/* Every job is run by a foreman, so putting someone classed Foreman on a job fills that job's
   foreman line in for you. The line stays editable by hand, for a foreman who isn't on the roster. */
/* A job can have several foremen on it, but one of them runs it — that is the name on the job.
   The first foreman added takes it with no questions asked. A second one does not quietly push
   the first aside: the job is listed as needing a decision, and one tap settles it. */
function syncForeman(rec){
  if(!isFm(rec)) return Promise.resolve(false);
  const ps=[];
  jobsOf(rec).forEach(num=>{ const j=jobByNum(num); if(!j) return;
    const lead=(j.foreman||"").trim();
    if(!lead){ j.foreman=rec.name; ps.push(saveJob(j)); }                   // first one in, no question
    else if(nameKey(lead)!==nameKey(rec.name) && !j.leadAsk){               // a second one: now it's a question
      j.leadAsk=true; ps.push(saveJob(j)); } });
  return Promise.all(ps);
}
/* Sending a man to a foreman. A man is with exactly one foreman, so sending him to a second one
   takes him off the first — somebody was counting on him this week, so that is asked about before
   it happens, not afterwards. The man's `fm` is the only thing written: which of the foreman's
   jobs he stands on is the foreman's own business, settled off the site. */
function assignToForeman(p, fmName){
  const had=fmOf(p);
  const go=()=>{ const rec={...p, fm:fmName, jobs:[]}; delete rec.job;
    saveCrew(rec).then(render);
    toast(had ? `${p.name}: off ${had}, now with ${fmName}` : `${p.name} is with ${fmName}`); };
  if(had && nameKey(had)!==nameKey(fmName)){
    confirmModal(`Take ${p.name} off ${had}?`,
      `${p.name} is with ${had} right now. Sending him to ${fmName} pulls him away from ${had}.`,
      `Yes, send him to ${fmName}`, go);
  } else go();
}
/* Off every foreman — back on the bench, waiting to be sent somewhere. */
function benchMan(p){ const rec={...p, fm:"", jobs:[]}; delete rec.job;
  saveCrew(rec).then(render); toast(`${p.name} is on the bench`); }
function setLeadForeman(num,name){ const j=jobByNum(num); if(!j) return;
  j.foreman=name; j.leadAsk=false; saveJob(j); toast(`${name} runs ${num}`); }
/* Everyone who could be running this job: the foremen on the crew, plus whoever is named on it
   (which may be somebody who isn't on the roster at all). */
function foremanChoices(j){
  const names=foremenOn(j.id).map(p=>p.name);
  const lead=(j.foreman||"").trim();
  if(lead && !names.some(n=>nameKey(n)===nameKey(lead))) names.unshift(lead);
  return [...new Map(names.map(n=>[nameKey(n),n])).values()];
}
/* only unsettled while a second foreman has turned up and nobody has said who runs it since */
const needsLead = j => !!j.leadAsk && foremanChoices(j).length>1;
const delCrew = id => { dropLocal(SU_CREW,id); render();
  return fbReady ? deleteDoc(doc(db,"suCrew",id)).catch(e=>fbNote(e,"delCrew")) : Promise.resolve(); };
const delMark = id => { dropLocal(SU_MARKS,id); render();
  return fbReady ? deleteDoc(doc(db,"suMarks",id)).catch(e=>fbNote(e,"delMark")) : Promise.resolve(); };
const delJob  = id => { dropLocal(SU_JOBS,id); render();
  return fbReady ? deleteDoc(doc(db,"suJobs",id)).catch(e=>fbNote(e,"delJob")) : Promise.resolve(); };

/* ---------- the apprentice ratio ----------
   First 4 apprentices: 1 journeyman each. Each apprentice beyond 4: 3 more journeymen. */
function maxApprentices(jw){ if(jw<=0) return 0; if(jw<=4) return jw; return 4+Math.floor((jw-4)/3); }
function jwNeededFor(app){ if(app<=0) return 0; if(app<=4) return app; return 4+3*(app-4); }
function ratioFor(jw,app){
  const max=maxApprentices(jw);
  return { jw, app, max, ok:app<=max, over:Math.max(0,app-max),
           needJw:Math.max(0,jwNeededFor(app)-jw), headroom:Math.max(0,max-app) };
}
function ratioMeter(r){
  const cap=Math.max(r.max,r.app,1);
  const fill=Math.min(r.app,r.max)/cap*100, over=Math.max(0,r.app-r.max)/cap*100;
  const cls = !r.ok ? "bad" : (r.app>0 && r.headroom===0 ? "tight" : "");
  const lbl = !r.ok ? `OVER BY ${r.over} · NEED ${r.needJw} MORE JW`
            : `${r.app} / ${r.max} APPRENTICE${r.max===1?"":"S"} ALLOWED`;
  return `<div class="ratio ${cls}"><div class="ratio-bar"><i class="fill" style="width:${fill.toFixed(1)}%"></i><i class="over" style="width:${over.toFixed(1)}%"></i></div><div class="ratio-lbl">${lbl}</div></div>`;
}
function ratioChip(r){
  if(r.app===0 && r.jw===0) return `<span class="chip dim"><i class="dot"></i>No crew</span>`;
  if(!r.ok) return `<span class="chip crit"><i class="dot"></i>Over ratio</span>`;
  if(r.headroom===0) return `<span class="chip warn"><i class="dot"></i>At limit</span>`;
  return `<span class="chip ok"><i class="dot"></i>In ratio</span>`;
}

/* ---------- derived ---------- */
const activeCrew   = () => SU_CREW.filter(c=>c.active!==false);
/* One person, one row on the roster — but they can be on more than one job. Older records held
   a single `job`, so those are read as a one-job list. */
const jobsOf       = c => Array.isArray(c&&c.jobs) ? c.jobs.filter(Boolean)
                        : ((c&&c.job) ? [c.job] : []);
/* names are matched loosely, so "Rolly  Banks" and "rolly banks" are the same man */
const nameKey      = n => String(n||"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
const crewByName   = (n,skipId) => activeCrew().find(c=>c.id!==skipId && nameKey(c.name)===nameKey(n));
const crewOn       = num => activeCrew().filter(c=>jobsOf(c).includes(num));
/* Which foreman a man has been sent to. Records written before men were sent to foremen held the
   job instead; those read as "with whoever runs that job", so nothing has to be re-entered. */
const fmOf = p => {
  if(!p || isFm(p)) return "";
  if(typeof p.fm === "string") return p.fm.trim();
  const first=jobsOf(p)[0], j=first?jobByNum(first):null;
  return j ? foremanOf(j) : "";
};
/* A foreman's crew: his men, and the foreman himself, because he is a pair of hands too. */
const crewFor      = name => name ? activeCrew().filter(p=>!isFm(p) && nameKey(fmOf(p))===nameKey(name)) : [];
const crewWith     = name => { const me=name?activeCrew().filter(p=>isFm(p)&&nameKey(p.name)===nameKey(name)):[];
  return me.concat(crewFor(name)); };
const unassigned   = () => activeCrew().filter(c=>!isFm(c) && !fmOf(c));
/* Every foreman the board knows: the ones on the roster, plus anyone named as running a job. */
function foremanNames(){
  const out=[], seen=new Set();
  const add=n=>{ const k=nameKey(n); if(!n||!k||seen.has(k)) return; seen.add(k); out.push(String(n).trim()); };
  activeCrew().filter(isFm).forEach(p=>add(p.name));
  SU_JOBS.forEach(j=>String(foremanOf(j)||"").split(",").forEach(n=>add(n.trim())));
  return out.sort((a,b)=>a.toLowerCase()<b.toLowerCase()?-1:1);
}
const runsJob      = (name,j) => !!name && String(foremanOf(j)||"").split(",").some(n=>nameKey(n)===nameKey(name));
const jobsRunBy    = name => SU_JOBS.filter(j=>runsJob(name,j)).map(j=>j.id);
/* Every job a foreman is on: the ones named on him, and the ones naming him. The two can differ
   while a second foreman has turned up on a job and nobody has said yet who runs it. */
const fmAllJobs    = name => { const p=activeCrew().find(x=>isFm(x)&&nameKey(x.name)===nameKey(name));
  return [...new Set([...(p?jobsOf(p):[]), ...jobsRunBy(name)])].sort(); };
/* A foreman's name opens his three-week look-ahead — the sheet he fills in himself, read only.
   The board knows foremen by name, so the name is matched to a people record, and failing that to
   whoever has been writing sheets under it. A foreman with neither is left as plain text. */
function fmHref(name){
  const k=nameKey(name); if(!k) return "";
  const p=PEOPLE.find(x=>nameKey((x.first+" "+x.last).trim())===k);
  const w=p?null:LA_WEEKS.find(x=>nameKey(x.foremanName||"")===k);
  const id=p?p.id:(w?w.foremanId:"");
  return id ? `lookahead.html?foreman=${encodeURIComponent(id)}` : "";
}
const fmLink = name => { const h=fmHref(name);
  return h ? `<a class="fmlink" href="${esc(h)}">${esc(name)}</a>` : esc(name); };
/* The board and the Jobs tab are both read foreman by foreman, so both group the same way:
   one block per foreman in name order, with the jobs nobody runs last. */
function groupByForeman(jobs){
  const groups=new Map();
  jobs.forEach(j=>{ const f=foremanOf(j)||""; const k=f?nameKey(f):"";
    if(!groups.has(k)) groups.set(k,{name:f,jobs:[]});
    groups.get(k).jobs.push(j); });
  return [...groups.values()].sort((a,b)=>
    (!a.name)-(!b.name) || (a.name.toLowerCase()<b.name.toLowerCase()?-1:1));
}
/* What a foreman's fold says while it is shut, and the link out to his look-ahead beside it. */
function fmFoldMeta(g){
  if(!g.name) return `${g.jobs.length} job${g.jobs.length===1?"":"s"} · nobody sent`;
  const on=crewWith(g.name).length, r=ratioFmFor(g.name);
  const people=activeCrew().filter(p=>nameKey(p.name)===nameKey(g.name));
  return `${g.jobs.length} job${g.jobs.length===1?"":"s"} · ${on} with him`
    + (people.length?"":` · <span class="muted">not on the roster</span>`)
    + (on&&!r.ok?` <span class="chip crit"><i class="dot"></i>Over ratio</span>`:"");
}
const fmFoldLink = name => { const h=name?fmHref(name):"";
  return h ? `<a class="fmlink foldlink" href="${esc(h)}">Look-ahead ›</a>` : ""; };
/* fm / jw / app split, plus jl = journey-level (foremen + journeymen), which is the number the
   apprentice ratio is measured against. */
const crewCounts   = list => { const fm=list.filter(isFm).length, app=list.filter(isApp).length;
  return { fm, jw:list.length-fm-app, app, jl:list.length-app }; };
/* The ratio is a foreman's problem, not a job's: his apprentices work under his journeymen
   whichever of his jobs they are standing on today. */
const countsFor    = name => crewCounts(crewWith(name));
const ratioFmFor   = name => { const c=countsFor(name); return ratioFor(c.jl,c.app); };
/* the little "1 FM / 3 JW / 2 APP" readout; FM is only shown when there is one */
/* Laid out with real spaces rather than a flex gap. A flex box makes every piece its own line
   to innerText, so "2 JW / 3 APP" came out of a copy, a screen reader or a test as
   "2\nJW\n/\n3\nAPP" — the same way a margin alone once turned 7 and 5 JW into "75 JW". */
const splitHTML    = c => `<span class="split">${c.fm?`${c.fm} <i>FM</i> <span class="sep">/</span> `:""}${c.jw} <i>JW</i> <span class="sep">/</span> ${c.app} <i>APP</i></span>`;
const clsBadge     = p => `<span class="cls ${clsOf(p)}">${CLS[clsOf(p)].badge}</span>`;
/* foremen first, then journeymen, then apprentices; alphabetical inside each */
const clsRank      = p => clsOf(p)==="fm"?0:clsOf(p)==="app"?2:1;
const foremenOn    = num => crewOn(num).filter(isFm);
/* the typed-in name wins; if it's blank, fall back to whoever on the roster is classed foreman here */
const foremanOf    = j => (j.foreman||"").trim() || foremenOn(j.id).map(p=>p.name).join(", ");
const marksOn      = num => SU_MARKS.filter(m=>m.job===num).sort((a,b)=>a.date<b.date?-1:1);
const marksOnDay   = iso => SU_MARKS.filter(m=>m.date===iso);
const jobByNum     = num => SU_JOBS.find(j=>j.id===num);
const jobNameFor   = num => { const j=jobByNum(num); return (j&&j.jobName)||JOBDIR[normJob(num||"")]||""; };
const sortedJobs   = () => SU_JOBS.slice().sort((a,b)=>{
  const rank=s=>s==="complete"?2:s==="upcoming"?1:0;
  const d=rank(a.status)-rank(b.status); return d!==0?d:(a.id<b.id?-1:1); });
function nextMarkFor(num){ return marksOn(num).filter(m=>m.date>=TODAY)[0]||null; }
function memberNames(){ return PEOPLE.slice()
  .map(p=>(p.first+" "+p.last).trim()).filter(Boolean)
  .sort((a,b)=>a.toLowerCase()<b.toLowerCase()?-1:1); }

/* ---------- member picker ----------
   iPhones and iPads barely support <datalist>: the suggestions either never appear or land in a
   one-line strip tucked under iOS's own AutoFill bar, which is why the member list looked missing
   on a phone. So the names are drawn into the page as big tappable buttons instead. Same thing on
   a phone, a tablet and a laptop — and you can still type a name that isn't on the list. */
const PICK_MAX = 12;
function pickerHTML(inputId, value, placeholder, extra){
  return `<input class="in" id="${inputId}" ${extra||""} value="${esc(value||"")}" placeholder="${esc(placeholder||"Name")}"
      autocomplete="off" autocapitalize="words" autocorrect="off" spellcheck="false">
    <div class="pickrow" id="${inputId}Pick"></div>`;
}
function wirePicker(inputId){
  const inp=$(inputId), box=$(inputId+"Pick"); if(!inp||!box) return;
  const names=memberNames();
  /* Nothing is suggested until a letter is typed — then the matching members appear as buttons.
     Picking one is optional: a name nobody on the site has is saved exactly as typed. */
  const draw=()=>{
    const v=inp.value.trim(), q=v.toLowerCase();
    if(!q){ box.innerHTML=""; return; }
    if(!names.length){ box.innerHTML=`<span class="pick-none">Nobody has signed in to the equipment site yet, so there is nobody to suggest. Type the name.</span>`; return; }
    const all=names.filter(n=>n.toLowerCase().includes(q));
    const hits=all.slice(0,PICK_MAX);
    if(hits.length===1 && hits[0].toLowerCase()===q){ box.innerHTML=""; return; }   // already picked
    box.innerHTML = hits.map(n=>`<button type="button" class="pick" data-pick="${esc(n)}">${esc(n)}</button>`).join("")
      + (hits.length ? (all.length>hits.length?`<span class="pick-none">+${all.length-hits.length} more — keep typing to narrow it down.</span>`:"")
                     : `<span class="pick-none">Nobody on the site matches. "${esc(v)}" will be saved as typed.</span>`);
    box.querySelectorAll("[data-pick]").forEach(b=>{
      /* Don't let the field lose focus: blurring it saves and redraws the page, which would pull
         the button out from under the finger before the tap finished. */
      b.onmousedown=e=>e.preventDefault();
      b.onclick=()=>{
        inp.value=b.dataset.pick; draw();
        inp.dispatchEvent(new Event("change",{bubbles:true}));   // so the job form saves it
      };
    });
  };
  inp.oninput=draw; draw();
}
/* Sending someone to a foreman: type the name, and anyone on the roster who matches comes up as a
   button, saying under each one who they are with now. Nothing is listed until a letter is typed,
   so the panel stays short however big the roster gets. A name nobody matches offers to add that
   person to the roster and send them straight to this foreman. */
function wireAssignPicker(fmName, avail, already){
  const inp=$("svAssignIn"), box=$("svAssignInPick"); if(!inp||!box) return;
  const sub=p=>{ const with_=fmOf(p);
    return CLS[clsOf(p)].lbl + (with_?` · with ${with_}`:" · bench"); };
  const draw=()=>{
    const v=inp.value.trim(), q=v.toLowerCase();
    if(!q){ box.innerHTML=""; return; }
    const all=avail.filter(p=>String(p.name||"").toLowerCase().includes(q));
    const hits=all.slice(0,PICK_MAX);
    // Someone already with this foreman isn't in `avail`, so say so rather than offer them twice.
    const here=(already||[]).filter(p=>String(p.name||"").toLowerCase().includes(q));
    box.innerHTML = hits.map(p=>`<button type="button" class="pick" data-svassign="${esc(p.id)}">${esc(p.name)}`
        +`<span class="pick-sub">${esc(sub(p))}</span></button>`).join("")
      + (hits.length
          ? (all.length>hits.length?`<span class="pick-none">+${all.length-hits.length} more — keep typing to narrow it down.</span>`:"")
          : here.length
            ? `<span class="pick-none">${esc(here.map(p=>p.name).join(", "))} ${here.length===1?"is":"are"} already with ${esc(fmName)}.</span>`
            : `<button type="button" class="pick add" id="svAssignNew">Add "${esc(v)}" to the roster and send to ${esc(fmName)}</button>`);
    /* Don't let the field lose focus before the tap lands: blurring redraws the page. */
    box.querySelectorAll("[data-svassign]").forEach(b=>{ b.onmousedown=e=>e.preventDefault();
      b.onclick=()=>{ const p=avail.find(x=>x.id===b.dataset.svassign); if(!p) return;
        // Empty the box and let go of it: the page can't redraw while a field here has focus.
        inp.value=""; box.innerHTML=""; inp.blur();
        assignToForeman(p, fmName); }; });
    const add=$("svAssignNew");
    if(add){ add.onmousedown=e=>e.preventDefault();
      add.onclick=()=>{ inp.value=""; box.innerHTML=""; inp.blur(); crewModal(null,fmName,v); }; }
  };
  inp.oninput=draw;
}
/* A section folded away until it is wanted. State lives in SV_OPEN so a redraw keeps it as it was.
   `extra` rides alongside the fold's own button — a real link can't live inside one. */
function svFold(key, title, meta, innerHTML, openByDefault, extra){
  const open = SV_OPEN.has(key) || (openByDefault && !SV_OPEN.has("!"+key));
  return `<div class="sv-panel"><div class="sv-foldrow${open?" open":""}">
      <button class="sv-fold" data-svfold="${esc(key)}">
      <h2>${esc(title)}</h2>${meta?`<span class="sv-gmeta">${meta}</span>`:""}
      <span class="chev">${open?"▾":"▸"}</span></button>${extra||""}</div>${open?innerHTML:""}</div>`;
}
function jobDatalist(){ const nums=[...new Set([...Object.keys(JOBDIR),...SU_JOBS.map(j=>j.id)])].sort();
  return `<datalist id="svJobNums">${nums.map(n=>`<option value="${esc(n)}">${esc(jobNameFor(n))}</option>`).join("")}</datalist>`; }

function markHTML(m,withJob){
  const k=KINDS[m.kind]||KINDS.extra;
  const body = m.kind==="critical"
    ? `Critical day${m.note?` <span class="mnote">· ${esc(m.note)}</span>`:""}`
    : `<b>${k.sign}${Number(m.n)||1}</b> ${k.short}${m.note?` <span class="mnote">· ${esc(m.note)}</span>`:""}`;
  return `<span class="mark ${k.cls}">${withJob?`<b>${esc(m.job)}</b> `:""}${body}</span>`;
}

/* ---------- what the foremen have asked for ----------
   Each foreman keeps one rolling three-week look-ahead with a crew count per job per day. The
   number to staff a job to in a given week is the biggest single day that week — that is the day
   everyone has to be there. Two foremen on the same job add together. */
function askedByJob(){
  const latest=new Map();                       // one live sheet per foreman, the newest they have
  LA_WEEKS.forEach(w=>{ const cur=latest.get(w.foremanId);
    if(!cur || String(w.weekStart||"")>String(cur.weekStart||"")) latest.set(w.foremanId,w); });
  /* byJob[job][date] is the headcount; splitJob[job][date] is the same number broken into
     journeymen and apprentices, because the foreman asks for each separately. A row from an older
     sheet has no trade level on it and counts as journeymen. */
  const byJob={}, splitJob={}, who={};
  latest.forEach(w=>{ (w.tasks||[]).forEach(t=>{
    const job=normJob(t.job||""); if(!job) return;
    const cls=(t.cls==="app")?"app":"jw";
    const days=Array.isArray(t.days)?t.days:[];
    for(let i=0;i<21;i++){ const n=Number(days[i])||0; if(!n) continue;
      const d=addDays(w.weekStart,i);
      (byJob[job]=byJob[job]||{})[d]=(byJob[job][d]||0)+n;
      const sp=(splitJob[job]=splitJob[job]||{});
      (sp[d]=sp[d]||{jw:0,app:0})[cls]+=n;
      (who[job]=who[job]||[]).indexOf(w.foremanName||"")<0 && who[job].push(w.foremanName||""); } }); });
  return {byJob, splitJob, who};
}
function peakInWeek(byDate,monday){ let m=0;
  for(let i=0;i<7;i++){ const n=(byDate||{})[addDays(monday,i)]||0; if(n>m) m=n; } return m; }
/* The trade split on that biggest day — the day the number comes from. */
function peakSplit(byDate,splitByDate,monday){ let m=0, best=null;
  for(let i=0;i<7;i++){ const d=addDays(monday,i), n=(byDate||{})[d]||0;
    if(n>m){ m=n; best=(splitByDate||{})[d]||null; } }
  return best||{jw:0,app:0}; }
const splitText = sp => [sp.jw?`${sp.jw} JW`:"", sp.app?`${sp.app} APP`:""].filter(Boolean).join(" + ");
/* Every calendar week any foreman has ever planned crew on this job, oldest first — what was
   asked for before, what is being asked for now, and what is coming. A foreman's sheet covers
   three weeks, so the same calendar week turns up on three successive sheets; the newest sheet
   that covers a week is the plan that replaced the older ones, so that is the one that counts. */
function jobAskHistory(num){
  const best=new Map();                       // "<monday>|<foremanId>" → the newest plan for it
  LA_WEEKS.forEach(w=>{
    const sheet=String(w.weekStart||""); if(!sheet) return;
    const rows=(w.tasks||[]).filter(t=>normJob(t.job||"")===num);
    if(!rows.length) return;
    for(let wk=0;wk<3;wk++){
      let peak=0, mix={jw:0,app:0};
      for(let d=0;d<7;d++){ const i=wk*7+d; let jw=0, app=0;
        rows.forEach(t=>{ const n=Number((t.days||[])[i])||0; if(!n) return;
          if(t.cls==="app") app+=n; else jw+=n; });
        if(jw+app>peak){ peak=jw+app; mix={jw,app}; } }
      if(!peak) continue;                     // nothing planned on this job that week
      const monday=addDays(sheet,wk*7), k=monday+"|"+(w.foremanId||"");
      const cur=best.get(k); if(cur && String(cur.from)>=sheet) continue;
      best.set(k,{monday, name:w.foremanName||"—", peak, mix, from:sheet});
    }
  });
  return [...best.values()].sort((a,b)=>
    a.monday<b.monday?-1:a.monday>b.monday?1:(a.name.toLowerCase()<b.name.toLowerCase()?-1:1));
}
const weekRangeLabel = mon => `${shortDate(mon)} – ${shortDate(addDays(mon,6))}`;
const ASK_WEEKS = 3;
const askWeeks = () => Array.from({length:ASK_WEEKS},(_,i)=>addDays(WEEK0,i*7));
/* What each foreman's look-ahead asks of HIM, day by day: his jobs added together, because the
   men he is sent are his to move between them. Returns byFm[name][date] and the trade split. */
function askedByForeman(){
  const latest=new Map();
  LA_WEEKS.forEach(w=>{ const cur=latest.get(w.foremanId);
    if(!cur || String(w.weekStart||"")>String(cur.weekStart||"")) latest.set(w.foremanId,w); });
  const byFm={}, splitFm={}, jobsFm={};
  latest.forEach(w=>{ const name=String(w.foremanName||"").trim(); if(!name) return;
    (w.tasks||[]).forEach(t=>{
      const job=normJob(t.job||""); if(!job) return;
      const cls=(t.cls==="app")?"app":"jw", days=Array.isArray(t.days)?t.days:[];
      for(let i=0;i<21;i++){ const n=Number(days[i])||0; if(!n) continue;
        const d=addDays(w.weekStart,i);
        (byFm[name]=byFm[name]||{})[d]=(byFm[name][d]||0)+n;
        const sp=(splitFm[name]=splitFm[name]||{});
        (sp[d]=sp[d]||{jw:0,app:0})[cls]+=n;
        (jobsFm[name]=jobsFm[name]||new Set()).add(job); } }); });
  return {byFm, splitFm, jobsFm};
}
/* Foremen who need more men this week or next than they have been sent. */
function shortfalls(){
  const {byFm,splitFm,jobsFm}=askedByForeman(); const out=[];
  Object.keys(byFm).forEach(name=>{
    const have=crewWith(name).length;
    for(let w=0;w<2;w++){ const mon=addDays(WEEK0,w*7), need=peakInWeek(byFm[name],mon);
      if(need>have){ out.push({foreman:name, week:w, need, have, short:need-have,
        jobs:[...(jobsFm[name]||[])].sort(),
        mix:splitText(peakSplit(byFm[name],splitFm[name],mon))}); return; } }
  });
  return out.sort((a,b)=>b.short-a.short);
}

/* ========================================================================== *
   RENDER
 * ========================================================================== */
const TABS=[["board","Today"],["asked","Asked for"],["jobs","Jobs"],["crew","My people"],["schedule","Calendar"]];
function renderNav(){
  const n=shortfalls().length;
  $("svNav").innerHTML=TABS.map(([k,l])=>`<button data-svtab="${k}" class="${TAB===k?"on":""}">${l}${
    k==="asked"&&n?`<i class="count">${n}</i>`:""}</button>`).join("");
}
function render(){
  if(!isSuper(USER)) return;
  // don't rebuild the DOM out from under a field being typed in
  const ae=document.activeElement;
  if(ae && /INPUT|TEXTAREA|SELECT/.test(ae.tagName) && $("svMain").contains(ae)) return;
  renderNav();
  const d=new Date();
  $("svToday").innerHTML=`<b>${DOW[dowOf(TODAY)]} ${shortDate(TODAY)}</b>${d.getFullYear()}`;
  if(!loaded.jobs||!loaded.crew){ $("svMain").innerHTML=`<div class="sv-panel"><div class="sv-empty">Loading…</div></div>`; return; }
  if(TAB==="board")    return renderBoard();
  if(TAB==="jobs")     return viewJob?renderJobDetail(viewJob):renderJobList();
  if(TAB==="crew")     return renderCrew();
  if(TAB==="schedule") return renderSchedule();
  if(TAB==="asked")    return renderAsked();
}

/* ---------------- BOARD ----------------
   Three tiles that are always true, and problem tiles only when there is a problem. The apprentice
   ratio is almost never an issue, so it is not shown at all unless a foreman has gone over it. */
function renderBoard(){
  const jobs=sortedJobs().filter(j=>j.status!=="complete");
  const dep=crewCounts(activeCrew().filter(c=>isFm(c)?jobsOf(c).length:fmOf(c)));
  // The ratio belongs to a foreman now — his apprentices work under his journeymen, wherever he
  // stands them today — so it is checked once per foreman, not once per job.
  const over=foremanNames().filter(n=>crewWith(n).length && !ratioFmFor(n).ok);
  const noFm=jobs.filter(j=>!foremanOf(j));
  const twoFm=jobs.filter(needsLead);
  const horizon=addDays(TODAY,14);
  const crit=SU_MARKS.filter(m=>m.kind==="critical"&&m.date>=TODAY&&m.date<=horizon);
  const todays=marksOnDay(TODAY).sort((a,b)=>(a.kind==="critical"?-1:1)-(b.kind==="critical"?-1:1));

  let h=`<div class="sv-stats">
    <div class="sv-stat acc"><div class="k">Jobs running</div><div class="v">${jobs.filter(j=>j.status!=="upcoming").length}</div><div class="m">${jobs.filter(j=>j.status==="upcoming").length} coming up</div></div>
    <div class="sv-stat ok"><div class="k">Out working</div><div class="v">${dep.jl+dep.app}</div><div class="m">${dep.fm} FM · ${dep.jw} JW · ${dep.app} APP</div></div>
    <div class="sv-stat"><div class="k">On the bench</div><div class="v">${unassigned().length}</div><div class="m">not with a foreman</div></div>
    ${crit.length?`<div class="sv-stat crit"><div class="k">Days to watch</div><div class="v">${crit.length}</div><div class="m">next 2 weeks</div></div>`:""}
    ${over.length?`<div class="sv-stat crit"><div class="k">Too many apprentices</div><div class="v">${over.length}</div><div class="m">needs more journeymen</div></div>`:""}
  </div>`;

  // what needs doing right now — empty most days, and that is the point
  const attention=[];
  shortfalls().slice(0,5).forEach(s=>{
    attention.push(`<div class="markrow">
      <span class="chip crit"><i class="dot"></i>${s.short} short</span>
      <span><b>${fmLink(s.foreman)}</b> asked for ${s.need}${s.mix?` (${esc(s.mix)})`:""} ${s.week===0?"this week":"next week"},
      ${s.have} with him now${s.jobs.length?` — ${esc(s.jobs.join(", "))}`:""}.</span></div>`); });
  noFm.forEach(j=>{
    attention.push(`<div class="markrow" data-svjob="${esc(j.id)}" style="cursor:pointer">
      <span class="chip warn"><i class="dot"></i>Foreman</span>
      <span><span class="jobno">${esc(j.id)}</span> <span class="muted">${esc(jobNameFor(j.id))}</span> — nobody is running this job yet.</span></div>`); });
  twoFm.forEach(j=>{
    attention.push(`<div class="markrow" data-svjob="${esc(j.id)}" style="cursor:pointer">
      <span class="chip warn"><i class="dot"></i>Who runs it</span>
      <span><span class="jobno">${esc(j.id)}</span> <span class="muted">${esc(jobNameFor(j.id))}</span> —
      ${foremenOn(j.id).length} foremen on this job. Pick the one running it.</span></div>`); });
  over.forEach(n=>{ const r=ratioFmFor(n);
    attention.push(`<div class="markrow">
      <span class="chip crit"><i class="dot"></i>Over ratio</span>
      <span><b>${fmLink(n)}</b> has ${r.over} too many apprentices. Needs ${r.needJw} more journeyman${r.needJw===1?"":"men"}.</span></div>`); });
  todays.forEach(m=>{ attention.push(`<div class="markrow"><span class="when">Today</span>${markHTML(m,true)}
      <span class="muted">${esc(jobNameFor(m.job))}</span></div>`); });

  h+=`<div class="sv-panel"><div class="sv-ph"><h2>Needs you today</h2>${attention.length?`<span class="sub">${attention.length}</span>`:""}</div>
    <div class="sv-pb">${attention.length?attention.join(""):`<div class="sv-empty">Nothing to deal with. Every job has someone running it and nothing is flagged for today.</div>`}</div></div>`;

  /* The board is read foreman by foreman, so the jobs sit in his folder, shut until he is the one
     you came for. His crew and his jobs are on the folder itself, so it rarely has to be opened. */
  h+=`<div class="sv-panel"><div class="sv-ph"><h2>Jobs</h2>
      <span class="sub">tap a foreman to see his jobs</span></div>`;
  if(!jobs.length) h+=`<div class="sv-pb"><div class="sv-empty">No jobs yet. Add one on the Jobs tab.</div></div>`;
  h+=`</div>`;
  groupByForeman(jobs).forEach(g=>{
    const rows=g.jobs.map(j=>{ const nx=nextMarkFor(j.id);
      return `<tr class="row" data-svjob="${esc(j.id)}">
        <td><div class="jobno">${esc(j.id)}</div><div class="jobnm">${esc(jobNameFor(j.id)||"—")}</div></td>
        <td data-l="Starts" class="num muted">${j.startTime?esc(prettyTime(j.startTime)):"—"}</td>
        <td data-l="Coming up">${nx?`<span class="when muted num" style="margin-right:6px">${esc(relDay(nx.date))}</span>${markHTML(nx,false)}`:`<span class="muted">—</span>`}</td>
      </tr>`; }).join("");
    h+=svFold("bfm-"+(g.name?nameKey(g.name):"none"), g.name||"Nobody runs these yet",
      fmFoldMeta(g),
      `<div class="sv-tw"><table class="sv-t stack"><thead><tr>
        <th>Job</th><th>Starts</th><th>Coming up</th></tr></thead><tbody>${rows}</tbody></table></div>`,
      false, fmFoldLink(g.name));
  });
  $("svMain").innerHTML=h;
}

/* ---------------- JOBS ---------------- */
/* Inside a foreman's block the crew is on the heading, because it is his and not the job's. The
   flat list has to carry it per row, so there it says whose crew it is. */
function jobRowHTML(j, withForeman){
  const st=(STATUSES.find(s=>s[0]===(j.status||"active"))||STATUSES[0])[1];
  const lead=foremanOf(j), c=countsFor(lead), r=ratioFor(c.jl,c.app);
  return `<tr class="row" data-svjob="${esc(j.id)}">
    <td><div class="jobno">${esc(j.id)}</div><div class="jobnm">${esc(jobNameFor(j.id)||"—")}</div></td>
    <td data-l="Status"><span class="chip ${j.status==="complete"?"dim":j.status==="upcoming"?"acc":"ok"}"><i class="dot"></i>${st}</span></td>
    ${withForeman?`<td data-l="Runs it">${lead?fmLink(lead):`<span class="chip warn"><i class="dot"></i>Nobody</span>`}</td>
      <td data-l="His crew">${lead?splitHTML(c):`<span class="muted">—</span>`}${lead&&!r.ok?` <span class="chip crit"><i class="dot"></i>Over ratio</span>`:""}</td>`:""}
    <td data-l="PM">${j.pm?esc(j.pm):`<span class="muted">—</span>`}</td>
    <td data-l="Address" class="addr">${j.address?esc(j.address):`<span class="muted">—</span>`}</td>
  </tr>`;
}
function jobTableHTML(jobs, withForeman){
  return `<div class="sv-tw"><table class="sv-t stack"><thead><tr>
      <th>Job</th><th>Status</th>${withForeman?"<th>Runs it</th><th>His crew</th>":""}<th>Project manager</th><th>Address</th>
    </tr></thead><tbody>${jobs.map(j=>jobRowHTML(j,withForeman)).join("")}</tbody></table></div>`;
}
/* The board is read foreman by foreman — "what is Rolly running" — so that is how it opens. The
   flat list is still a tap away for when a job number is all you have. */
function renderJobList(){
  const jobs=sortedJobs();
  let h=`<div class="sv-panel"><div class="sv-ph"><h2>Jobs</h2>
      <div class="sv-ph-r">
        <div class="seg two" id="svJobGroup">
          <button data-svgroup="foreman" class="${jobGroup==="foreman"?"on":""}">By foreman</button>
          <button data-svgroup="all" class="${jobGroup==="all"?"on":""}">All jobs</button>
        </div>
        <button class="btn sm" id="svAddJob">+ Add job</button></div></div>`;
  if(!jobs.length){
    h+=`<div class="sv-pb"><div class="sv-empty">No jobs yet. Add the first one.</div></div></div>`;
    $("svMain").innerHTML=h; return;
  }
  if(jobGroup!=="foreman"){ h+=jobTableHTML(jobs,true)+`</div>`; $("svMain").innerHTML=h; return; }
  h+=`</div>`;

  /* Every foreman starts folded shut. The list of foremen, each with his job count and how many
     men are with him, is the whole page at a glance; you open the one you came for. */
  groupByForeman(jobs).forEach(g=>{
    h+=svFold("fmg-"+(g.name?nameKey(g.name):"none"), g.name||"Nobody runs these yet",
      fmFoldMeta(g), jobTableHTML(g.jobs,false), false, fmFoldLink(g.name));
  });
  $("svMain").innerHTML=h;
}

/* What the foremen's look-aheads say about this job: the weeks already gone, this week, and the
   weeks ahead. Past weeks are folded away — what is coming is what has to be staffed. */
function askPanelHTML(num, have){
  const rows=jobAskHistory(num);
  if(!rows.length) return `<div class="sv-panel"><div class="sv-ph"><h2>Look-ahead</h2></div>
    <div class="sv-pb"><div class="sv-empty">No foreman has put this job on a look-ahead yet.</div></div></div>`;
  const past=rows.filter(r=>r.monday<WEEK0), now=rows.filter(r=>r.monday>=WEEK0);
  const line=(r,dim)=>{
    const when = r.monday===WEEK0 ? "This week" : r.monday===addDays(WEEK0,7) ? "Next week" : "";
    const shortBy = (!dim && r.peak>have) ? r.peak-have : 0;
    return `<tr${dim?` class="dim"`:""}>
      <td><b>${esc(weekRangeLabel(r.monday))}</b>${when?`<span class="askwhen">${when}</span>`:""}</td>
      <td data-l="Asked for" class="num"><b>${r.peak}</b>${r.mix.jw||r.mix.app?` <span class="askmix">(${esc(splitText(r.mix))})</span>`:""}</td>
      <td data-l="Foreman">${esc(r.name)}</td>
      <td data-l="Gap">${shortBy?`<span class="chip crit"><i class="dot"></i>${shortBy} short</span>`
        :dim?"":`<span class="muted">covered</span>`}</td></tr>`;
  };
  const table=list=>`<div class="sv-tw"><table class="sv-t stack"><thead><tr>
      <th>Week</th><th>Asked for</th><th>Foreman</th><th>Gap</th></tr></thead>
    <tbody>${list.join("")}</tbody></table></div>`;
  let h=`<div class="sv-panel"><div class="sv-ph"><h2>Look-ahead</h2>
      <span class="sv-gmeta">biggest day each week · ${have} with the foreman now</span></div>`;
  h+= now.length ? table(now.map(r=>line(r,false)))
    : `<div class="sv-pb"><div class="sv-empty">Nothing asked for on this job from this week on.</div></div>`;
  h+=`</div>`;
  if(past.length) h+=svFold("ask-"+num, "Weeks gone by",
    `${past.length} week${past.length===1?"":"s"}`, table(past.slice().reverse().map(r=>line(r,true))));
  return h;
}

function renderJobDetail(num){
  const j=jobByNum(num);
  if(!j){ viewJob=null; return renderJobList(); }
  const lead=foremanOf(j);
  /* The crew on this job is the crew with the foreman who runs it: the men are sent to him, and he
     spreads them over his jobs himself. */
  const crew=crewWith(lead).sort((a,b)=>(clsRank(a)-clsRank(b))||(a.name<b.name?-1:1));
  const c=countsFor(lead), r=ratioFor(c.jl,c.app);
  const crewIds=new Set(crew.map(p=>p.id));
  const avail=activeCrew().filter(x=>!isFm(x) && !crewIds.has(x.id))
    .sort((a,b)=>(clsRank(a)-clsRank(b))||(a.name<b.name?-1:1));
  const mk=marksOn(num).filter(m=>m.date>=addDays(TODAY,-7));
  const hisJobs=lead?jobsRunBy(lead):[];

  let h=`<button class="sv-back" id="svBack">‹ All jobs</button>`;
  const st=(STATUSES.find(s=>s[0]===(j.status||"active"))||STATUSES[0])[1];
  /* One slim bar instead of a panel: number, project, who runs it, the crew and the status all
     on the line, so the things that change are the ones taking up the room. */
  h+=`<div class="sv-jhead">
      <div class="jh-id"><b>${esc(j.id)}</b><span>${esc(jobNameFor(num)||"no project name")}</span></div>
      <div class="jh-meta">
        ${lead?`<span class="chip ok"><i class="dot"></i><span>${fmLink(lead)} runs it</span></span>`
              :`<span class="chip warn"><i class="dot"></i>Nobody runs it yet</span>`}
        ${splitHTML(c)}
        <span class="chip ${j.status==="complete"?"dim":j.status==="upcoming"?"acc":"ok"}"><i class="dot"></i>${st}</span>
        ${j.startTime?`<span class="jh-t">starts ${esc(prettyTime(j.startTime))}</span>`:""}
      </div></div>`;

  /* Only asked when it actually has to be settled — more than one foreman and none picked. */
  const choices=foremanChoices(j);
  if(choices.length>1 && needsLead(j)){
    h+=`<div class="sv-panel"><div class="sv-ph"><h2>Who runs this job?</h2>
        <span class="chip warn"><i class="dot"></i>Needs picking</span></div>
      <div class="sv-pb"><div class="pickrow">${choices.map(n=>
        `<button type="button" class="pick${nameKey(n)===nameKey(lead)?" on":""}" data-svlead="${esc(n)}">${esc(n)}</button>`).join("")}</div></div></div>`;
  }

  h+=`<div class="sv-cols"><div>`;

  /* --- crew panel: the foreman's men, not the job's --- */
  /* The ratio is nearly always fine, so it only speaks up when it isn't. */
  if(!lead){
    h+=`<div class="sv-panel"><div class="sv-ph"><h2>Crew</h2></div>
      <div class="sv-pb"><div class="sv-empty">Men are sent to a foreman, not to a job. Say who runs this job in Job details, then you can send him men.</div></div></div>`;
  }else{
  h+=`<div class="sv-panel"><div class="sv-ph"><h2>${fmLink(lead)}'s crew</h2>
      ${splitHTML(c)}</div>
    <div class="sv-pb" style="padding-bottom:0;font-size:12.5px;color:var(--ink-faint)">These men are with ${esc(lead)}. He splits them over ${hisJobs.length>1?`his ${hisJobs.length} jobs himself (${esc(hisJobs.join(", "))})`:"the job himself"}.</div>
    ${r.ok?"":`<div class="sv-pb"><div class="sv-warn">Over ratio by ${r.over}. Send ${r.needJw} more journeyman${r.needJw===1?"":"men"}, or move ${r.over} apprentice${r.over===1?"":"s"} to another foreman.</div></div>`}
    <div class="sv-tw"><table class="sv-t stack crewrows"><tbody>`;
  if(!crew.length) h+=`<tr><td><div class="sv-empty">Nobody has been sent to ${esc(lead)} yet.</div></td></tr>`;
  crew.forEach(p=>{
    const runs = isFm(p) && nameKey(p.name)===nameKey(lead);
    h+=`<tr><td style="width:34px">${clsBadge(p)}</td>
      <td><b>${esc(p.name)}</b>${runs?` <span class="chip ok sm"><i class="dot"></i>Runs it</span>`:""}
        ${p.address?`<div class="addr">${esc(p.address)}</div>`:""}</td>
      <td style="width:92px;text-align:right">${runs?"":`<button class="btn ghost sm" data-svunassign="${esc(p.id)}" title="Send back to the bench">Remove</button>`}</td></tr>`;
  });
  h+=`</tbody></table></div>
    <div class="sv-pb" style="border-top:1px solid var(--line-soft)">
      ${avail.length?`<div class="fld"><label>Send someone to ${esc(lead)}</label>
        <input class="in" id="svAssignIn" placeholder="Start typing a name" autocomplete="off"
          autocapitalize="words" autocorrect="off" spellcheck="false">
        <div class="pickrow" id="svAssignInPick"></div></div>`
      :`<div style="font-size:12.5px;color:var(--ink-faint);margin-bottom:10px">Everyone on the roster is already with ${esc(lead)}.</div>`}
      <div class="acts"><button class="btn ghost sm" id="svNewCrewHere">+ Add someone new</button></div>
    </div></div>`;
  }

  /* --- what the look-aheads have asked for on this job, back and forward --- */
  h+=askPanelHTML(num, crew.length);

  h+=`</div><div>`;

  /* --- day flags --- */
  h+=`<div class="sv-panel"><div class="sv-ph"><h2>Days to watch</h2>
      <button class="btn sm" data-svaddmark="${esc(num)}">+ Mark a day</button></div>
    <div class="sv-pb">${ mk.length ? mk.map(m=>`<div class="markrow">
        <span class="when">${esc(dowShort(m.date))} ${esc(shortDate(m.date))}</span>${markHTML(m,false)}
        <span class="muted num" style="font-size:11px">${esc(relDay(m.date))}</span>
        <button class="x" data-svdelmark="${esc(m.id)}" title="Remove">×</button></div>`).join("")
      : `<div class="sv-empty">Nothing marked. Mark the days this job needs extra help, needs fewer hands, or is a big day like a shutdown.</div>` }</div></div>`;

  /* --- details form: set once and rarely touched, so it stays folded away --- */
  h+=svFold("jd-"+num, "Job details", "", `<div class="sv-pb">
    <div class="grid2">
      <div class="fld"><label>Foreman</label>
        ${pickerHTML("jdForeman", j.foreman||"", "Start typing a name", 'data-svfield="foreman"')}</div>
      <div class="fld"><label>Project manager</label>
        ${pickerHTML("jdPm", j.pm||"", "Start typing a name", 'data-svfield="pm"')}</div>
      <div class="fld"><label>Status</label>
        <select class="sel" data-svfield="status">${STATUSES.map(([k,l])=>`<option value="${k}"${(j.status||"active")===k?" selected":""}>${l}</option>`).join("")}</select></div>
      <div class="fld"><label>Start time</label>
        <input class="in" type="time" data-svfield="startTime" value="${esc(j.startTime||"")}"></div>
    </div>
    <div class="fld"><label>Project name</label>
      <input class="in" data-svfield="jobName" value="${esc(j.jobName||JOBDIR[num]||"")}" placeholder="Project name"></div>
    <div class="fld"><label>Job site address <span class="muted" style="text-transform:none;letter-spacing:0">(optional)</span></label>
      <input class="in" data-svfield="address" value="${esc(j.address||"")}" placeholder="Street, city"></div>
    <div class="fld"><label>Notes</label>
      <textarea class="ta" data-svfield="notes" placeholder="Access, parking, gate code, scope reminders…">${esc(j.notes||"")}</textarea></div>
    <div class="acts"><button class="btn danger sm" data-svdeljob="${esc(num)}">Delete job</button></div>
  </div>`);

  h+=`</div></div>`;
  $("svMain").innerHTML=h;
  if($("svBack")) $("svBack").onclick=()=>{ viewJob=null; render(); };
  wirePicker("jdForeman"); wirePicker("jdPm");
  if(lead) wireAssignPicker(lead, avail, crew);
  if($("svNewCrewHere")) $("svNewCrewHere").onclick=()=>crewModal(null,lead||"");
}

/* ---------------- CREW ---------------- */
function renderCrew(){
  const all=activeCrew().slice().sort((a,b)=>a.name.toLowerCase()<b.name.toLowerCase()?-1:1);
  const t=crewCounts(all);
  let h=`<div class="sv-stats">
    <div class="sv-stat acc"><div class="k">On the roster</div><div class="v">${all.length}</div><div class="m">${t.fm} FM · ${t.jw} JW · ${t.app} APP</div></div>
    <div class="sv-stat"><div class="k">On the bench</div><div class="v">${unassigned().length}</div><div class="m">not with a foreman</div></div>
    <div class="sv-stat"><div class="k">Foremen</div><div class="v">${t.fm}</div><div class="m">running jobs</div></div>
    <div class="sv-stat"><div class="k">Journey-level</div><div class="v">${t.jl}</div><div class="m">foremen + journeymen</div></div>
    <div class="sv-stat"><div class="k">Apprentices</div><div class="v">${t.app}</div><div class="m">company-wide</div></div>
  </div>`;

  /* How many men each foreman has. This is the number the superintendent sets — the foreman decides
     which of his jobs they stand on, off the site, so no job appears here with a count of its own. */
  const fmen=foremanNames();
  h+=`<div class="sv-panel"><div class="sv-ph"><h2>Manpower by foreman</h2>
      <span class="sv-gmeta">tap a name for his 3-week look-ahead</span></div>`;
  if(!fmen.length){
    h+=`<div class="sv-pb"><div class="sv-empty">No foremen yet. Add one to the roster, or put a name on a job.</div></div>`;
  }else{
    h+=`<div class="sv-tw"><table class="sv-t stack"><thead><tr>
      <th>Foreman</th><th>With him</th><th>His jobs</th><th></th></tr></thead><tbody>`;
    fmen.forEach(n=>{
      const cf=countsFor(n), rf=ratioFor(cf.jl,cf.app), js=fmAllJobs(n);
      h+=`<tr>
        <td><b>${fmLink(n)}</b></td>
        <td data-l="With him"><b class="num" style="font-size:17px">${crewWith(n).length}</b>
          <span class="brk">(${splitHTML(cf)})</span></td>
        <td data-l="His jobs">${js.length?js.map(x=>`<span class="jobno">${esc(x)}</span>`).join(" "):`<span class="muted">none</span>`}</td>
        <td data-l="" style="width:110px;text-align:right">${rf.ok?"":`<span class="chip crit"><i class="dot"></i>Over ratio</span>`}</td></tr>`;
    });
    h+=`</tbody></table></div>`;
  }
  h+=`</div>`;

  h+=`<div class="sv-panel"><div class="sv-ph"><h2>Crew roster</h2>
      <button class="btn sm" id="svAddCrew">+ Add person</button></div>
    <div class="sv-tw"><table class="sv-t stack"><thead><tr>
      <th>Class</th><th>Name</th><th>With</th><th>Address</th><th></th>
    </tr></thead><tbody>`;
  if(!all.length) h+=`<tr><td colspan="5"><div class="sv-empty">No one on the roster yet. Add your first crew member.</div></td></tr>`;
  all.forEach(p=>{
    const js=isFm(p)?fmAllJobs(p.name):[], with_=fmOf(p);
    h+=`<tr class="row" data-svcrew="${esc(p.id)}">
      <td style="width:34px">${clsBadge(p)}</td>
      <td><b>${esc(p.name)}</b>${p.notes?`<div class="jobnm">${esc(p.notes)}</div>`:""}</td>
      <td data-l="With">${isFm(p)
        ? `<span class="muted">runs ${js.length?esc(js.join(", ")):"no job yet"}</span>`
        : with_ ? fmLink(with_) : `<span class="chip warn"><i class="dot"></i>Bench</span>`}</td>
      <td data-l="Lives" class="addr">${p.address?esc(p.address):`<span class="muted">—</span>`}</td>
      <td data-l="" style="width:60px;text-align:right"><span class="muted">Edit ›</span></td>
    </tr>`;
  });
  h+=`</tbody></table></div></div>`;
  $("svMain").innerHTML=h;
}

/* ---------------- ASKED FOR ----------------
   Straight off the foremen's look-aheads: how many men each FOREMAN needs, week by week, next to
   how many are with him now. His jobs are added together, because the men he is sent are his to
   move between them. This is the whole point of the page — plan the weeks ahead. */
function renderAsked(){
  const {byFm,splitFm,jobsFm}=askedByForeman();
  const weeks=askWeeks();
  const fmen=Object.keys(byFm).sort((a,b)=>a.toLowerCase()<b.toLowerCase()?-1:1);
  const short=shortfalls();

  let h="";
  if(short.length){
    h+=`<div class="sv-panel"><div class="sv-ph"><h2>Short of people</h2><span class="sub">${short.length}</span></div>
      <div class="sv-pb">${short.map(s=>`<div class="markrow">
        <span class="chip crit"><i class="dot"></i>${s.short} short</span>
        <span><b>${fmLink(s.foreman)}</b> asked for <b>${s.need}</b>${s.mix?` (${esc(s.mix)})`:""} ${s.week===0?"this week":"next week"},
        ${s.have} with him now${s.jobs.length?` — ${esc(s.jobs.join(", "))}`:""}.</span></div>`).join("")}</div></div>`;
  }

  h+=`<div class="sv-panel"><div class="sv-ph"><h2>What the foremen asked for</h2>
      <span class="sub">biggest day of each week</span></div>`;
  if(!fmen.length){
    h+=`<div class="sv-pb"><div class="sv-empty">Nothing yet. These numbers come straight off the foremen's look-aheads — they fill in how many people they need each day, and it shows up here.</div></div>`;
  } else {
    h+=`<div class="sv-tw"><table class="sv-t stack"><thead><tr><th>Foreman</th>
      ${weeks.map((m,i)=>`<th>${i===0?"This week":i===1?"Next week":"Week after"}<div class="muted num" style="font-weight:400">${esc(shortDate(m))}</div></th>`).join("")}
      <th>With him now</th></tr></thead><tbody>`;
    fmen.forEach(name=>{
      const have=crewWith(name).length, js=[...(jobsFm[name]||[])].sort();
      h+=`<tr>
        <td><b>${fmLink(name)}</b>
          <div class="addr">${js.length?esc(js.join(", ")):"no job numbers on the sheet"}</div></td>
        ${weeks.map((m,i)=>{ const need=peakInWeek(byFm[name],m);
          const gap=need-have, sp=peakSplit(byFm[name],splitFm[name],m), st=splitText(sp);
          return `<td data-l="${i===0?"This week":i===1?"Next week":"Week after"}">
            <b class="num" style="font-size:16px">${need||"—"}</b>
            ${need&&st?` <span class="askmix">(${esc(st)})</span>`:""}
            ${need&&gap>0?`<span class="chip crit"><i class="dot"></i>${gap} short</span>`:""}</td>`; }).join("")}
        <td data-l="With him now"><span class="num">${have}</span></td></tr>`;
    });
    h+=`</tbody></table></div>`;
  }
  h+=`</div>`;
  $("svMain").innerHTML=h;
}

/* ---------------- SCHEDULE ---------------- */
function renderSchedule(){
  const days=SCHED_WEEKS*7;
  let h=`<div class="sv-panel"><div class="sv-ph"><h2>Schedule</h2>
      <span class="sub">tap a day to mark it</span></div>
    <div class="sv-pb"><div class="acts" style="margin-bottom:12px">
      <span class="mark extra"><b>+</b> extra help</span>
      <span class="mark less"><b>−</b> fewer hands</span>
      <span class="mark critical">CRITICAL · shutdown, inspection, pour</span>
    </div>
    <div class="cal">${DOW.map(d=>`<div class="dow">${d}</div>`).join("")}`;
  for(let w=0;w<SCHED_WEEKS;w++){
    const wkStart=addDays(WEEK0,w*7);
    h+=`<div class="wk">Week of ${esc(shortDate(wkStart))}</div>`;
    for(let d=0;d<7;d++){
      const iso=addDays(wkStart,d), mks=marksOnDay(iso);
      const hasCrit=mks.some(m=>m.kind==="critical");
      h+=`<button class="day${iso===TODAY?" today":""}${hasCrit?" has-crit":""}" data-svday="${iso}">
        <span class="dnum">${dObj(iso).getDate()}<i>${esc(dowShort(iso))}</i></span>
        ${mks.slice(0,3).map(m=>{ const k=KINDS[m.kind]||KINDS.extra;
          const t=m.kind==="critical"?`${m.job}${m.note?" · "+m.note:""}`:`${m.job} ${k.sign}${Number(m.n)||1}`;
          return `<span class="mk ${k.cls}">${esc(t)}</span>`; }).join("")}
        ${mks.length>3?`<span class="mk" style="color:var(--ink-faint)">+${mks.length-3} more</span>`:""}
      </button>`;
    }
  }
  h+=`</div></div></div>`;
  // everything still ahead, as a list
  const ahead=SU_MARKS.filter(m=>m.date>=TODAY).sort((a,b)=>a.date<b.date?-1:1);
  h+=`<div class="sv-panel"><div class="sv-ph"><h2>Coming up</h2><span class="sub">${ahead.length} flag${ahead.length===1?"":"s"}</span></div>
    <div class="sv-pb">${ ahead.length ? ahead.map(m=>`<div class="markrow">
        <span class="when">${esc(dowShort(m.date))} ${esc(shortDate(m.date))}</span>${markHTML(m,true)}
        <span class="muted" style="font-size:12px">${esc(jobNameFor(m.job))}</span>
        <button class="x" data-svdelmark="${esc(m.id)}" title="Remove">×</button></div>`).join("")
      : `<div class="sv-empty">Nothing flagged ahead.</div>` }</div></div>`;
  $("svMain").innerHTML=h;
}

/* ========================================================================== *
   MODALS
 * ========================================================================== */
function openModal(title,body,after){ $("svModalTitle").textContent=title; $("svModalBody").innerHTML=body;
  $("svModal").classList.add("show"); document.body.style.overflow="hidden"; if(after) after(); }
function closeModal(){ $("svModal").classList.remove("show"); document.body.style.overflow=""; }
/* A yes/no question, asked in the page's own modal so it reads like the rest of the console. */
function confirmModal(title, msg, okLabel, onOk){
  openModal(title, `<div class="sv-ask">${esc(msg)}</div>
    <div class="acts"><button class="btn" id="svOk" style="flex:1">${esc(okLabel)}</button>
      <button class="btn ghost" data-svclose="1">No, leave it</button></div>`, ()=>{
    $("svOk").onclick=()=>{ closeModal(); onOk(); };
  });
}

/* add a job */
function jobModal(){
  openModal("Add a job", `${jobDatalist()}
    <div class="fld"><label>Job number</label>
      <input class="in" id="mjNum" list="svJobNums" placeholder="25-0150" autocomplete="off"></div>
    <div class="fld"><label>Project name</label>
      <input class="in" id="mjName" placeholder="fills in automatically if we know it"></div>
    <button class="btn wide" id="mjSave">Add job</button>`, ()=>{
    const num=$("mjNum"), nm=$("mjName");
    num.oninput=()=>{ const k=normJob(num.value.trim()); if(JOBDIR[k] && !nm.value.trim()) nm.value=JOBDIR[k]; };
    $("mjSave").onclick=()=>{
      const id=normJob(num.value.trim());
      if(!id){ toast("Enter a job number"); return; }
      if(jobByNum(id)){ toast("That job is already on the board"); closeModal(); viewJob=id; TAB="jobs"; render(); return; }
      saveJob({id, jobNumber:id, jobName:nm.value.trim()||JOBDIR[id]||"", foreman:"", pm:"",
               address:"", startTime:"", notes:"", status:"active"}).then(()=>{ viewJob=id; TAB="jobs"; render(); });
      closeModal(); toast("Job added");
    };
  });
}

/* add / edit a crew member */
function crewModal(id, presetFm, presetName){
  const p = id ? SU_CREW.find(x=>x.id===id) : null;
  /* A foreman runs jobs, so his are a set of toggles — he can run several without being added to
     the roster twice. Everybody else is with one foreman, so theirs is a single choice. */
  const chosen = new Set(p && isFm(p) ? jobsOf(p) : []);
  const allJobs = SU_JOBS.slice().sort((a,b)=>a.id<b.id?-1:1);
  const cls0 = clsOf(p);
  let fm = p ? fmOf(p) : (presetFm||"");
  const fmen = foremanNames();
  openModal(p?"Edit crew member":"Add crew member", `
    <div class="fld"><label>Name</label>
      ${pickerHTML("mcName", p?p.name:(presetName||""), "Start typing a name")}</div>
    <div class="fld"><label>Classification</label>
      <div class="seg three" id="mcCls">${Object.keys(CLS).map(k=>
        `<button data-cls="${k}" class="${cls0===k?"on":""}">${CLS[k].lbl}</button>`).join("")}</div></div>
    <div class="fld" id="mcFmWrap"><label>Who is he with? <span class="muted" style="text-transform:none;letter-spacing:0">(the foreman he works for)</span></label>
      ${fmen.length?`<div class="pickrow" id="mcFm">${fmen.map(n=>
          `<button type="button" class="pick${nameKey(n)===nameKey(fm)?" on":""}" data-mcfm="${esc(n)}">${esc(n)}</button>`).join("")}
          <button type="button" class="pick${fm?"":" on"}" data-mcfm="">Bench</button></div>
        <div class="pick-none" id="mcFmNote"></div>`
        :`<div class="pick-none">No foremen yet. Add a foreman first, then you can send men to him.</div>`}</div>
    <div class="fld" id="mcJobsWrap"><label>Jobs he runs <span class="muted" style="text-transform:none;letter-spacing:0">(tap to add or remove — a foreman can run several)</span></label>
      ${allJobs.length?`<div class="pickrow" id="mcJobs">${allJobs.map(j=>
          `<button type="button" class="pick${chosen.has(j.id)?" on":""}" data-mcjob="${esc(j.id)}">${esc(j.id)}${jobNameFor(j.id)?` · ${esc(jobNameFor(j.id))}`:""}</button>`).join("")}</div>
        <div class="pick-none" id="mcJobsNote"></div>`
        :`<div class="pick-none">No jobs on the board yet. Add one on the Jobs tab first.</div>`}</div>
    <div class="fld"><label>Home address <span class="muted" style="text-transform:none;letter-spacing:0">(optional)</span></label>
      <input class="in" id="mcAddr" value="${esc(p?p.address||"":"")}" placeholder="Street, city"></div>
    <div class="fld"><label>Notes</label>
      <input class="in" id="mcNotes" value="${esc(p?p.notes||"":"")}" placeholder="Certs, truck, phone…"></div>
    <div class="acts"><button class="btn" id="mcSave" style="flex:1">${p?"Save":"Add to roster"}</button>
      ${p?`<button class="btn danger" id="mcDel">Remove</button>`:""}</div>`, ()=>{
    wirePicker("mcName");
    const note=$("mcJobsNote"), fnote=$("mcFmNote");
    const drawJobs=()=>{ if(note) note.textContent = chosen.size
        ? `Runs ${chosen.size} job${chosen.size===1?"":"s"}: ${[...chosen].join(", ")}`
        : "Not on a job yet."; };
    const drawFm=()=>{ if(fnote) fnote.textContent = fm
        ? `With ${fm}. ${fm} decides which of his jobs he works on.`
        : "On the bench — not with a foreman yet."; };
    if($("mcJobs")) $("mcJobs").querySelectorAll("[data-mcjob]").forEach(b=>b.onclick=()=>{
      const n=b.dataset.mcjob;
      if(chosen.has(n)) chosen.delete(n); else chosen.add(n);
      b.classList.toggle("on",chosen.has(n)); drawJobs(); });
    if($("mcFm")) $("mcFm").querySelectorAll("[data-mcfm]").forEach(b=>b.onclick=()=>{
      fm=b.dataset.mcfm;
      $("mcFm").querySelectorAll("[data-mcfm]").forEach(x=>x.classList.toggle("on",x===b)); drawFm(); });
    drawJobs(); drawFm();
    let cls = cls0;
    // A foreman runs jobs; everyone else is with a foreman. Only the one that applies is shown.
    const showForCls=()=>{ const f=cls==="fm";
      $("mcJobsWrap").style.display = f?"":"none";
      $("mcFmWrap").style.display   = f?"none":""; };
    $("mcCls").querySelectorAll("[data-cls]").forEach(b=>b.onclick=()=>{ cls=b.dataset.cls;
      $("mcCls").querySelectorAll("[data-cls]").forEach(x=>x.classList.toggle("on",x===b)); showForCls(); });
    showForCls();
    $("mcSave").onclick=()=>{
      const name=$("mcName").value.trim(); if(!name){ toast("Enter a name"); return; }
      const addr=$("mcAddr").value.trim(), notes=$("mcNotes").value.trim();
      const isF=cls==="fm";
      /* Somebody already on the roster under this name is the same person, so fold the two
         together — update the row that's already there instead of making a second one. */
      const dup=crewByName(name, p?p.id:null);
      const base=dup||p;
      const rec = dup
        ? { ...dup, name:dup.name, cls,
            jobs: isF ? [...new Set([...jobsOf(dup),...chosen])] : [],
            fm: isF ? "" : fm,
            address:addr||dup.address||"", notes:notes||dup.notes||"", active:true }
        : { id:p?p.id:rid(), name, cls, jobs:isF?[...chosen]:[], fm:isF?"":fm,
            address:addr, notes, active:true };
      delete rec.job;
      const commit=()=>{
        if(dup && p) delCrew(p.id);
        saveCrew(rec).then(()=>syncForeman(rec)).then(render); closeModal();
        toast(dup ? `${dup.name} is already on the roster — updated that one instead of adding a second.`
          : isF ? (rec.jobs.length?`${name} runs ${rec.jobs.join(", ")}`:(p?"Saved":`${name} added`))
                : (fm?`${name} is with ${fm}`:(p?"Saved":`${name} added`)));
      };
      /* Moving a man to a second foreman takes him away from the first, so it is asked about here
         too, not only in the send-someone box on a job. */
      const had=base?fmOf(base):"";
      if(!isF && fm && had && nameKey(had)!==nameKey(fm)){
        confirmModal(`Take ${rec.name} off ${had}?`,
          `${rec.name} is with ${had} right now. Putting him with ${fm} pulls him away from ${had}.`,
          `Yes, send him to ${fm}`, commit);
        return;
      }
      commit();
    };
    if($("mcDel")) $("mcDel").onclick=()=>{ if(!confirm(`Remove ${p.name} from the roster?`)) return;
      delCrew(p.id).then(render); closeModal(); toast("Removed"); };
  });
}

/* flag a day */
function markModal(presetJob, presetDate){
  const jobs=sortedJobs();
  if(!jobs.length){ toast("Add a job first"); return; }
  const date=presetDate||TODAY;
  const existing=presetDate?marksOnDay(presetDate):[];
  openModal(presetDate?`${dowShort(date)} ${shortDate(date)}`:"Flag a day", `
    ${existing.length?`<div style="margin-bottom:14px">${existing.map(m=>`<div class="markrow">
        ${markHTML(m,true)}<span class="muted" style="font-size:12px">${esc(jobNameFor(m.job))}</span>
        <button class="x" data-svdelmark="${esc(m.id)}">×</button></div>`).join("")}</div>`:""}
    <div class="fld"><label>Job</label>
      <select class="sel" id="mkJob">${jobs.map(j=>`<option value="${esc(j.id)}"${presetJob===j.id?" selected":""}>${esc(j.id)} — ${esc(jobNameFor(j.id))}</option>`).join("")}</select></div>
    <div class="fld"><label>Date</label><input class="in" type="date" id="mkDate" value="${esc(date)}"></div>
    <div class="fld"><label>What's happening</label>
      <div class="seg" id="mkKind">
        <button data-kind="extra" class="on">Extra help</button>
        <button data-kind="less">Fewer hands</button>
        <button data-kind="critical">Critical day</button>
      </div></div>
    <div class="fld" id="mkNWrap"><label>How many</label>
      <input class="in" id="mkN" type="number" min="1" max="99" value="2"></div>
    <div class="fld"><label>Note</label>
      <input class="in" id="mkNote" placeholder="Shutdown, inspection, crane pick…"></div>
    <button class="btn wide" id="mkSave">Add flag</button>`, ()=>{
    let kind="extra";
    $("mkKind").querySelectorAll("[data-kind]").forEach(b=>b.onclick=()=>{ kind=b.dataset.kind;
      $("mkKind").querySelectorAll("[data-kind]").forEach(x=>x.classList.toggle("on",x===b));
      $("mkNWrap").style.display = kind==="critical" ? "none" : ""; });
    $("mkSave").onclick=()=>{
      const rec={ id:rid(), job:$("mkJob").value, date:$("mkDate").value||date, kind,
                  n: kind==="critical" ? 0 : Math.max(1,Number($("mkN").value)||1),
                  note:$("mkNote").value.trim() };
      if(!rec.date){ toast("Pick a date"); return; }
      saveMark(rec).then(render); closeModal(); toast("Day flagged");
    };
  });
}

/* ========================================================================== *
   EVENTS
 * ========================================================================== */
document.addEventListener("click", e=>{
  // A real link does its own job — never let a row or a fold fight it.
  if(e.target.closest("a[href]")) return;
  // let a focused field commit before anything re-renders
  const ae=document.activeElement;
  if(ae && /INPUT|TEXTAREA|SELECT/.test(ae.tagName) && ae.blur && !e.target.closest("input,textarea,select")) ae.blur();

  if(e.target.closest("[data-svclose]") || e.target===$("svModal")){ closeModal(); return; }

  const tab=e.target.closest("[data-svtab]");
  if(tab){ TAB=tab.dataset.svtab; viewJob=null; render(); return; }

  const grp=e.target.closest("[data-svgroup]");
  if(grp){ e.stopPropagation(); jobGroup=grp.dataset.svgroup; render(); return; }
  const fold=e.target.closest("[data-svfold]");
  if(fold){ e.stopPropagation(); const k=fold.dataset.svfold;
    // "!k" remembers a default-open section the user deliberately shut.
    if(SV_OPEN.has(k)){ SV_OPEN.delete(k); SV_OPEN.add("!"+k); }
    else { SV_OPEN.add(k); SV_OPEN.delete("!"+k); }
    render(); return; }

  const dm=e.target.closest("[data-svdelmark]");
  if(dm){ e.stopPropagation(); delMark(dm.dataset.svdelmark).then(render);
    if($("svModal").classList.contains("show")) closeModal(); return; }

  const ld=e.target.closest("[data-svlead]");
  if(ld){ e.stopPropagation(); setLeadForeman(viewJob, ld.dataset.svlead); return; }
  const um=e.target.closest("[data-svunassign]");
  if(um){ e.stopPropagation(); const p=SU_CREW.find(x=>x.id===um.dataset.svunassign);
    if(p) benchMan(p); return; }
  const am=e.target.closest("[data-svaddmark]");
  if(am){ markModal(am.dataset.svaddmark,null); return; }

  const day=e.target.closest("[data-svday]");
  if(day){ markModal(null,day.dataset.svday); return; }

  const dj=e.target.closest("[data-svdeljob]");
  if(dj){ const id=dj.dataset.svdeljob;
    if(!confirm(`Delete job ${id}? The foreman keeps his men — only the job goes.`)) return;
    // Men are with a foreman, not a job, so only the foremen's job lists need the job taken out.
    activeCrew().filter(p=>isFm(p)&&jobsOf(p).includes(id))
      .forEach(p=>{ const rec={...p, jobs:jobsOf(p).filter(n=>n!==id)}; delete rec.job; saveCrew(rec); });
    delJob(id).then(()=>{ viewJob=null; render(); }); toast("Job deleted"); return; }

  const cr=e.target.closest("[data-svcrew]"); if(cr){ crewModal(cr.dataset.svcrew); return; }
  const jb=e.target.closest("[data-svjob]"); if(jb){ TAB="jobs"; viewJob=jb.dataset.svjob; render(); return; }

  if(e.target.closest("#svAddJob")){ jobModal(); return; }
  if(e.target.closest("#svAddCrew")){ crewModal(null); return; }
});

/* field edits on the job detail form save on blur/change */
document.addEventListener("change", e=>{
  const f=e.target.closest("[data-svfield]");
  if(!f || !viewJob) return;
  const j=jobByNum(viewJob); if(!j) return;
  j[f.dataset.svfield]=f.value.trim ? f.value.trim() : f.value;
  saveJob(j).then(()=>{ if(f.dataset.svfield==="status") render(); });
});

/* ---------- boot ----------
   The console's markup is built here, not in super.html, so that for anyone who is not the
   superintendent the page is nothing but a 404 — no hidden panels, no stray text in the DOM. */
const SHELL = `
<div class="sv-app" id="svApp">
  <header class="sv-top">
    <div class="sv-top-row">
      <a class="sv-home" href="index.html" title="Back to the main app">‹ Arctic</a>
      <div class="sv-brand"><b>Manpower</b><span id="svWho"></span></div>
      <div class="sv-today" id="svToday"></div>
    </div>
    <nav class="sv-nav" id="svNav"></nav>
  </header>
  <main class="sv-main" id="svMain"></main>
</div>
<div class="sv-modal-back" id="svModal">
  <div class="sv-modal"><div class="sv-grip"></div>
    <div class="sv-mh"><h3 id="svModalTitle">—</h3><button class="sv-x" data-svclose="1">×</button></div>
    <div id="svModalBody"></div>
  </div>
</div>
<div class="sv-toast" id="svToastHost"></div>`;

if(isSuper(USER)){
  const g=$("svGate"); if(g) g.remove();
  document.body.insertAdjacentHTML("beforeend", SHELL);
  $("svWho").textContent=(USER.first+" "+(USER.last||"")).trim();
  render(); startSync();
}
window.__svDebug={ maxApprentices, jwNeededFor, ratioFor,
  get jobs(){return SU_JOBS;}, get crew(){return SU_CREW;}, get marks(){return SU_MARKS;} };
