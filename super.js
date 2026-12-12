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
                         (journeyman | apprentice), an optional address, and the
                         job they are currently assigned to ("" = unassigned).
                         Assignment lives here so a person can only be on one job.
     suMarks/{id}        a day flag on a job: extra help, less help, or a
                         critical day (shutdown, inspection, pour…).

   Apprentice ratio (enforced and shown on every job):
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
let SU_JOBS=[], SU_CREW=[], SU_MARKS=[], PEOPLE=[];
let JOBDIR={}, JOBDIR_SRC={arrivals:{},rentals:{},toolRentals:{}};
let loaded={jobs:false,crew:false,marks:false};
let TAB="board", viewJob=null;

function rebuildJobDir(){ const m={}; ["arrivals","rentals","toolRentals"].forEach(k=>{
  Object.entries(JOBDIR_SRC[k]).forEach(([n,name])=>{ if(name) m[n]=name; else if(!(n in m)) m[n]=""; }); }); JOBDIR=m; }
function ingestJobs(key,snap){ const m={}; snap.forEach(d=>{ const v=d.data(); const num=normJob(v.jobNumber||"");
  if(!isRealJob(num)) return; const nm=String(v.jobName||"").trim(); if(nm||!(num in m)) m[num]=nm||m[num]||""; });
  JOBDIR_SRC[key]=m; rebuildJobDir(); render(); }

function startSync(){
  if(!fbReady){ loaded={jobs:true,crew:true,marks:true}; render(); return; }
  onSnapshot(collection(db,"suJobs"), s=>{ const l=[]; s.forEach(d=>l.push({id:d.id,...d.data()})); SU_JOBS=l; loaded.jobs=true; render(); },
    e=>{ loaded.jobs=true; fbNote(e,"suJobs"); render(); });
  onSnapshot(collection(db,"suCrew"), s=>{ const l=[]; s.forEach(d=>l.push({id:d.id,...d.data()})); SU_CREW=l; loaded.crew=true; render(); },
    e=>{ loaded.crew=true; fbNote(e,"suCrew"); render(); });
  onSnapshot(collection(db,"suMarks"), s=>{ const l=[]; s.forEach(d=>l.push({id:d.id,...d.data()})); SU_MARKS=l; loaded.marks=true; render(); },
    e=>{ loaded.marks=true; fbNote(e,"suMarks"); render(); });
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
function syncForeman(rec){
  if(!isFm(rec)) return Promise.resolve(false);
  const ps=[];
  jobsOf(rec).forEach(num=>{ const j=jobByNum(num);
    if(j && (j.foreman||"").trim()!==rec.name){ j.foreman=rec.name; ps.push(saveJob(j)); } });
  return Promise.all(ps);
}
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
const unassigned   = () => activeCrew().filter(c=>!jobsOf(c).length);
/* fm / jw / app split, plus jl = journey-level (foremen + journeymen), which is the number the
   apprentice ratio is measured against. */
const crewCounts   = list => { const fm=list.filter(isFm).length, app=list.filter(isApp).length;
  return { fm, jw:list.length-fm-app, app, jl:list.length-app }; };
const countsOn     = num => crewCounts(crewOn(num));
const ratioOn      = num => { const c=countsOn(num); return ratioFor(c.jl,c.app); };
/* the little "1 FM / 3 JW / 2 APP" readout; FM is only shown when there is one */
const splitHTML    = c => `<span class="split">${c.fm?`${c.fm}<i>FM</i><span class="sep">/</span>`:""}${c.jw}<i>JW</i><span class="sep">/</span>${c.app}<i>APP</i></span>`;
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
function jobDatalist(){ const nums=[...new Set([...Object.keys(JOBDIR),...SU_JOBS.map(j=>j.id)])].sort();
  return `<datalist id="svJobNums">${nums.map(n=>`<option value="${esc(n)}">${esc(jobNameFor(n))}</option>`).join("")}</datalist>`; }

function markHTML(m,withJob){
  const k=KINDS[m.kind]||KINDS.extra;
  const body = m.kind==="critical"
    ? `CRITICAL${m.note?` <span class="mnote">· ${esc(m.note)}</span>`:""}`
    : `<b>${k.sign}${Number(m.n)||1}</b> ${k.short}${m.note?` <span class="mnote">· ${esc(m.note)}</span>`:""}`;
  return `<span class="mark ${k.cls}">${withJob?`<b>${esc(m.job)}</b> `:""}${body}</span>`;
}

/* ========================================================================== *
   RENDER
 * ========================================================================== */
const TABS=[["board","Board"],["jobs","Jobs"],["crew","Crew"],["schedule","Schedule"]];
function renderNav(){
  $("svNav").innerHTML=TABS.map(([k,l])=>`<button data-svtab="${k}" class="${TAB===k?"on":""}">${l}</button>`).join("");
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
}

/* ---------------- BOARD ---------------- */
function renderBoard(){
  const jobs=sortedJobs().filter(j=>j.status!=="complete");
  const all=activeCrew();
  const dep=crewCounts(all.filter(c=>jobsOf(c).length));
  const flags=jobs.filter(j=>!ratioOn(j.id).ok);
  const noFm=jobs.filter(j=>!(j.foreman||"").trim() && !foremenOn(j.id).length);
  const horizon=addDays(TODAY,14);
  const crit=SU_MARKS.filter(m=>m.kind==="critical"&&m.date>=TODAY&&m.date<=horizon);
  const todays=marksOnDay(TODAY).sort((a,b)=>(a.kind==="critical"?-1:1)-(b.kind==="critical"?-1:1));

  let h=`<div class="sv-stats">
    <div class="sv-stat acc"><div class="k">Jobs running</div><div class="v">${jobs.filter(j=>j.status!=="upcoming").length}</div><div class="m">${jobs.filter(j=>j.status==="upcoming").length} upcoming</div></div>
    <div class="sv-stat ok"><div class="k">Crew deployed</div><div class="v">${dep.jl+dep.app}</div><div class="m">${dep.fm} FM · ${dep.jw} JW · ${dep.app} APP</div></div>
    <div class="sv-stat ${unassigned().length?"warn":""}"><div class="k">Unassigned</div><div class="v">${unassigned().length}</div><div class="m">on the bench</div></div>
    <div class="sv-stat ${noFm.length?"warn":"ok"}"><div class="k">No foreman</div><div class="v">${noFm.length}</div><div class="m">${noFm.length?"jobs need one":"every job covered"}</div></div>
    <div class="sv-stat ${flags.length?"crit":"ok"}"><div class="k">Ratio flags</div><div class="v">${flags.length}</div><div class="m">${flags.length?"needs journeymen":"all jobs legal"}</div></div>
    <div class="sv-stat ${crit.length?"crit":""}"><div class="k">Critical days</div><div class="v">${crit.length}</div><div class="m">next 14 days</div></div>
  </div>`;

  // what needs attention right now
  const attention=[];
  flags.forEach(j=>{ const r=ratioOn(j.id);
    attention.push(`<div class="markrow"><span class="chip crit"><i class="dot"></i>Ratio</span>
      <span><span class="jobno">${esc(j.id)}</span> <span class="muted">${esc(jobNameFor(j.id))}</span> —
      ${r.over} apprentice${r.over===1?"":"s"} over. Needs ${r.needJw} more journeyman${r.needJw===1?"":"men"}.</span></div>`); });
  /* every job is run by a foreman, so a job without one is worth seeing first thing */
  noFm.forEach(j=>{
    attention.push(`<div class="markrow"><span class="chip warn"><i class="dot"></i>Foreman</span>
      <span><span class="jobno">${esc(j.id)}</span> <span class="muted">${esc(jobNameFor(j.id))}</span> —
      nobody is running this job yet.</span></div>`); });
  todays.forEach(m=>{ attention.push(`<div class="markrow"><span class="when">Today</span>${markHTML(m,true)}
      <span class="muted">${esc(jobNameFor(m.job))}</span></div>`); });

  h+=`<div class="sv-panel"><div class="sv-ph"><h2>Needs attention</h2><span class="sub">${attention.length} item${attention.length===1?"":"s"}</span></div>
    <div class="sv-pb">${attention.length?attention.join(""):`<div class="sv-empty">Nothing flagged. Every job has a foreman, every job is in ratio, and no day is marked today.</div>`}</div></div>`;

  // the board itself
  h+=`<div class="sv-panel"><div class="sv-ph"><h2>Jobs</h2><span class="sub">manpower · ratio · next flag</span></div>
    <div class="sv-tw"><table class="sv-t"><thead><tr>
      <th>Job</th><th>Foreman</th><th>Project manager</th><th>Crew</th><th>Apprentice ratio</th><th>Start</th><th>Next flag</th>
    </tr></thead><tbody>`;
  if(!jobs.length) h+=`<tr><td colspan="7"><div class="sv-empty">No jobs yet. Add one on the Jobs tab.</div></td></tr>`;
  jobs.forEach(j=>{
    const c=countsOn(j.id), r=ratioFor(c.jl,c.app), nx=nextMarkFor(j.id);
    h+=`<tr class="row" data-svjob="${esc(j.id)}">
      <td><div class="jobno">${esc(j.id)}</div><div class="jobnm">${esc(jobNameFor(j.id)||"—")}</div></td>
      <td>${foremanOf(j)?esc(foremanOf(j)):`<span class="chip warn"><i class="dot"></i>None</span>`}</td>
      <td>${j.pm?esc(j.pm):`<span class="muted">—</span>`}</td>
      <td>${splitHTML(c)}</td>
      <td>${ratioMeter(r)}</td>
      <td class="num muted">${j.startTime?esc(prettyTime(j.startTime)):"—"}</td>
      <td>${nx?`<span class="when muted num" style="margin-right:6px">${esc(relDay(nx.date))}</span>${markHTML(nx,false)}`:`<span class="muted">—</span>`}</td>
    </tr>`;
  });
  h+=`</tbody></table></div></div>`;
  $("svMain").innerHTML=h;
}

/* ---------------- JOBS ---------------- */
function renderJobList(){
  const jobs=sortedJobs();
  let h=`<div class="sv-panel"><div class="sv-ph"><h2>Jobs</h2>
      <button class="btn sm" id="svAddJob">+ Add job</button></div>
    <div class="sv-tw"><table class="sv-t"><thead><tr>
      <th>Job</th><th>Status</th><th>Foreman</th><th>Project manager</th><th>Crew</th><th>Ratio</th><th>Address</th>
    </tr></thead><tbody>`;
  if(!jobs.length) h+=`<tr><td colspan="7"><div class="sv-empty">No jobs yet. Add the first one.</div></td></tr>`;
  jobs.forEach(j=>{
    const c=countsOn(j.id), r=ratioFor(c.jl,c.app);
    const st=(STATUSES.find(s=>s[0]===(j.status||"active"))||STATUSES[0])[1];
    h+=`<tr class="row" data-svjob="${esc(j.id)}">
      <td><div class="jobno">${esc(j.id)}</div><div class="jobnm">${esc(jobNameFor(j.id)||"—")}</div></td>
      <td><span class="chip ${j.status==="complete"?"dim":j.status==="upcoming"?"acc":"ok"}"><i class="dot"></i>${st}</span></td>
      <td>${foremanOf(j)?esc(foremanOf(j)):`<span class="chip warn"><i class="dot"></i>None</span>`}</td>
      <td>${j.pm?esc(j.pm):`<span class="muted">—</span>`}</td>
      <td>${splitHTML(c)}</td>
      <td>${ratioChip(r)}</td>
      <td class="addr">${j.address?esc(j.address):`<span class="muted">—</span>`}</td>
    </tr>`;
  });
  h+=`</tbody></table></div></div>`;
  $("svMain").innerHTML=h;
}

function renderJobDetail(num){
  const j=jobByNum(num);
  if(!j){ viewJob=null; return renderJobList(); }
  const crew=crewOn(num).sort((a,b)=>(clsRank(a)-clsRank(b))||(a.name<b.name?-1:1));
  const c=countsOn(num), r=ratioFor(c.jl,c.app);
  /* anyone not already on this job can be added to it — people can run or work more than one */
  const avail=activeCrew().filter(x=>!jobsOf(x).includes(num))
    .sort((a,b)=>(clsRank(a)-clsRank(b))||(a.name<b.name?-1:1));
  const mk=marksOn(num).filter(m=>m.date>=addDays(TODAY,-7));

  let h=`<button class="sv-back" id="svBack">‹ All jobs</button>`;
  h+=`<div class="sv-panel"><div class="sv-ph">
      <div><h2>${esc(j.id)}</h2><span class="sub">${esc(jobNameFor(num)||"no project name")}</span></div>
      ${ratioChip(r)}</div></div>`;

  h+=`<div class="sv-cols"><div>`;

  /* --- crew panel --- */
  h+=`<div class="sv-panel"><div class="sv-ph"><h2>Manpower</h2>
      ${splitHTML(c)}</div>
    <div class="sv-pb">
      ${ratioMeter(r)}
      <div style="margin-top:10px;font-size:12.5px;color:var(--ink-dim)">${
        r.ok ? (r.app===0&&r.jw===0 ? "No one assigned yet."
              : r.headroom>0 ? `Room for <b style="color:var(--ink)">${r.headroom}</b> more apprentice${r.headroom===1?"":"s"} at this journeyman count.`
              : `At the limit. One more journeyman${r.jw>=4?"":""} is needed before another apprentice.`)
            : `<span style="color:var(--crit)">Over ratio by ${r.over}. Add ${r.needJw} journeyman${r.needJw===1?"":"men"} or move ${r.over} apprentice${r.over===1?"":"s"} off this job.</span>` }</div>
    </div>
    <div class="sv-tw"><table class="sv-t" style="min-width:420px"><tbody>`;
  if(!crew.length) h+=`<tr><td><div class="sv-empty">Nobody assigned to this job yet.</div></td></tr>`;
  crew.forEach(p=>{
    h+=`<tr><td style="width:34px">${clsBadge(p)}</td>
      <td><b>${esc(p.name)}</b>${p.address?`<div class="addr">${esc(p.address)}</div>`:""}</td>
      <td style="width:92px;text-align:right"><button class="btn ghost sm" data-svunassign="${esc(p.id)}" title="Take off this job">Remove</button></td></tr>`;
  });
  h+=`</tbody></table></div>
    <div class="sv-pb" style="border-top:1px solid var(--line-soft)">
      ${avail.length?`<div class="fld"><label>Put someone on this job</label>
        <select class="sel" id="svAssignPick"><option value="">Choose someone…</option>
        ${avail.map(p=>{ const other=jobsOf(p);
          return `<option value="${esc(p.id)}">${esc(p.name)} — ${CLS[clsOf(p)].lbl}${other.length?` (already on ${esc(other.join(", "))})`:" (bench)"}</option>`;
        }).join("")}</select></div>`
      :`<div style="font-size:12.5px;color:var(--ink-faint);margin-bottom:10px">Everyone on the roster is already on this job.</div>`}
      <div class="acts"><button class="btn ghost sm" id="svNewCrewHere">+ Add someone new</button></div>
    </div></div>`;

  /* --- day flags --- */
  h+=`<div class="sv-panel"><div class="sv-ph"><h2>Day flags</h2>
      <button class="btn sm" data-svaddmark="${esc(num)}">+ Mark a day</button></div>
    <div class="sv-pb">${ mk.length ? mk.map(m=>`<div class="markrow">
        <span class="when">${esc(dowShort(m.date))} ${esc(shortDate(m.date))}</span>${markHTML(m,false)}
        <span class="muted num" style="font-size:11px">${esc(relDay(m.date))}</span>
        <button class="x" data-svdelmark="${esc(m.id)}" title="Remove">✕</button></div>`).join("")
      : `<div class="sv-empty">No days flagged. Mark the days this foreman needs extra help, needs fewer hands, or the job goes critical.</div>` }</div></div>`;

  h+=`</div><div>`;

  /* --- details form --- */
  h+=`<div class="sv-panel"><div class="sv-ph"><h2>Job details</h2></div><div class="sv-pb">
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
  </div></div>`;

  h+=`</div></div>`;
  $("svMain").innerHTML=h;
  if($("svBack")) $("svBack").onclick=()=>{ viewJob=null; render(); };
  wirePicker("jdForeman"); wirePicker("jdPm");
  const pick=$("svAssignPick");
  if(pick) pick.onchange=()=>{ const p=SU_CREW.find(x=>x.id===pick.value); if(!p) return;
    const rec={...p, jobs:[...new Set([...jobsOf(p),num])]}; delete rec.job;
    saveCrew(rec).then(()=>syncForeman(rec)).then(render);
    toast(isFm(rec)?`${p.name} is now foreman on ${num}`:`${p.name} → ${num}`); };
  if($("svNewCrewHere")) $("svNewCrewHere").onclick=()=>crewModal(null,num);
}

/* ---------------- CREW ---------------- */
function renderCrew(){
  const all=activeCrew().slice().sort((a,b)=>a.name.toLowerCase()<b.name.toLowerCase()?-1:1);
  const t=crewCounts(all);
  let h=`<div class="sv-stats">
    <div class="sv-stat acc"><div class="k">On the roster</div><div class="v">${all.length}</div><div class="m">${t.fm} FM · ${t.jw} JW · ${t.app} APP</div></div>
    <div class="sv-stat ${unassigned().length?"warn":"ok"}"><div class="k">Unassigned</div><div class="v">${unassigned().length}</div><div class="m">available now</div></div>
    <div class="sv-stat"><div class="k">Foremen</div><div class="v">${t.fm}</div><div class="m">running jobs</div></div>
    <div class="sv-stat"><div class="k">Journey-level</div><div class="v">${t.jl}</div><div class="m">foremen + journeymen</div></div>
    <div class="sv-stat"><div class="k">Apprentices</div><div class="v">${t.app}</div><div class="m">company-wide</div></div>
  </div>`;
  h+=`<div class="sv-panel"><div class="sv-ph"><h2>Crew roster</h2>
      <button class="btn sm" id="svAddCrew">+ Add person</button></div>
    <div class="sv-tw"><table class="sv-t"><thead><tr>
      <th>Class</th><th>Name</th><th>Assigned to</th><th>Address</th><th></th>
    </tr></thead><tbody>`;
  if(!all.length) h+=`<tr><td colspan="5"><div class="sv-empty">No one on the roster yet. Add your first crew member.</div></td></tr>`;
  all.forEach(p=>{
    h+=`<tr class="row" data-svcrew="${esc(p.id)}">
      <td>${clsBadge(p)}</td>
      <td><b>${esc(p.name)}</b>${p.notes?`<div class="jobnm">${esc(p.notes)}</div>`:""}</td>
      <td>${jobsOf(p).length
        ? jobsOf(p).map(n=>`<div><span class="jobno">${esc(n)}</span> <span class="muted">${esc(jobNameFor(n))}</span></div>`).join("")
        : `<span class="chip warn"><i class="dot"></i>Bench</span>`}</td>
      <td class="addr">${p.address?esc(p.address):`<span class="muted">—</span>`}</td>
      <td style="width:60px;text-align:right"><span class="muted">Edit ›</span></td>
    </tr>`;
  });
  h+=`</tbody></table></div></div>`;
  $("svMain").innerHTML=h;
}

/* ---------------- SCHEDULE ---------------- */
function renderSchedule(){
  const days=SCHED_WEEKS*7;
  let h=`<div class="sv-panel"><div class="sv-ph"><h2>Schedule</h2>
      <span class="sub">${SCHED_WEEKS} weeks · tap a day to flag it</span></div>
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
        <button class="x" data-svdelmark="${esc(m.id)}" title="Remove">✕</button></div>`).join("")
      : `<div class="sv-empty">Nothing flagged ahead.</div>` }</div></div>`;
  $("svMain").innerHTML=h;
}

/* ========================================================================== *
   MODALS
 * ========================================================================== */
function openModal(title,body,after){ $("svModalTitle").textContent=title; $("svModalBody").innerHTML=body;
  $("svModal").classList.add("show"); document.body.style.overflow="hidden"; if(after) after(); }
function closeModal(){ $("svModal").classList.remove("show"); document.body.style.overflow=""; }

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
function crewModal(id, presetJob){
  const p = id ? SU_CREW.find(x=>x.id===id) : null;
  /* One person is one row on the roster, so jobs are a set of toggles rather than one choice:
     a foreman can run several jobs without being added to the list twice. */
  const chosen = new Set(p ? jobsOf(p) : (presetJob?[presetJob]:[]));
  const allJobs = SU_JOBS.slice().sort((a,b)=>a.id<b.id?-1:1);
  const cls0 = clsOf(p);
  openModal(p?"Edit crew member":"Add crew member", `
    <div class="fld"><label>Name</label>
      ${pickerHTML("mcName", p?p.name:"", "Start typing a name")}</div>
    <div class="fld"><label>Classification</label>
      <div class="seg three" id="mcCls">${Object.keys(CLS).map(k=>
        `<button data-cls="${k}" class="${cls0===k?"on":""}">${CLS[k].lbl}</button>`).join("")}</div></div>
    <div class="fld"><label>Jobs <span class="muted" style="text-transform:none;letter-spacing:0">(tap to add or remove — one person can be on several)</span></label>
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
    const note=$("mcJobsNote");
    const drawJobs=()=>{ if(note) note.textContent = chosen.size
        ? `On ${chosen.size} job${chosen.size===1?"":"s"}: ${[...chosen].join(", ")}`
        : "Not on a job yet — they'll sit on the bench."; };
    if($("mcJobs")) $("mcJobs").querySelectorAll("[data-mcjob]").forEach(b=>b.onclick=()=>{
      const n=b.dataset.mcjob;
      if(chosen.has(n)) chosen.delete(n); else chosen.add(n);
      b.classList.toggle("on",chosen.has(n)); drawJobs(); });
    drawJobs();
    let cls = cls0;
    $("mcCls").querySelectorAll("[data-cls]").forEach(b=>b.onclick=()=>{ cls=b.dataset.cls;
      $("mcCls").querySelectorAll("[data-cls]").forEach(x=>x.classList.toggle("on",x===b)); });
    $("mcSave").onclick=()=>{
      const name=$("mcName").value.trim(); if(!name){ toast("Enter a name"); return; }
      const addr=$("mcAddr").value.trim(), notes=$("mcNotes").value.trim();
      /* Somebody already on the roster under this name is the same person, so fold the two
         together — add the jobs to the row that's already there instead of making a second one. */
      const dup=crewByName(name, p?p.id:null);
      if(dup){
        const rec={ ...dup, name:dup.name, cls,
                    jobs:[...new Set([...jobsOf(dup),...chosen])],
                    address:addr||dup.address||"", notes:notes||dup.notes||"", active:true };
        delete rec.job;
        if(p) delCrew(p.id);
        saveCrew(rec).then(()=>syncForeman(rec)).then(render); closeModal();
        toast(`${dup.name} is already on the roster — updated that one instead of adding a second.`);
        return;
      }
      const rec={ id:p?p.id:rid(), name, cls, jobs:[...chosen], address:addr, notes, active:true };
      const fmJobs=isFm(rec)?rec.jobs:[];
      saveCrew(rec).then(()=>syncForeman(rec)).then(render); closeModal();
      toast(fmJobs.length ? `${name} is foreman on ${fmJobs.join(", ")}` : (p?"Saved":`${name} added`));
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
        <button class="x" data-svdelmark="${esc(m.id)}">✕</button></div>`).join("")}</div>`:""}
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
  // let a focused field commit before anything re-renders
  const ae=document.activeElement;
  if(ae && /INPUT|TEXTAREA|SELECT/.test(ae.tagName) && ae.blur && !e.target.closest("input,textarea,select")) ae.blur();

  if(e.target.closest("[data-svclose]") || e.target===$("svModal")){ closeModal(); return; }

  const tab=e.target.closest("[data-svtab]");
  if(tab){ TAB=tab.dataset.svtab; viewJob=null; render(); return; }

  const dm=e.target.closest("[data-svdelmark]");
  if(dm){ e.stopPropagation(); delMark(dm.dataset.svdelmark).then(render);
    if($("svModal").classList.contains("show")) closeModal(); return; }

  const um=e.target.closest("[data-svunassign]");
  if(um){ e.stopPropagation(); const p=SU_CREW.find(x=>x.id===um.dataset.svunassign);
    if(p && viewJob){ const left=jobsOf(p).filter(n=>n!==viewJob);
      const rec={...p, jobs:left}; delete rec.job;
      saveCrew(rec).then(render);
      toast(left.length?`${p.name} off ${viewJob}`:`${p.name} → bench`); } return; }

  const am=e.target.closest("[data-svaddmark]");
  if(am){ markModal(am.dataset.svaddmark,null); return; }

  const day=e.target.closest("[data-svday]");
  if(day){ markModal(null,day.dataset.svday); return; }

  const dj=e.target.closest("[data-svdeljob]");
  if(dj){ const id=dj.dataset.svdeljob;
    if(!confirm(`Delete job ${id}? Crew assigned to it go back to the bench.`)) return;
    crewOn(id).forEach(p=>{ const rec={...p, jobs:jobsOf(p).filter(n=>n!==id)}; delete rec.job; saveCrew(rec); });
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
    <div class="sv-mh"><h3 id="svModalTitle">—</h3><button class="sv-x" data-svclose="1">✕</button></div>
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
