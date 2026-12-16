/* ============================================================================
   Look-Ahead — a standalone 3-week lookahead app, modeled on Arctic's own
   "3 Week Look Ahead" spreadsheet.

   Independent of the main equipment/safety app: its own page, its own Firestore
   collections (all prefixed `la`), its own styles. It reuses only the shared
   Firebase project + the signed-in identity (er_user).

   Model:
     - One lookahead PER FOREMAN per week. Each task is tagged to a job, and
       carries a crew count for each of the 21 days (Mon–Sun × 3 weeks), exactly
       like the paper form. Daily totals roll up at the bottom.
     - Six requirement boxes match the form: Labor, Fabrication/Detailing,
       Special Inspections/Permits/Tools, Sub Coordination, Material/Delivery,
       and Change Order Approval.
     - Weeks run Mon–Sun; the current week rolls forward each week.
   Roles (set in the main app's Admin → Manage People → Look-Ahead, stored on the
   person's record): FOREMAN (fills their own), MANAGEMENT (sees every foreman
   and can adjust what they entered, plus the labor roll-up). Visibility is soft.
============================================================================ */
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-app.js";
import { getFirestore, initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
         collection, onSnapshot, doc, setDoc, serverTimestamp }
  from "https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore.js";
import { esc, normJob, isRealJob, MON } from "./format.js";
import { LA_TRADES as TRADES, seedSampleCompany } from "./lookahead-data.js";
import { isSuper } from "./super-access.js";

const DAY_LBL = ["M","T","W","T","F","S","S"];
// The six requirement/notes boxes from the paper form, in order.
const REQS = [["labor","Labor Requirements"],["fab","Fabrication / Detailing"],
  ["special","Special Inspections, Permits, Tools or Equipment"],["sub","Sub Coordination"],
  ["material","Material or Delivery Requirements"],["co","Change Order Approval"]];

/* ---------- tiny DOM helpers ---------- */
const $ = id => document.getElementById(id);
function toast(msg){ const h=$("laToastHost"); if(!h) return; const d=document.createElement("div"); d.textContent=msg;
  h.appendChild(d); setTimeout(()=>d.remove(), 2600); }
const rid = () => "x"+Math.random().toString(36).slice(2,9);

/* ---------- Firebase (same config + offline cache + dead-client recovery as the main app) ---------- */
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
function saveMsg(e){ if(fbIsDead(e)) return "the database connection dropped — reload and try again";
  if(e&&e.code==="permission-denied") return "you don't have permission to change that";
  if(e&&e.code==="unavailable") return "no connection right now — it'll save when you're back online";
  return (e&&(e.code||e.message))||String(e); }

/* ---------- identity (shared with the main app via er_user) ---------- */
function loadUser(){ try{ const n=JSON.parse(localStorage.getItem("er_user")||localStorage.getItem("er_name")||"null"); return (n&&n.first)?n:null; }catch(e){ return null; } }
let USER=loadUser();
const nameNorm=(f,l)=>(String(f||"")+" "+String(l||"")).toLowerCase().replace(/[^a-z0-9 ]/g,"").replace(/\s+/g," ").trim();
const personId=(f,l)=>{ const s=nameNorm(f,l).replace(/ /g,"-"); return "p-"+(s||Math.random().toString(36).slice(2)); };

/* ---------- week + day math (Mon–Sun) ---------- */
function isoD(d){ return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`; }
function mondayOf(d){ const x=new Date(d); const off=(x.getDay()+6)%7; x.setDate(x.getDate()-off); x.setHours(0,0,0,0); return x; }
function addDays(iso,n){ const d=new Date(iso+"T00:00:00"); d.setDate(d.getDate()+n); return isoD(d); }
/* This week's Monday. NOT a const: a phone can keep this page open for weeks, and if we never
   recomputed it the sheet would stay stuck on whatever week the page was first opened in. */
let CUR_WEEK = isoD(mondayOf(new Date()));
function checkWeekRollover(){
  const now=isoD(mondayOf(new Date()));
  if(now===CUR_WEEK) return;
  CUR_WEEK=now; histWeek=null; SHEET_DOC_ID=null; SHEET_FALLBACK=null; OPEN_WEEK=null;
  ensureCurrentWeek(); render();
}
const weekStartN = n => addDays(CUR_WEEK, n*7);                 // n = 0,1,2
const dayIso = i => addDays(CUR_WEEK, i);                       // i = 0..20
function weekRangeLabel(monIso){ const m=new Date(monIso+"T00:00:00"), s=new Date(m); s.setDate(s.getDate()+6);
  const f=d=>MON[d.getMonth()]+" "+d.getDate(); return f(m)+" – "+f(s); }
function dayDM(i){ const d=new Date(dayIso(i)+"T00:00:00"); return (d.getMonth()+1)+"/"+d.getDate(); }
// Always hand back a 21-length crew-per-day array for a task.
function taskDays(t){ const a=Array.isArray(t.days)?t.days.slice(0,21):[]; while(a.length<21) a.push(0); return a.map(n=>Number(n)||0); }

/* ---------- live state ---------- */
// JOBDIR maps job number -> job name, built from the main app's equipment data (arrivals,
// rentals, tool rentals) so a job number a foreman types fills in the same name the main site shows.
let LA_JOBS=[], LA_WEEKS=[], PEOPLE=[], META={seeded:false,removed:false};
let JOBDIR={}, JOBDIR_SRC={arrivals:{},rentals:{},toolRentals:{}};
function rebuildJobDir(){ const m={}; ["arrivals","rentals","toolRentals"].forEach(k=>{
  Object.entries(JOBDIR_SRC[k]).forEach(([n,name])=>{ if(name) m[n]=name; else if(!(n in m)) m[n]=""; }); }); JOBDIR=m; }
function ingestJobs(into, snap){ const m={}; snap.forEach(d=>{ const v=d.data(); const num=normJob(v.jobNumber||"");
  if(!num || !isRealJob(num)) return; const name=(v.jobName||"").trim(); if(name) m[num]=name; else if(!(num in m)) m[num]=""; });
  JOBDIR_SRC[into]=m; rebuildJobDir(); render(); }
// All known job numbers -> names: the equipment directory plus any Look-Ahead-only jobs.
function jobDirectory(){ const m={...JOBDIR}; LA_JOBS.forEach(j=>{ if(j.jobName) m[j.jobNumber]=j.jobName; else if(!(j.jobNumber in m)) m[j.jobNumber]=""; }); return m; }
let TAB="", histWeek=null, viewForemanId=null, viewJobNumber=null, laborSort="job", seeding=false, ensuringWeek=false, peopleLoaded=false, weeksLoaded=false;
const OPEN=new Set();                              // which collapsible "other" sections are expanded
let SHEET_DOC_ID=null, SHEET_FALLBACK=null;   // the week doc currently shown as an editable sheet (+ a fallback for one not yet created)

// Roles live on the person's record in the main app (people/{id}.laRole / .laTrade).
// PM + Superintendent were merged into "management"; old records are read as management.
function myPerson(){ return (USER && PEOPLE.find(p=>p.id===USER.id)) || null; }
function roleOf(p){ const r=p&&p.laRole; return (r==="pm"||r==="super")?"management":(r||""); }
// Being named as a PM on any job is itself access to the (read-only) management view — no admin
// role needed. Matched by person id, else by name (so a name typed before someone is a member
// links up once they are), which is why naming a PM must make them see the job.
function amNamedPm(){ if(!USER) return false; return LA_JOBS.some(j=>managingJob(j.jobNumber)); }
/* The superintendent plans the company's manpower off these sheets, so he reads them whether or
   not anyone remembered to set a Look-Ahead role on his record. */
function myRole(){ const r=roleOf(myPerson()); if(r) return r;
  if(isSuper(USER)) return "management";
  return amNamedPm()?"management":""; }
function myTrade(){ const p=myPerson(); return p?(p.laTrade||""):""; }
function personName(id){ const p=PEOPLE.find(x=>x.id===id); return p?(p.first+" "+p.last).trim():id; }
// Favorites (management pins a job or foreman to the top of their own view). Stored on the person.
const myFavJobs = () => { const p=myPerson(); return (p&&p.laFavJobs)||[]; };
const myFavForemen = () => { const p=myPerson(); return (p&&p.laFavForemen)||[]; };
async function toggleFav(field, val){ if(!USER) return; const p=myPerson()||{}; const cur=Array.isArray(p[field])?p[field].slice():[];
  const i=cur.indexOf(val); if(i>=0) cur.splice(i,1); else cur.unshift(val);
  try{ await setDoc(doc(db,"people",USER.id),{[field]:cur,updatedAt:serverTimestamp()},{merge:true}); }catch(e){ fbNote(e,"fav"); toast("Couldn't save"); } }
const normName = s => String(s||"").toLowerCase().replace(/[^a-z0-9 ]/g,"").replace(/\s+/g," ").trim();
const myFullName = () => normName(USER?USER.first+" "+USER.last:"");
// PM name(s) the foreman assigned to a job, stored on the job record (normalized to plain names).
function pmsForJob(num){ return ((LA_JOBS.find(j=>j.jobNumber===num)||{}).pms||[]).map(pm=>typeof pm==="object"?pm.name:pm); }
// Jobs this signed-in person is the PM on (matched by their name).
function managingJob(num){ const me=myFullName(); return pmsForJob(num).some(n=>normName(n)===me); }

/* ---------- data listeners ---------- */
function startSync(){
  if(!fbReady){ peopleLoaded=true; weeksLoaded=true; render(); return; }
  // Every handler re-renders on success AND error, so a slow or denied read can never leave the
  // page stuck on the loading skeleton — it falls through to the sign-in or access message.
  onSnapshot(collection(db,"laJobs"),  s=>{ const l=[]; s.forEach(d=>l.push({id:d.id,...d.data()})); LA_JOBS=l; render(); }, e=>{ fbNote(e,"laJobs"); render(); });
  onSnapshot(collection(db,"laWeeks"), s=>{ const l=[]; s.forEach(d=>l.push({id:d.id,...d.data()})); LA_WEEKS=l; weeksLoaded=true; render(); }, e=>{ weeksLoaded=true; fbNote(e,"laWeeks"); render(); });
  onSnapshot(collection(db,"people"),  s=>{ const l=[]; s.forEach(d=>{const v=d.data(); l.push({id:d.id,first:v.first||"",last:v.last||"",email:v.email||"",laRole:v.laRole||"",laTrade:v.laTrade||"",laFavJobs:Array.isArray(v.laFavJobs)?v.laFavJobs:[],laFavForemen:Array.isArray(v.laFavForemen)?v.laFavForemen:[]});}); PEOPLE=l; peopleLoaded=true; render(); }, e=>{ peopleLoaded=true; fbNote(e,"people"); render(); });
  onSnapshot(doc(db,"laMeta","seed"), d=>{ META=d.exists()?{seeded:!!d.data().seeded,removed:!!d.data().removed}:{seeded:false,removed:false}; maybeSeed(); render(); }, e=>{ fbNote(e,"laMeta"); render(); });
  // The main app's equipment data is the source of job numbers + names.
  onSnapshot(collection(db,"arrivals"),    s=>ingestJobs("arrivals",s),    e=>fbNote(e,"arrivals"));
  onSnapshot(collection(db,"rentals"),     s=>ingestJobs("rentals",s),     e=>fbNote(e,"rentals"));
  onSnapshot(collection(db,"toolRentals"), s=>ingestJobs("toolRentals",s), e=>fbNote(e,"toolRentals"));
  setTimeout(()=>{ if(!peopleLoaded){ peopleLoaded=true; render(); } }, 4000);
}

/* ---------- week docs ---------- */
const weekDocId = (foremanId,ws) => `${foremanId}__${ws}`;
const myWeek = ws => LA_WEEKS.find(w=>w.foremanId===USER.id && w.weekStart===ws) || null;
const weekFor = (foremanId,ws) => LA_WEEKS.find(w=>w.foremanId===foremanId && w.weekStart===ws) || null;
function priorWeekFor(foremanId, before){
  return LA_WEEKS.filter(w=>w.foremanId===foremanId && w.weekStart<before).sort((a,b)=>b.weekStart<a.weekStart?-1:1)[0] || null;
}
async function writeWeek(w, note){
  try{ await setDoc(doc(db,"laWeeks",weekDocId(w.foremanId,w.weekStart)), {...w, updatedAt:serverTimestamp()}, {merge:true});
       if(note) toast(note); }
  catch(e){ fbNote(e,"writeWeek"); toast("Couldn't save: "+saveMsg(e)); }
}
// The doc backing the open sheet: the live loaded doc, or the fallback object the sheet was
// rendered from (writing it creates the doc the first time anyone fills this foreman's week).
function sheetDoc(){ return (SHEET_DOC_ID && LA_WEEKS.find(w=>w.id===SHEET_DOC_ID)) || SHEET_FALLBACK; }
// Prefer the live equipment-received name; fall back to a Look-Ahead-only job's stored name.
const jobNameFor = num => JOBDIR[num] || (LA_JOBS.find(x=>x.jobNumber===num)||{}).jobName || "";
// Jobs are created just by typing their number into a row; keep the shared job record in step.
function upsertJob(w, num, name){ if(!num) return; const ex=LA_JOBS.find(j=>j.jobNumber===num);
  const fm={id:w.foremanId,name:w.foremanName||"",trade:w.trade||""};
  const foremen=[...((ex&&ex.foremen)||[])]; if(!foremen.some(f=>f.id===fm.id)) foremen.push(fm);
  const rec={ jobNumber:num, jobName:(name||(ex&&ex.jobName)||""), foremen, updatedAt:serverTimestamp(), createdAt:(ex&&ex.createdAt)||serverTimestamp() };
  setDoc(doc(db,"laJobs",num),rec,{merge:true}).catch(e=>fbNote(e,"upsertJob")); }

/* ========================================================================== *
   RENDER
 * ========================================================================== */
/* ?foreman=<person id or name> opens straight on that foreman's three-week sheet. The manpower
   board links here from every foreman's name, and it knows foremen by name, so a name is taken
   as well as an id. Done once: after that the page is the user's to move around. */
const DEEP_FM = (()=>{ try{ return new URLSearchParams(location.search).get("foreman")||""; }
  catch(e){ return ""; } })();
let deepFmDone=false;
function applyDeepForeman(role){
  if(deepFmDone || !DEEP_FM) return;
  if(role!=="management") return;          // nothing to open it in; leave the link unanswered
  const k=normName(DEEP_FM);
  const p=PEOPLE.find(x=>x.id===DEEP_FM) || PEOPLE.find(x=>normName(x.first+" "+x.last)===k);
  const w=p?null:LA_WEEKS.find(x=>x.foremanId===DEEP_FM || normName(x.foremanName||"")===k);
  const id=p?p.id:(w?w.foremanId:"");
  // The sheets arrive after the people do, so a name we can't place yet is tried again next render.
  if(!id){ if(weeksLoaded) deepFmDone=true; return; }
  deepFmDone=true;
  TAB="foremen"; viewForemanId=id;
}
function navFor(role){
  if(role==="foreman")    return [["mine","My Look-Ahead"],["history","History"]];
  if(role==="management") return [["foremen","Foremen"],["labor","Labor"],["jobs","Jobs"]];
  return [["locked","Look-Ahead"]];
}
function render(){
  // While the user is typing in a grid cell, a row field, or a notes box, don't rebuild under them.
  const ae=document.activeElement;
  if(ae && ae.closest && ae.closest("#laMain [data-mp], #laMain [data-req], #laMain [data-pmjob]")) return;

  if($("laWhoName")){ if(USER){ $("laWhoAv").textContent=((USER.first[0]||"")+(USER.last[0]||"")).toUpperCase(); $("laWhoName").textContent=USER.first; }
    else { $("laWhoAv").textContent="?"; $("laWhoName").textContent="Sign in"; } }
  $("laWeekLabel").textContent = "Week of "+weekRangeLabel(CUR_WEEK);
  SHEET_DOC_ID=null;

  if(!USER){ renderSignIn(); return; }
  if(!peopleLoaded){ $("laMain").innerHTML=`<div class="la-skel"></div>`; return; }
  const role=myRole();
  applyDeepForeman(role);
  const tabs=navFor(role);
  if(!tabs.some(t=>t[0]===TAB)) TAB=tabs[0][0];
  $("laNav").innerHTML=tabs.map(([k,l])=>`<button data-latab="${k}" class="${k===TAB?"on":""}">${esc(l)}</button>`).join("");

  if(!role){
    $("laMain").innerHTML=`<div class="la-notice">You need Look-Ahead access set up to use this.</div>
      <div class="la-card"><div class="la-sub">Whoever manages the crew sets this up in the main app: <b>Admin → Manage People → Look-Ahead</b>.</div></div>`;
    return;
  }
  if(TAB==="mine") renderMine();
  else if(TAB==="history") renderHistory();
  else if(TAB==="foremen"){ if(viewForemanId) renderForemanSheet(viewForemanId); else renderForemenList(); }
  else if(TAB==="labor") renderLabor();
  else if(TAB==="jobs"){ if(viewJobNumber) renderJobSheet(viewJobNumber); else renderJobs(); }
}

function renderSignIn(){
  const opts=PEOPLE.slice().sort((a,b)=>nameNorm(a.first,a.last)<nameNorm(b.first,b.last)?-1:1)
    .map(p=>`<option value="${esc(p.id)}">${esc((p.first+" "+p.last).trim())}</option>`).join("");
  $("laMain").innerHTML=`<div class="la-card"><div class="la-h">Who are you?</div>
    <div class="la-sub">Pick your name (same as the main app). Not listed? Type it in.</div>
    <div class="la-field"><label>Choose your name</label><select class="la-sel" id="siPick"><option value="">—</option>${opts}</select></div>
    <div class="la-row"><div class="la-field" style="flex:1"><label>First</label><input class="la-in" id="siFirst"></div>
      <div class="la-field" style="flex:1"><label>Last</label><input class="la-in" id="siLast"></div></div>
    <button class="la-btn wide" id="siGo">Continue</button></div>`;
  $("siPick").onchange=()=>{ const p=PEOPLE.find(x=>x.id===$("siPick").value); if(p){ $("siFirst").value=p.first; $("siLast").value=p.last; } };
  $("siGo").onclick=()=>{ const f=$("siFirst").value.trim(), l=$("siLast").value.trim(); if(!f||!l){ toast("Enter your name"); return; }
    const picked=PEOPLE.find(x=>x.id===$("siPick").value);
    USER={first:f,last:l,email:picked?picked.email:"",id:picked?picked.id:personId(f,l)};
    try{ localStorage.setItem("er_user",JSON.stringify(USER)); }catch(e){}
    render(); };
}

/* ---------------- THE SHEET: an Excel-style day-by-day grid (all three weeks across) ---------- */
async function ensureCurrentWeek(){
  // Wait for laWeeks to load, or a fast roles-first snapshot would overwrite a real week empty.
  if(!USER || myRole()!=="foreman" || ensuringWeek || !weeksLoaded) return;
  if(myWeek(CUR_WEEK)) return;
  ensuringWeek=true;
  const prior=priorWeekFor(USER.id, CUR_WEEK);
  let tasks=[], reqs={}, dayTasks=[], weekReqs=[{},{},{}];
  if(prior && prior.weekStart===addDays(CUR_WEEK,-7)){
    // Last week ran straight into this one: roll the grid forward a week. Each task's days shift
    // left by 7, and tasks with nothing left to do drop off.
    tasks=(prior.tasks||[]).map(t=>{ const d=taskDays(t), nd=new Array(21).fill(0);
      for(let i=0;i<14;i++) nd[i]=d[i+7]; return {id:rid(),job:t.job,cls:rowCls(t),text:t.text,days:nd}; })
      .filter(t=>t.days.some(n=>n>0));
    // Week 2 and 3's notes become week 1 and 2's; week 3 starts blank.
    weekReqs=[reqsFor(prior,1),reqsFor(prior,2),{}]; reqs={...weekReqs[0]};
    // Carry day-detail tasks forward too: shift each one's start back a week, keep the part still ahead.
    dayTasks=getDayTasks(prior).map(t=>{ const start=t.start-7, span=t.span||1;
      if(start+span<=0) return null;                 // entirely in the past now
      const ns=Math.max(0,start); return {id:rid(), text:t.text, men:t.men||0, job:t.job||"", start:ns, span:Math.min(span-(ns-start),21-ns)}; })
      .filter(Boolean);
  }else if(prior){
    // The last sheet is older than last week, so its numbers and notes say nothing about now —
    // carrying them forward is what made an old sheet come back looking like this week. Keep only
    // the jobs, with every day blank, so the foreman doesn't have to pick them all again.
    const seen=new Set();
    (prior.tasks||[]).forEach(t=>{ const job=(t.job||"").trim(); if(!job||seen.has(job)) return;
      seen.add(job); tasks=tasks.concat(newJobRows(job)); });
  }
  // A new week starts at the beginning: nothing is signed off until the foreman walks it through.
  const rec={ foremanId:USER.id, foremanName:(USER.first+" "+USER.last).trim(), trade:myTrade(),
    weekStart:CUR_WEEK, tasks, reqs, weekReqs, dayTasks, steps:[0,0,0], dateCompleted:"", updatedAt:serverTimestamp() };
  try{ await setDoc(doc(db,"laWeeks",weekDocId(USER.id,CUR_WEEK)), rec); }
  catch(e){ fbNote(e,"ensureWeek"); }
  finally{ ensuringWeek=false; }
}
/* Every job on the sheet carries exactly two rows: journeymen and apprentices. The foreman picks
   the job from a list and then only ever types digits — no task text, no project name, no job
   number keyed in by hand. Older sheets stored one untyped row per job; those read as journeymen. */
const ROW_CLS = [["jw","Journeymen"],["app","Apprentices"]];
const rowCls  = t => (t && t.cls==="app") ? "app" : "jw";
const clsLabel= c => (ROW_CLS.find(x=>x[0]===c)||ROW_CLS[0])[1];
/* Old sheets could carry several rows for the same job, one per task. One job now means one pair of
   rows, so those are added together the first time the sheet is opened — nobody's numbers are lost,
   they just land on the journeyman line where they were already being counted. */
function mergeDupRows(w){
  const seen=new Map(); const out=[]; let changed=false;
  (w.tasks||[]).forEach(t=>{ const key=(t.job||"").trim()+"|"+rowCls(t); const prev=seen.get(key);
    if(!prev){ const row={...t, cls:rowCls(t), days:taskDays(t)}; seen.set(key,row); out.push(row); if(t.cls!==row.cls) changed=true; return; }
    const d=taskDays(t); for(let i=0;i<21;i++) prev.days[i]+=d[i];
    if(!prev.text && t.text) prev.text=t.text;
    changed=true; });
  if(changed) w.tasks=out;
  return changed;
}
// The jobs on a sheet, in the order they were added, each with its two rows (missing ones stubbed).
function sheetJobs(w){
  const order=[], byJob={};
  (w.tasks||[]).forEach(t=>{ const job=(t.job||"").trim();
    if(!(job in byJob)){ byJob[job]={}; order.push(job); }
    byJob[job][rowCls(t)]=t; });
  return order.map(job=>({ job, rows: ROW_CLS.map(([c])=>byJob[job][c] || {id:"", job, cls:c, days:[]}) }));
}
// The two rows a job gets when it is added.
const newJobRows = job => ROW_CLS.map(([c])=>({id:rid(), job, cls:c, text:"", days:new Array(21).fill(0)}));

// The spreadsheet grid: job column (sticky) + 21 day columns (M–S x3) + a Men total, and a
// TOTAL/day row. editable=true shows number boxes; false shows plain numbers. Scrolls sideways.
/* The grid. `wk` limits it to one week's seven days (the foreman works a week at a time); leave it
   out for all 21 days at once, which is how management reads a sheet. Day numbers stay absolute
   (0–20) in data-mp either way, so a box means the same thing wherever it is drawn. */
function mpGrid(w, editable, wk){
  const jobs=sheetJobs(w);
  const cols=[]; const lo=(wk==null)?0:wk*7, hi=(wk==null)?21:wk*7+7;
  for(let i=lo;i<hi;i++) cols.push(i);
  let head=`<tr><th class="tcol" rowspan="2">Job</th>`;
  if(wk==null) for(let k=0;k<3;k++) head+=`<th colspan="7" class="wkh w${k+1}">Week ${k+1}</th>`;
  else head+=`<th colspan="7" class="wkh w${wk+1}">${esc(weekRangeLabel(weekStartN(wk)))}</th>`;
  head+=`<th class="men" rowspan="2">Men</th></tr><tr>`;
  cols.forEach(i=>{ head+=`<th class="dh w${Math.floor(i/7)+1}">${DAY_LBL[i%7]}<span>${dayDM(i)}</span></th>`; });
  head+=`</tr>`;
  let body="";
  jobs.forEach(({job,rows})=>{
    rows.forEach((t,ri)=>{ const days=taskDays(t), c=rowCls(t);
      const men=cols.reduce((a,i)=>a+days[i],0);
      // The job number sits on the first of its two rows; the second just names the second trade level.
      const left=`<div class="jcell ro">`
        + (ri===0
            ? `<span class="tc-job">${esc(job||"—")}${editable?`<button class="rin-del" data-lajobdel="${esc(job)}" title="Take this job off the sheet">×</button>`:""}</span>`
              +`<span class="tc-name">${esc(jobNameFor(job)||"")}</span>`
            : "")
        + `<span class="tc-cls ${c}">${clsLabel(c)}</span></div>`;
      body+=`<tr class="r-${c}${ri===0?" jstart":""}"><td class="tcol">${left}</td>`;
      cols.forEach(i=>{ const v=days[i];
        body+= editable
          ? `<td class="day w${Math.floor(i/7)+1}"><input inputmode="numeric" maxlength="2" data-mp="${esc(job)}|${c}|${i}" value="${v||""}"></td>`
          : `<td class="day w${Math.floor(i/7)+1}">${v||""}</td>`; });
      body+=`<td class="men num">${men||""}</td></tr>`;
    });
  });
  const tot=new Array(21).fill(0); (w.tasks||[]).forEach(t=>{ const d=taskDays(t); for(let i=0;i<21;i++) tot[i]+=d[i]; });
  let totrow=`<tr class="totr"><td class="tcol">TOTAL / day</td>`;
  cols.forEach(i=>{ totrow+=`<td class="day num w${Math.floor(i/7)+1}">${tot[i]||""}</td>`; });
  totrow+=`<td class="men num">${cols.reduce((a,i)=>a+tot[i],0)||""}</td></tr>`;
  const empty = `<tr><td class="tcol">${editable?"No jobs yet — tap the button below.":"No jobs."}</td><td colspan="${cols.length+1}"></td></tr>`;
  return `<div class="la-grid"><table class="la-mp${wk==null?"":" one"}"><thead>${head}</thead><tbody>${body||empty}${totrow}</tbody></table></div>`;
}
/* Picking a job: every job the site already knows about, as one big button each. Typing is the
   fallback for a job the site has never seen, not the way in. */
function addJobModal(){
  const w=sheetDoc(); if(!w){ toast("Loading…"); return; }
  const on=new Set((w.tasks||[]).map(t=>(t.job||"").trim()));
  const dir=jobDirectory();
  const avail=Object.keys(dir).filter(n=>n && !on.has(n)).sort();
  const list=avail.length
    ? `<div class="la-picklist">${avail.map(n=>`<button type="button" class="la-pick" data-lapickjob="${esc(n)}">
         <span class="p-job">${esc(n)}</span><span class="p-name">${esc(dir[n]||"")}</span></button>`).join("")}</div>`
    : `<div class="la-sub">Every job the site knows about is already on your sheet.</div>`;
  openModal("Add a job", `${list}
    <div class="la-other"><div class="la-sub">Not in the list?</div>
      <div class="la-otherrow"><input class="la-in" id="laOtherJob" placeholder="Job number" inputmode="numeric"
        autocomplete="off" autocorrect="off" spellcheck="false">
      <button class="la-btn" id="laOtherAdd">Add</button></div></div>`);
}
function addJobToSheet(num){
  const job=normJob(num); if(!job) return;
  const w=sheetDoc(); if(!w) return;
  if((w.tasks||[]).some(t=>(t.job||"").trim()===job)){ toast(`${job} is already on your sheet`); closeModal(); return; }
  w.tasks=(w.tasks||[]).concat(newJobRows(job));
  upsertJob(w, job, jobNameFor(job)||"");
  closeModal(); writeWeek(w).then(render);
}
// The crew total for each of the 21 days, summed across every task.
function dayCrewTotals(w){ const tot=new Array(21).fill(0); (w.tasks||[]).forEach(t=>{ const d=taskDays(t); for(let i=0;i<21;i++) tot[i]+=d[i]; }); return tot; }
// The distinct job numbers that have crew on each day, from the manpower grid — drives the day badges.
function dayJobBadges(w){ const out=Array.from({length:21},()=>[]);
  (w.tasks||[]).forEach(t=>{ const d=taskDays(t), job=(t.job||"").trim(); if(!job) return;
    for(let i=0;i<21;i++){ if(d[i]>0 && !out[i].includes(job)) out[i].push(job); } }); return out; }
/* Day-detail tasks: [{id,text,start,span,men,job}]. A ten-man day is usually several jobs of work
   at once — five hanging mains, three on boxes, two sleeving shafts — so a task carries how many
   men are on it and, when the foreman has more than one job that week, which job it is for.
   Older tasks have neither; they read as 0 men, which simply means "not broken down". */
function getDayTasks(w){
  if(Array.isArray(w.dayTasks)) return w.dayTasks.map(t=>({id:t.id||rid(), text:String(t.text||""),
    start:Math.max(0,Math.min(20,t.start|0)), span:Math.max(1,Math.min(21-(t.start|0),t.span|0||1)),
    men:Math.max(0,Math.min(99,Number(t.men)||0)), job:String(t.job||"").trim()}));
  const out=[]; (Array.isArray(w.dayNotes)?w.dayNotes:[]).forEach((n,i)=>{ if(n&&String(n).trim()) out.push({id:rid(),text:String(n).trim(),start:i,span:1,men:0,job:""}); });
  return out;
}
// How a day's crew is split across its tasks, against what the grid says the day needs.
function daySplit(w,i,dtasks){
  const here=tasksForDay(dtasks||getDayTasks(w),i);
  const onTasks=here.reduce((a,t)=>a+(t.men||0),0);
  const asked=(dayCrewTotals(w)[i])||0;
  return { here, onTasks, asked, spare: asked-onTasks };
}
const tasksForDay=(list,i)=>list.filter(t=>i>=t.start && i<t.start+t.span);
/* The three weeks, a day to a line. Seven boxes across a phone leaves about 45px a box, which is
   not enough to read a job number or a sentence — so the days run down the page instead, each one
   wide enough for its date, its head count, its job numbers and the work spelled out in full.
   Scrolling costs nothing; squinting does. Tap a day to add or read what is happening. */
/* `only` limits the list to one week, which is how the foreman fills it in; leave it out for all
   three weeks at once, which is how management reads it. */
function dayCalendar(w, editable, only){
  const crew=dayCrewTotals(w), badges=dayJobBadges(w), dtasks=getDayTasks(w), todayIso=isoD(new Date());
  let h=`<div class="la-days${only!=null?" one":""}">`;
  for(let wk=0;wk<3;wk++){
    if(only!=null && wk!==only) continue;
    h+=`<section class="dcol w${wk+1}">`
      +(only!=null?"":`<div class="dwk">Week ${wk+1} · ${esc(weekRangeLabel(weekStartN(wk)))}</div>`);
    for(let d=0;d<7;d++){ const i=wk*7+d, c=crew[i]||0, iso=dayIso(i);
      const dts=tasksForDay(dtasks,i), jb=badges[i];
      const quiet=!c && !dts.length;
      const cls=`drow w${wk+1}${iso===todayIso?" today":""}${quiet?" quiet":""}`;
      const head=`<div class="dr-when"><span class="dr-dow">${DAY_FULL[d]}</span>`
        +`<span class="dr-date">${esc(dayDM(i))}</span>`
        +(iso===todayIso?`<span class="dr-today">Today</span>`:"")+`</div>`;
      const meta=`<div class="dr-meta">${c?`<span class="dr-crew">${c} men</span>`:""}`
        +(jb.length?jb.map(j=>`<span class="jbadge">${esc(j)}</span>`).join(""):"")+`</div>`;
      /* The breakdown: one line per piece of work, with how many men are on it. A day where the
         numbers don't add up to the grid says so, rather than quietly disagreeing with itself. */
      const sp=daySplit(w,i,dtasks);
      const multi=jb.length>1;   // only name the job when the day actually has more than one
      const tasks=dts.length
        ? `<div class="dr-tasks">${dts.map(t=>`<div class="ctask">`
            +(t.men?`<span class="tmen">${t.men}</span>`:"")
            +(multi&&t.job?`<span class="tjob">${esc(t.job)}</span>`:"")
            +`<span class="ttext">${t.start<i?`<span class="cont">carries on</span> `:""}${esc(t.text)}</span></div>`).join("")}
           ${sp.onTasks&&sp.spare>0?`<div class="dr-spare">${sp.spare} of ${sp.asked} not on a task yet</div>`:""}
           ${sp.onTasks&&sp.spare<0?`<div class="dr-spare over">${sp.onTasks} men on tasks, ${sp.asked} asked for above</div>`:""}</div>`
        : ((editable && !quiet)?`<div class="dr-add">Tap to say what is happening</div>`:"");
      const inner=`${head}<div class="dr-body">${meta}${tasks}</div>`;
      h+= editable ? `<button class="${cls}" data-daynote="${i}">${inner}</button>`
        : (dts.length ? `<button class="${cls}" data-daynoteview="${i}">${inner}</button>`
             : `<div class="${cls} flat">${inner}</div>`);
    }
    h+=`</section>`;
  }
  return h+`</div>`;
}
// Read-only per-job grid; the left column shows the foreman + trade instead of the job.
function jobGrid(rows){
  let head=`<tr><th class="tcol" rowspan="2">Foreman</th>`;
  for(let wk=0;wk<3;wk++) head+=`<th colspan="7" class="wkh w${wk+1}">Week ${wk+1}</th>`;
  head+=`<th class="men" rowspan="2">Men</th></tr><tr>`;
  for(let i=0;i<21;i++) head+=`<th class="dh w${Math.floor(i/7)+1}">${DAY_LBL[i%7]}<span>${dayDM(i)}</span></th>`;
  head+=`</tr>`;
  let body="";
  rows.forEach(r=>{ const men=r.days.reduce((a,b)=>a+b,0);
    body+=`<tr><td class="tcol"><div class="jcell ro"><span class="tc-job">${esc(r.who)}</span><span class="tc-name">${esc(TRADES[r.trade]||"")}</span></div></td>`;
    for(let i=0;i<21;i++) body+=`<td class="day w${Math.floor(i/7)+1}">${r.days[i]||""}</td>`;
    body+=`<td class="men num">${men||""}</td></tr>`; });
  const tot=new Array(21).fill(0); rows.forEach(r=>{ for(let i=0;i<21;i++) tot[i]+=r.days[i]; });
  let totrow=`<tr class="totr"><td class="tcol">TOTAL / day</td>`;
  for(let i=0;i<21;i++) totrow+=`<td class="day num w${Math.floor(i/7)+1}">${tot[i]||""}</td>`;
  totrow+=`<td class="men num">${tot.reduce((a,b)=>a+b,0)||""}</td></tr>`;
  const empty=`<tr><td class="tcol">No tasks on this job yet.</td><td colspan="22"></td></tr>`;
  return `<div class="la-grid"><table class="la-mp"><thead>${head}</thead><tbody>${body||empty}${totrow}</tbody></table></div>`;
}
function jobDatalist(){ const dir=jobDirectory(); return `<datalist id="laJobList">${Object.keys(dir).sort().map(n=>`<option value="${esc(n)}">${esc(dir[n]||"")}</option>`).join("")}</datalist>`; }
// Member-name suggestions for PM fields, from the main site's people list.
function peopleDatalist(){ return `<datalist id="laPeopleList">${PEOPLE.slice()
  .sort((a,b)=>nameNorm(a.first,a.last)<nameNorm(b.first,b.last)?-1:1)
  .map(p=>`<option value="${esc((p.first+" "+p.last).trim())}"></option>`).join("")}</datalist>`; }
// The foreman enters a job's PM(s); those PMs see the lookahead at the top of their list.
function pmSection(w){
  const jobs=[...new Set((w.tasks||[]).map(t=>t.job).filter(Boolean))];
  if(!jobs.length) return "";
  return `<div class="la-card"><div class="la-h">Project Managers</div>
    <div class="la-sub">Who the PM is on each job. Start typing to pick a name.</div>
    ${peopleDatalist()}
    ${jobs.map(num=>`<div class="la-pmrow"><span class="pm-job">${esc(num)}</span><input class="la-in pm-in" list="laPeopleList" data-pmjob="${esc(num)}" value="${esc((pmsForJob(num)||[]).join(", "))}" placeholder="PM name(s)"></div>`).join("")}</div>`;
}
/* What a foreman needs is asked week by week — what you're waiting on in week 1 is rarely what you
   are waiting on in week 3. Sheets written before this held one flat set; those read as week 1. */
function reqsFor(w, wk){
  const a=Array.isArray(w.weekReqs)?w.weekReqs:[];
  if(a[wk]) return a[wk];
  if(wk===0 && w.reqs && Object.keys(w.reqs).length) return w.reqs;
  return {};
}
function setReq(w, wk, key, val){
  const a=[0,1,2].map(n=>({...reqsFor(w,n)}));
  a[wk][key]=val; w.weekReqs=a; w.reqs=a[0];   // reqs stays week 1 so older readers still see it
}
const reqsFilled = (w,wk) => REQS.filter(([k])=>(reqsFor(w,wk)[k]||"").trim()).length;
function reqBoxes(w, editable, wk){
  const r=reqsFor(w,wk||0);
  return `<div class="la-reqs">`+REQS.map(([k,lab])=>`<div class="la-field"><label>${lab}</label>`
    +(editable?`<textarea class="la-ta" data-req="${k}" data-reqwk="${wk||0}" placeholder="—">${esc(r[k]||"")}</textarea>`
              :`<div class="la-ro">${esc(r[k]||"—")}</div>`)
    +`</div>`).join("")+`</div>`;
}

/* How many of a week's three steps the foreman has signed off with Continue: 0 means none yet, so
   only step 1 is showing; 3 means the week is finished. A sheet already marked finished counts as
   done throughout, so nobody is sent back round it. */
function stepsFor(w){
  if(w.dateCompleted) return [3,3,3];
  const a=Array.isArray(w.steps)?w.steps:[];
  return [0,1,2].map(n=>Math.max(0,Math.min(3,a[n]|0)));
}
const weekDone  = (w,wk) => stepsFor(w)[wk]>=3;
const allWeeksDone = w => stepsFor(w).every(n=>n>=3);
function setStep(w, wk, n){
  const a=stepsFor(w); if(a[wk]>=n) return false;
  a[wk]=n; w.steps=a; return true;
}
/* ---------------- the foreman's three weeks, one at a time ---------------- */
let OPEN_WEEK=null;          // which week is dropped down; nothing is open when the page is opened
const STEP_TITLE=[["How many people on each job","Pick a job, then put the number of men you need under each day."],
                  ["What is happening each day","Tap a day to say what is happening."],
                  ["Anything you need","Fill in anything you are waiting on. Leave a box blank if it doesn't apply."]];
function weeksLeftLabel(w){
  const left=stepsFor(w).map((n,i)=>n>=3?null:i+1).filter(Boolean);
  if(!left.length) return "";
  return left.length===1 ? `Week ${left[0]} still has to be finished.`
                         : `Weeks ${left.slice(0,-1).join(", ")} and ${left[left.length-1]} still have to be finished.`;
}
function weekStatus(w,wk){
  const n=stepsFor(w)[wk];
  if(n>=3) return "Done";
  if(n===0 && OPEN_WEEK!==wk) return "Not started";
  return `On step ${n+1} of 3`;
}
function stepCard(w, wk, s){
  const done=stepsFor(w)[wk]>s;            // already signed off: stays open and editable
  const [title,sub]=STEP_TITLE[s];
  const rows=(w.tasks||[]).length;
  let inner="";
  if(s===0) inner=mpGrid(w,true,wk)
    +`<button class="la-btn ${rows?"soft":""} wide" id="laAddRow" style="margin-top:10px">${rows?"+ Add another job":"+ Add your first job"}</button>`;
  else if(s===1) inner=dayCalendar(w,true,wk);
  else inner=reqBoxes(w,true,wk);
  const cont=done ? "" :
    `<button class="la-btn wide" data-lastep="${wk}|${s+1}" style="margin-top:12px">${s===2?`Finish week ${wk+1}`:"Continue"}</button>`;
  return `<div class="la-card${s===0?" gridcard":""} stepcard${done?" stepdone":""}">
    <div class="la-step">Step ${s+1}${done?" · done":""}</div>
    <div class="la-h">${esc(title)}</div>
    <div class="la-sub">${esc(sub)}</div>
    ${inner}${cont}</div>`;
}
function weekAccordion(w){
  const steps=stepsFor(w);
  let h=`<div class="la-sub wk-intro">Fill in one week at a time. All three have to be finished.</div>`;
  for(let wk=0;wk<3;wk++){
    const open=OPEN_WEEK===wk, done=steps[wk]>=3;
    h+=`<section class="wk-acc${open?" open":""}${done?" done":""}">
      <button class="wk-head" data-lawk="${wk}">
        <span class="wk-n">Week ${wk+1}</span>
        <span class="wk-when">${esc(weekRangeLabel(weekStartN(wk)))}</span>
        <span class="wk-state">${esc(weekStatus(w,wk))}</span>
        <span class="wk-caret">${open?"▾":"▸"}</span>
      </button>`;
    if(open){ h+=`<div class="wk-body">`;
      for(let s=0;s<=Math.min(2,steps[wk]);s++) h+=stepCard(w,wk,s);
      h+=`</div>`; }
    h+=`</section>`;
  }
  return h;
}

function renderSheet(w, opts){
  opts=opts||{}; SHEET_DOC_ID=w.id||null; SHEET_FALLBACK=w; const editable=!!opts.editable;
  const own=!!opts.own;
  const rows=(w.tasks||[]).length;
  let h="";
  if(opts.back) h+=`<button class="la-btn soft" id="laBack" style="margin-bottom:12px">${esc(opts.back)}</button>`;

  /* Someone else's sheet needs a header saying whose it is. A foreman's own sheet does not — it
     is his page, his name is already at the top and the weeks are in the title bar. */
  if(!own) h+=`<div class="la-card"><div class="la-sheet-head">
      <div><label>Foreman</label><b>${esc(w.foremanName||"—")}</b></div>
      <div><label>Trade</label><b>${esc(TRADES[w.trade]||"—")}</b></div>
      <div><label>3 weeks</label><b>${esc(weekRangeLabel(weekStartN(0)))} → ${esc(weekRangeLabel(weekStartN(2)))}</b></div>
      <div><label>Date completed</label><b>${esc(w.dateCompleted||"—")}</b></div>
    </div></div>`;

  /* A foreman fills his own sheet in one week at a time, three steps to a week, each step opening
     only once the one before it is signed off. Management reads the whole thing laid out flat. */
  if(own && editable){
    h+=weekAccordion(w);
    // Who the PM is on each job is set once and rarely changes, so it stays folded away down here
    // rather than taking a step of its own.
    const jobNums=[...new Set((w.tasks||[]).map(t=>t.job).filter(Boolean))];
    if(jobNums.length){
      const pmCount=jobNums.filter(n=>pmsForJob(n).length).length;
      h+=collapsible("pm",`Project managers — ${pmCount?`${pmCount} of ${jobNums.length} filled in`:"none yet"}`, pmSection(w));
    }
  }else{
    h+=`<div class="la-card gridcard">
      <div class="la-h">How many people on each job</div>
      <div class="la-sub">Men needed on each job, each day.</div>
      ${mpGrid(w,editable)}
      ${editable?`<button class="la-btn ${rows?"soft":""} wide" id="laAddRow" style="margin-top:10px">${rows?"+ Add another job":"+ Add your first job"}</button>`:""}</div>`;
    h+=`<div class="la-card">
      <div class="la-h">What is happening each day</div>
      <div class="la-sub">${editable?"Tap a day to write what is happening.":"Tap a day to read what is planned."}</div>
      ${dayCalendar(w,editable)}</div>`;
    if(editable) h+=pmSection(w);
    for(let wk=0;wk<3;wk++)
      h+=`<div class="la-card"><div class="la-h">Anything you need — week ${wk+1}</div>
        <div class="la-sub">${esc(weekRangeLabel(weekStartN(wk)))}</div>${reqBoxes(w,editable,wk)}</div>`;
  }

  const blocked = own && editable && !w.dateCompleted && !allWeeksDone(w);
  h+=`<div class="la-card la-finish">
    ${editable?(w.dateCompleted
      ? `<div class="la-done">Finished ${esc(w.dateCompleted)}<button class="mini" id="laUndone">undo</button></div>`
      : blocked
        ? `<div class="la-sub" style="margin-bottom:8px">${esc(weeksLeftLabel(w))}</div>
           <button class="la-btn wide" id="laMarkDone" disabled>I'm finished with all 3 weeks</button>`
        : `<button class="la-btn wide" id="laMarkDone">I'm finished with all 3 weeks</button>`):""}
    <button class="la-btn wide soft" id="laExportMine">Save as a PDF</button></div>`;

  $("laMain").innerHTML=h;
  if($("laBack")) $("laBack").onclick=()=>{ viewForemanId=null; render(); };
}

/* FOREMAN'S OWN TAB: the editable spreadsheet grid (auto-created, carrying last week forward). */
function renderMine(){
  ensureCurrentWeek();
  const w=myWeek(CUR_WEEK) || {id:weekDocId(USER.id,CUR_WEEK),foremanId:USER.id,foremanName:(USER.first+" "+USER.last).trim(),trade:myTrade(),weekStart:CUR_WEEK,tasks:[],reqs:{}};
  if(mergeDupRows(w) && w.id) writeWeek(w);
  renderSheet(w,{editable:true,own:true});
}

/* management opening one foreman's current week — view only */
function renderForemanSheet(foremanId){
  const p=PEOPLE.find(x=>x.id===foremanId);
  const name=p?(p.first+" "+p.last).trim():foremanId;
  const trade=p?(p.laTrade||""):"";
  const w=weekFor(foremanId,CUR_WEEK) || {id:weekDocId(foremanId,CUR_WEEK),foremanId,foremanName:name,trade,weekStart:CUR_WEEK,tasks:[],reqs:{}};
  renderSheet(w,{editable:false,back:"‹ All foremen"});
}

/* ---------------- HISTORY (foreman, read-only) ---------------- */
function renderHistory(){
  const weeks=LA_WEEKS.filter(w=>w.foremanId===USER.id && w.weekStart<CUR_WEEK).sort((a,b)=>b.weekStart<a.weekStart?-1:1);
  if(!weeks.length){ $("laMain").innerHTML=`<div class="la-empty"><h3>No history yet</h3><p>Your past weeks show up here once a new week begins.</p></div>`; return; }
  const sel=histWeek||weeks[0].weekStart;
  const w=weeks.find(x=>x.weekStart===sel)||weeks[0];
  SHEET_DOC_ID=w.id||null; SHEET_FALLBACK=w;
  let h=`<div class="la-card"><div class="la-h">Previous Weeks</div>
    <select class="la-sel" id="laHistPick">${weeks.map(x=>`<option value="${x.weekStart}" ${x.weekStart===sel?"selected":""}>Week of ${esc(weekRangeLabel(x.weekStart))}</option>`).join("")}</select></div>`;
  h+=`<div class="la-card"><div class="la-h">Tasks & Manpower</div>${mpGrid(w,false)}</div>`;
  for(let wk=0;wk<3;wk++)
    h+=`<div class="la-card"><div class="la-h">Anything you need — week ${wk+1}</div>${reqBoxes(w,false,wk)}</div>`;
  $("laMain").innerHTML=h;
  $("laHistPick").onchange=()=>{ histWeek=$("laHistPick").value; renderHistory(); };
}

// A collapsed section ("not mine") the manager can expand. State kept in OPEN across renders.
function collapsible(key, title, innerHTML){
  const open=OPEN.has(key);
  return `<button class="la-collap ${open?"open":""}" data-lacollap="${esc(key)}"><span>${esc(title)}</span><span class="chev">${open?"▾":"▸"}</span></button>${open?innerHTML:""}`;
}
// Jobs this manager is the PM on (what counts as "theirs").
function myManagedSet(){ return new Set(jobsInPlay().filter(managingJob)); }

/* ---------------- FOREMEN LIST (management, view only) ---------------- */
function foremanRow(p){ const w=weekFor(p.id,CUR_WEEK);
  const men=w?(w.tasks||[]).reduce((s,t)=>s+taskDays(t).reduce((a,b)=>a+b,0),0):0;
  const jobs=w?new Set((w.tasks||[]).map(t=>(t.job||"").trim()).filter(Boolean)).size:0;
  const done=w&&w.dateCompleted; const on=myFavForemen().includes(p.id);
  return `<div class="la-card la-forow" data-laopenforeman="${esc(p.id)}">
    <div class="c-head"><span class="c-type"><button class="la-star ${on?"on":""}" data-lafavforeman="${esc(p.id)}" title="Pin to top">${on?"Pinned":"Pin"}</button> ${esc((p.first+" "+p.last).trim())} <span class="la-badge">${esc(TRADES[p.laTrade]||"trade?")}</span></span>
      ${done?`<span class="la-badge ok">done ${esc(w.dateCompleted)}</span>`:`<span class="la-badge">in progress</span>`}</div>
    <div class="la-sub" style="margin-top:6px">${jobs} job${jobs===1?"":"s"} · ${men} man-day${men===1?"":"s"} planned · tap to open ›</div></div>`;
}
function renderForemenList(){
  const fav=myFavForemen();
  const sortF=(a,b)=>{ const fa=fav.includes(a.id),fb=fav.includes(b.id); if(fa!==fb) return fa?-1:1; return nameNorm(a.first,a.last)<nameNorm(b.first,b.last)?-1:1; };
  const foremen=PEOPLE.filter(p=>roleOf(p)==="foreman");
  if(!foremen.length){ $("laMain").innerHTML=`<div class="la-card"><div class="la-h">Foremen — This Week</div></div><div class="la-empty"><h3>No foremen yet</h3><p>Set someone to Foreman in the main app: Admin → Manage People → Look-Ahead.</p></div>`; return; }
  const managed=myManagedSet();
  const onMine=p=>{ const w=weekFor(p.id,CUR_WEEK); return w && (w.tasks||[]).some(t=>managed.has(t.job)); };
  const mine=foremen.filter(onMine).sort(sortF);
  const others=foremen.filter(p=>!onMine(p)).sort(sortF);
  let h=`<div class="la-card"><div class="la-h">Foremen — This Week</div>
    <div class="la-sub">Tap a foreman to see their week. Tap the star to keep one at the top.</div></div>`;
  if(!managed.size){ h+=foremen.slice().sort(sortF).map(foremanRow).join(""); $("laMain").innerHTML=h; return; }
  h+= mine.length ? mine.map(foremanRow).join("") : `<div class="la-card"><div class="la-sub">No foremen are working your jobs this week.</div></div>`;
  if(others.length) h+=collapsible("foremen-others", `Other foremen (${others.length})`, others.map(foremanRow).join(""));
  $("laMain").innerHTML=h;
}

/* ---------------- LABOR ROLL-UP (management) ---------------- */
function laborMatrix(){
  // job|trade → peak daily crew for each of the 3 weeks, across every foreman's current week.
  const m={};
  LA_WEEKS.filter(w=>w.weekStart===CUR_WEEK).forEach(w=>{ const tr=w.trade||"—";
    (w.tasks||[]).forEach(t=>{ const job=t.job||"—", k=job+"|"+tr;
      const e=m[k]=m[k]||{job,trade:tr,day:new Array(21).fill(0)};
      const d=taskDays(t); for(let i=0;i<21;i++) e.day[i]+=d[i]; }); });
  const rows=Object.values(m).map(e=>({job:e.job,trade:e.trade,
      wk:[0,1,2].map(wi=>Math.max(0,...e.day.slice(wi*7,wi*7+7)))}));
  const byJob=(a,b)=>a.job<b.job?-1:a.job>b.job?1:(a.trade<b.trade?-1:1);
  const byTrade=(a,b)=>a.trade<b.trade?-1:a.trade>b.trade?1:(a.job<b.job?-1:a.job>b.job?1:0);
  return rows.sort(laborSort==="trade"?byTrade:byJob);
}
function laborTable(rows){
  const cell=(r,i)=>{ const v=r.wk[i], prev=i>0?r.wk[i-1]:v, jump=v>=prev+3 && v>0, big=v>=8;
    return `<td class="num ${jump?"la-jump":""} ${big?"la-big":""}">${v||""}</td>`; };
  let t=`<div class="la-card" style="overflow-x:auto"><table class="la-table"><thead><tr><th>Job</th><th>Trade</th>
    <th>Wk1<br><span style="font-weight:400">${esc(weekRangeLabel(weekStartN(0)))}</span></th>
    <th>Wk2<br><span style="font-weight:400">${esc(weekRangeLabel(weekStartN(1)))}</span></th>
    <th>Wk3<br><span style="font-weight:400">${esc(weekRangeLabel(weekStartN(2)))}</span></th></tr></thead><tbody>`;
  rows.forEach(r=>{ t+=`<tr><td>${esc(r.job)}</td><td>${esc(TRADES[r.trade]||r.trade)}</td>${cell(r,0)}${cell(r,1)}${cell(r,2)}</tr>`; });
  const tot=[0,0,0]; rows.forEach(r=>r.wk.forEach((v,i)=>tot[i]+=v));
  t+=`<tr><td colspan="2"><b>Peak</b></td><td class="num">${tot[0]}</td><td class="num">${tot[1]}</td><td class="num">${tot[2]}</td></tr>`;
  return t+`</tbody></table></div>`;
}
function renderLabor(){
  const rows=laborMatrix();
  let h=`<div class="la-card"><div class="la-h">Upcoming Labor Needs</div>
    <div class="la-sub">Biggest crew needed each week. Amber means a jump from the week before.</div>
    <div class="la-row" style="margin-bottom:8px">Sort: <button class="mini ${laborSort==="job"?"on":""}" data-lasort="job">By job</button><button class="mini ${laborSort==="trade"?"on":""}" data-lasort="trade">By trade</button></div>
    <button class="la-btn soft" id="laExportLabor">Export labor report (Excel)</button></div>`;
  if(!rows.length){ h+=`<div class="la-empty"><h3>No labor planned yet</h3><p>It fills in as foremen fill out their lookaheads.</p></div>`; $("laMain").innerHTML=h; return; }
  const managed=myManagedSet();
  if(!managed.size){ h+=laborTable(rows); $("laMain").innerHTML=h; return; }
  const mine=rows.filter(r=>managed.has(r.job));
  const others=rows.filter(r=>!managed.has(r.job));
  h+= mine.length ? laborTable(mine) : `<div class="la-card"><div class="la-sub">No labor on your jobs yet.</div></div>`;
  if(others.length) h+=collapsible("labor-others", `All other jobs (${others.length})`, laborTable(others));
  $("laMain").innerHTML=h;
}

/* ---------------- JOBS (management, view only) ---------------- */
// Every job number that shows up on a current-week lookahead (plus any laJobs record).
function jobsInPlay(){ const nums=new Set();
  LA_WEEKS.filter(w=>w.weekStart===CUR_WEEK).forEach(w=>(w.tasks||[]).forEach(t=>{ if(t.job) nums.add(t.job); }));
  LA_JOBS.forEach(j=>nums.add(j.jobNumber));
  return [...nums]; }
function jobCardHTML(num){
  const on=myFavJobs().includes(num);
  const foremen=[...new Set(LA_WEEKS.filter(w=>w.weekStart===CUR_WEEK && (w.tasks||[]).some(t=>t.job===num)).map(w=>w.foremanName))];
  const pms=pmsForJob(num);
  return `<div class="la-card la-forow" data-laopenjob="${esc(num)}">
    <div class="c-head"><span class="c-type"><button class="la-star ${on?"on":""}" data-lafavjob="${esc(num)}" title="Pin to top">${on?"Pinned":"Pin"}</button> ${esc(num)} <span class="la-sub">${esc(jobNameFor(num)||"")}</span></span></div>
    <div class="la-sub" style="margin-top:6px"><b>Foremen:</b> ${esc(foremen.join(", ")||"—")}${pms.length?` · <b>PM:</b> ${esc(pms.join(", "))}`:""} · tap to open ›</div></div>`;
}
function renderJobs(){
  const fav=myFavJobs();
  const all=jobsInPlay();
  if(!all.length){ $("laMain").innerHTML=`<div class="la-card"><div class="la-h">Jobs</div></div><div class="la-empty"><h3>No jobs yet</h3></div>`; return; }
  const managed=all.filter(managingJob).sort((a,b)=>a<b?-1:1);
  const mset=new Set(managed);
  const others=all.filter(n=>!mset.has(n)).sort((a,b)=>{ const fa=fav.includes(a), fb=fav.includes(b); if(fa!==fb) return fa?-1:1; return a<b?-1:1; });
  let h="";
  if(!managed.length){
    h+=`<div class="la-card"><div class="la-h">Jobs</div><div class="la-sub">Tap a job to see its three weeks. Tap the star to keep one at the top.</div></div>`;
    h+=others.map(jobCardHTML).join(""); $("laMain").innerHTML=h; return;
  }
  h+=`<div class="la-card"><div class="la-h">Jobs You're Managing</div><div class="la-sub">You're the PM on these — the rest are collapsed below. Tap to view the lookahead.</div></div>`;
  h+=managed.map(jobCardHTML).join("");
  if(others.length) h+=collapsible("jobs-others", `All other jobs (${others.length})`, others.map(jobCardHTML).join(""));
  $("laMain").innerHTML=h;
}
/* ---------------- ONE JOB'S 3-WEEK LOOKAHEAD (management, view only) ---------------- */
function renderJobSheet(num){
  const byForeman=new Map();
  LA_WEEKS.filter(w=>w.weekStart===CUR_WEEK).forEach(w=>{ const jobTasks=(w.tasks||[]).filter(t=>t.job===num); if(!jobTasks.length) return;
    const key=w.foremanId||w.foremanName||""; const r=byForeman.get(key)||{who:w.foremanName||"",trade:w.trade||"",days:new Array(21).fill(0)};
    jobTasks.forEach(t=>{ const d=taskDays(t); for(let i=0;i<21;i++) r.days[i]+=d[i]; }); byForeman.set(key,r); });
  const rows=[...byForeman.values()];
  const pms=pmsForJob(num);
  let h=`<button class="la-btn soft" id="laBackJob" style="margin-bottom:12px">‹ All jobs</button>`;
  h+=`<div class="la-card"><div class="la-sheet-head">
      <div><label>Job</label><b>${esc(num)}</b></div>
      <div><label>Project</label><b>${esc(jobNameFor(num)||"—")}</b></div>
      <div><label>3 weeks</label><b>${esc(weekRangeLabel(weekStartN(0)))} → ${esc(weekRangeLabel(weekStartN(2)))}</b></div>
      <div><label>PM</label><b>${esc(pms.join(", ")||"—")}</b></div>
    </div></div>`;
  h+=`<div class="la-card"><div class="la-h">3-Week Lookahead — all foremen on this job</div>
    <div class="la-sub">Everyone working ${esc(num)}. Swipe sideways for weeks 2 and 3.</div>
    ${jobGrid(rows)}</div>`;
  $("laMain").innerHTML=h;
  $("laBackJob").onclick=()=>{ viewJobNumber=null; render(); };
}

/* ========================================================================== *
   EVENTS
 * ========================================================================== */
function openModal(title, bodyHTML, after){ $("laModalTitle").textContent=title; $("laModalBody").innerHTML=bodyHTML;
  $("laModal").classList.add("show"); document.body.style.overflow="hidden"; if(after) after(); }
function closeModal(){ $("laModal").classList.remove("show"); document.body.style.overflow=""; }
const DAY_FULL=["Mon","Tue","Wed","Thu","Fri","Sat","Sun"];
const dayLabel=i=>DAY_FULL[i%7]+" "+dayDM(i);
/* The tasks on one calendar day. Every task is its own card and is edited right where it sits —
   tapping one never swaps the screen for a separate edit form — and a blank card is always waiting
   at the bottom, so putting three or four crews on one day is just filling in the next card. */
function dayTaskModal(i){ openModal("Tasks — "+dayLabel(i), `<div id="dtWrap"></div>`, ()=>fillDayTaskModal(i)); }

const DT_MEN_MAX=30;
const dtMenOpts = sel => `<option value="0"${!sel?" selected":""}>—</option>`
  + Array.from({length:DT_MEN_MAX},(_,k)=>k+1).map(n=>`<option value="${n}"${n===sel?" selected":""}>${n}</option>`).join("");
const dtSpanOpts = (maxSpan,sel) => Array.from({length:maxSpan},(_,k)=>k+1)
  .map(n=>`<option value="${n}"${n===sel?" selected":""}>${n===1?"1 day":n+" days"}</option>`).join("");
function dtTallyHTML(sp){
  if(!sp.asked) return "";
  return `<div class="dt-tally${sp.spare<0?" over":""}">${sp.asked} men asked for this day · ${sp.onTasks} on a task`
    +`${sp.spare>0?` · ${sp.spare} still free`:""}${sp.spare<0?` · ${-sp.spare} more than you asked for`:""}</div>`;
}
function dtCard(t, i, jobs, isNew){
  const start=isNew?i:t.start, maxSpan=21-start;
  const jobSel=jobs.length>1
    ? `<label class="dt-f wide"><span>Job</span><select class="la-sel" data-f="job"><option value=""${!t.job?" selected":""}>—</option>`
      +jobs.map(j=>`<option value="${esc(j)}"${j===t.job?" selected":""}>${esc(j)}</option>`).join("")+`</select></label>`
    : "";
  return `<div class="dt-card${isNew?" new":""}" data-dtcard="${esc(isNew?"":t.id)}">
    ${(!isNew&&t.start<i)?`<div class="dt-from">Carries on from ${esc(dayDM(t.start))}</div>`:""}
    <input class="la-in dt-text" data-f="text" placeholder="What are they doing?" value="${esc(t.text||"")}">
    <div class="dt-fields">
      <label class="dt-f tight"><span>Men</span><select class="la-sel" data-f="men">${dtMenOpts(t.men||0)}</select></label>
      ${jobSel}
      <label class="dt-f"><span>Days</span><select class="la-sel" data-f="span">${dtSpanOpts(maxSpan,Math.min(t.span||1,maxSpan))}</select></label>
    </div>
    ${isNew ? `<button class="la-btn wide" data-dtadd="1">Add this task</button>`
            : `<button class="la-btn soft dt-rm" data-dtdel="${esc(t.id)}">Remove</button>`}
  </div>`;
}
function dtCardValues(card, jobs){
  const g=f=>card.querySelector(`[data-f="${f}"]`), jobEl=g("job");
  return { text:g("text").value.trim(),
    men:Math.max(0,Math.min(99,Number(g("men").value)||0)),
    job:jobs.length===1?jobs[0]:(jobEl?jobEl.value:""),
    span:Math.max(1,Number(g("span").value)||1) };
}
function fillDayTaskModal(i){
  const w=sheetDoc(); if(!w){ closeModal(); return; }
  const all=getDayTasks(w), here=tasksForDay(all,i).slice().sort((a,b)=>a.start-b.start);
  const jobs=sheetJobs(w).map(j=>j.job).filter(Boolean);
  const sp=daySplit(w,i,all);
  // The blank card starts with the men the grid still has spare, so the common case is one tap.
  const blank={text:"",men:sp.spare>0?sp.spare:0,job:jobs.length===1?jobs[0]:"",span:1,start:i};
  $("dtWrap").innerHTML=`<div id="dtTally">${dtTallyHTML(sp)}</div>`
    +here.map(t=>dtCard(t,i,jobs,false)).join("")
    +dtCard(blank,i,jobs,true)
    +`<div class="dt-btns"><button class="la-btn wide soft" data-laclose="1">Done</button></div>`;
  wireDayTaskModal(i,jobs);
}
function wireDayTaskModal(i,jobs){
  const wrap=$("dtWrap");
  const refreshTally=()=>{ const d=sheetDoc(), el=$("dtTally"); if(d&&el) el.innerHTML=dtTallyHTML(daySplit(d,i)); };
  // An existing task saves as it is changed. The modal is NOT rebuilt, so nothing moves under the
  // foreman's thumb and no card ever turns into a different screen.
  wrap.querySelectorAll(".dt-card:not(.new)").forEach(card=>{
    const id=card.dataset.dtcard;
    const save=()=>{ const d=sheetDoc(); if(!d) return;
      const arr=getDayTasks(d).slice(), t=arr.find(x=>x.id===id); if(!t) return;
      const v=dtCardValues(card,jobs);
      t.text=v.text; t.men=v.men; t.job=v.job; t.span=Math.min(v.span,21-t.start);
      d.dayTasks=arr; delete d.dayNotes; writeWeek(d); refreshTally(); render(); };
    card.querySelectorAll("[data-f]").forEach(el=>el.onchange=save);
  });
  const nu=wrap.querySelector(".dt-card.new");
  if(nu) nu.querySelector("[data-dtadd]").onclick=()=>{
    const v=dtCardValues(nu,jobs);
    if(!v.text){ nu.querySelector('[data-f="text"]').focus(); return; }
    const d=sheetDoc(); if(!d) return;
    d.dayTasks=getDayTasks(d).concat([{id:rid(),text:v.text,start:i,span:Math.min(v.span,21-i),men:v.men,job:v.job}]);
    delete d.dayNotes; writeWeek(d); fillDayTaskModal(i); render();
    const nxt=$("dtWrap").querySelector('.dt-card.new [data-f="text"]'); if(nxt) nxt.focus();
  };
  wrap.querySelectorAll("[data-dtdel]").forEach(b=>b.onclick=()=>{ const d=sheetDoc(); if(!d) return;
    d.dayTasks=getDayTasks(d).filter(x=>x.id!==b.dataset.dtdel); delete d.dayNotes; writeWeek(d);
    fillDayTaskModal(i); render(); });
}
function dayTaskView(i){ const w=sheetDoc(); if(!w) return; const here=tasksForDay(getDayTasks(w),i);
  if(!here.length) return;
  const jobs=sheetJobs(w).map(j=>j.job).filter(Boolean);
  const sp=daySplit(w,i);
  openModal("Tasks — "+dayLabel(i), `<div class="dt-list">${here.map(t=>{
    const meta=[t.men?`${t.men} ${t.men===1?"man":"men"}`:"", t.job&&jobs.length>1?t.job:"",
                t.span>1?`${t.span} days`:"", t.start!==i?`from ${dayDM(t.start)}`:""].filter(Boolean).join(" · ");
    return `<div class="la-ro" style="margin-bottom:8px">${esc(t.text)}${meta?`<div class="dt-meta">${esc(meta)}</div>`:""}</div>`;
  }).join("")}</div>${sp.asked?`<div class="dt-tally">${sp.asked} men asked for this day · ${sp.onTasks} on a task</div>`:""}`); }
document.addEventListener("click", e=>{
  // If a field had focus and the user tapped a control (not another field), blur it first so its
  // change saves AND render() isn't blocked by the "don't rebuild while typing" guard.
  const ae=document.activeElement;
  if(ae && /INPUT|TEXTAREA|SELECT/.test(ae.tagName) && ae.blur && !e.target.closest("input,textarea,select")) ae.blur();

  const tabBtn=e.target.closest("[data-latab]"); if(tabBtn){ TAB=tabBtn.dataset.latab; viewForemanId=null; viewJobNumber=null; render(); return; }
  if(e.target.closest("[data-laclose]")){ closeModal(); return; }
  if(e.target===$("laModal")){ closeModal(); return; }

  const col=e.target.closest("[data-lacollap]"); if(col){ const k=col.dataset.lacollap; if(OPEN.has(k)) OPEN.delete(k); else OPEN.add(k); render(); return; }

  // Dropping a week down, and the Continue that opens the next step inside it.
  const wkh=e.target.closest("[data-lawk]"); if(wkh){ const n=+wkh.dataset.lawk;
    OPEN_WEEK = (OPEN_WEEK===n) ? null : n; render(); return; }
  const st=e.target.closest("[data-lastep]"); if(st){ const [wk,n]=st.dataset.lastep.split("|").map(Number);
    const d=sheetDoc(); if(!d) return;
    setStep(d,wk,n);
    if(n>=3){ // week signed off — fold it away and drop the next unfinished one down
      const next=[0,1,2].find(k=>k!==wk && stepsFor(d)[k]<3);
      OPEN_WEEK = (next==null) ? null : next;
      toast(allWeeksDone(d)?"All three weeks are done":`Week ${wk+1} is done`);
    }
    writeWeek(d);
    render();
    const body=document.querySelector(".wk-acc.open"); if(body) body.scrollIntoView({block:"start"});
    return; }

  // favorites (pin to top) — handle before the open handlers so the star doesn't also open the row
  const ff=e.target.closest("[data-lafavforeman]"); if(ff){ e.stopPropagation(); toggleFav("laFavForemen", ff.dataset.lafavforeman); return; }
  const fj=e.target.closest("[data-lafavjob]"); if(fj){ e.stopPropagation(); toggleFav("laFavJobs", fj.dataset.lafavjob); return; }
  const sortBtn=e.target.closest("[data-lasort]"); if(sortBtn){ laborSort=sortBtn.dataset.lasort; render(); return; }

  const open=e.target.closest("[data-laopenforeman]"); if(open){ viewForemanId=open.dataset.laopenforeman; render(); return; }
  const openJ=e.target.closest("[data-laopenjob]"); if(openJ){ viewJobNumber=openJ.dataset.laopenjob; render(); return; }

  if(e.target.closest("#laAddRow")){ addJobModal(); return; }
  const pj=e.target.closest("[data-lapickjob]"); if(pj){ addJobToSheet(pj.dataset.lapickjob); return; }
  if(e.target.closest("#laOtherAdd")){ const v=$("laOtherJob"); if(v && v.value.trim()) addJobToSheet(v.value); return; }
  const jd=e.target.closest("[data-lajobdel]"); if(jd){ e.stopPropagation(); const w=sheetDoc(); if(!w) return;
    const job=jd.dataset.lajobdel;
    if(confirm(`Take ${job} off this week's sheet?`)){ w.tasks=(w.tasks||[]).filter(x=>(x.job||"").trim()!==job); writeWeek(w).then(render); } return; }
  const dn=e.target.closest("[data-daynote]"); if(dn){ dayTaskModal(Number(dn.dataset.daynote)); return; }
  const dnv=e.target.closest("[data-daynoteview]"); if(dnv){ dayTaskView(Number(dnv.dataset.daynoteview)); return; }

  if(e.target.closest("#laMarkDone")){ const w=sheetDoc(); if(w){ w.dateCompleted=isoD(new Date()); writeWeek(w).then(render); } return; }
  if(e.target.closest("#laUndone")){ const w=sheetDoc(); if(w){ w.dateCompleted=""; writeWeek(w).then(render); } return; }

  if(e.target.closest("#laExportMine")) exportSheetPdf(SHEET_DOC_ID);
  if(e.target.closest("#laExportLabor")) exportLabor();
});
// Grid cells and notes boxes save on change (blur). render() won't rebuild while one is focused.
document.addEventListener("change", e=>{
  // A box is addressed by job + trade level, so a legacy sheet missing one of the two rows
  // simply grows it the first time a number is put in.
  const mp=e.target.closest("[data-mp]"); if(mp){ const [job,cls,di]=mp.dataset.mp.split("|"); const w=sheetDoc(); if(!w) return;
    let t=(w.tasks||[]).find(x=>(x.job||"").trim()===job && rowCls(x)===cls);
    if(!t){ t={id:rid(),job,cls,text:"",days:new Array(21).fill(0)}; w.tasks=(w.tasks||[]).concat(t); }
    t.cls=cls; const days=taskDays(t); days[+di]=Math.max(0,Math.min(99,Number(mp.value)||0));
    t.days=days; mp.value=days[+di]||""; writeWeek(w); return; }
  const rq=e.target.closest("[data-req]"); if(rq){ const w=sheetDoc(); if(!w) return;
    setReq(w, Math.max(0,Math.min(2,+(rq.dataset.reqwk||0))), rq.dataset.req, rq.value); writeWeek(w); return; }
  // Foreman types the PM name(s) for a job — stored on the shared job record.
  const pm=e.target.closest("[data-pmjob]"); if(pm){ const num=pm.dataset.pmjob; const names=pm.value.split(",").map(s=>s.trim()).filter(Boolean);
    const ex=LA_JOBS.find(j=>j.jobNumber===num);
    setDoc(doc(db,"laJobs",num),{jobNumber:num,jobName:(ex&&ex.jobName)||jobNameFor(num)||"",pms:names,updatedAt:serverTimestamp(),createdAt:(ex&&ex.createdAt)||serverTimestamp()},{merge:true}).catch(er=>fbNote(er,"pm")); return; }
});

/* ========================================================================== *
   SAMPLE COMPANY — auto-seeded once on a fresh database so the full scale is
   visible from day one. Loaded/removed from the main app's Admin.
 * ========================================================================== */
function maybeSeed(){ if(META.seeded||META.removed||seeding||!fbReady||LA_JOBS.length) return;
  seeding=true; seedSampleCompany(db).catch(e=>fbNote(e,"seed")).finally(()=>{ seeding=false; }); }

/* ========================================================================== *
   EXPORTS
 * ========================================================================== */
function xlsxReady(){ return !!window.XLSX; }
function jspdfReady(){ return !!(window.jspdf&&window.jspdf.jsPDF); }

function exportLabor(){
  if(!xlsxReady()){ toast("Report tools still loading — try again"); return; }
  const rows=laborMatrix();
  const aoa=[["Job","Trade",`Week 1 peak (${weekRangeLabel(weekStartN(0))})`,`Week 2 peak (${weekRangeLabel(weekStartN(1))})`,`Week 3 peak (${weekRangeLabel(weekStartN(2))})`]];
  rows.forEach(r=>aoa.push([r.job,TRADES[r.trade]||r.trade,r.wk[0],r.wk[1],r.wk[2]]));
  const tot=[0,0,0]; rows.forEach(r=>r.wk.forEach((v,i)=>tot[i]+=v)); aoa.push(["TOTAL (peak)","",tot[0],tot[1],tot[2]]);
  const ws=XLSX.utils.aoa_to_sheet(aoa), wb=XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb,ws,"Labor Needs");
  XLSX.writeFile(wb,`Labor_Needs_${CUR_WEEK}.xlsx`);
}
function exportSheetPdf(docId){
  if(!jspdfReady()){ toast("Report tools still loading — try again"); return; }
  const w=(docId && LA_WEEKS.find(x=>x.id===docId)); if(!w || !(w.tasks||[]).length){ toast("Nothing to export yet"); return; }
  const { jsPDF }=window.jspdf; const d=new jsPDF({unit:"pt",format:"letter",orientation:"landscape"});
  const M=28, PW=d.internal.pageSize.getWidth(), PH=d.internal.pageSize.getHeight();
  d.setFont("helvetica","bold").setFontSize(14); d.text("3-Week Look-Ahead",M,M+4);
  d.setFont("helvetica","normal").setFontSize(9);
  d.text(`${w.foremanName||""}   ·   ${TRADES[w.trade]||""}   ·   ${weekRangeLabel(weekStartN(0))} → ${weekRangeLabel(weekStartN(2))}${w.dateCompleted?"   ·   completed "+w.dateCompleted:""}`,M,M+20);
  // grid geometry
  const taskW=150, menW=28, dayW=(PW-M*2-taskW-menW)/21;
  let y=M+34; const rowH=16;
  const dayX=i=>M+taskW+i*dayW;
  const line=(yy)=>{ d.setDrawColor(200); d.line(M,yy,PW-M,yy); };
  // header
  d.setFont("helvetica","bold").setFontSize(7.5);
  d.text("TASK / JOB",M+2,y+11);
  for(let wk=0;wk<3;wk++) d.text("WEEK "+(wk+1), dayX(wk*7)+2, y+5);
  for(let i=0;i<21;i++){ d.text(DAY_LBL[i%7], dayX(i)+dayW/2-2, y+11); d.setFontSize(5).text(dayDM(i), dayX(i)+1, y+16); d.setFontSize(7.5); }
  d.text("MEN", PW-M-menW+2, y+11);
  y+=18; line(y);
  // rows
  d.setFont("helvetica","normal").setFontSize(7);
  const tot=new Array(21).fill(0);
  (w.tasks||[]).forEach(t=>{ const days=taskDays(t); const men=days.reduce((a,b)=>a+b,0);
    if(y+rowH>PH-120){ d.addPage(); y=M; }
    const label=`[${t.job||"—"}] ${jobNameFor(t.job)||""}`;
    const lines=d.splitTextToSize(label, taskW-4); const rh=Math.max(rowH, lines.length*8+4);
    d.text(lines, M+2, y+9);
    for(let i=0;i<21;i++){ tot[i]+=days[i]; if(days[i]) d.text(String(days[i]), dayX(i)+dayW/2-2, y+9); }
    if(men) d.text(String(men), PW-M-menW+2, y+9);
    y+=rh; line(y);
  });
  d.setFont("helvetica","bold");
  d.text("TOTAL / day", M+2, y+9);
  for(let i=0;i<21;i++){ if(tot[i]) d.text(String(tot[i]), dayX(i)+dayW/2-2, y+9); }
  d.text(String(tot.reduce((a,b)=>a+b,0)||""), PW-M-menW+2, y+9);
  y+=rowH+8;
  // day-detail tasks (one line per day that has any)
  const dtasks=getDayTasks(w);
  if(dtasks.length){ if(y>PH-60){ d.addPage(); y=M; }
    d.setFont("helvetica","bold").setFontSize(9).text("Day Detail",M,y); y+=12; d.setFontSize(8);
    for(let i=0;i<21;i++){ const here=tasksForDay(dtasks,i); if(!here.length) continue;
      if(y>PH-30){ d.addPage(); y=M; }
      d.setFont("helvetica","bold").text(dayLabel(i)+":",M,y);
      const body=here.map(t=>t.text+(t.span>1?` (${t.span} days)`:"")+(t.start!==i?" (cont.)":"")).join("  ·  ");
      const lines=d.splitTextToSize(body, PW-M*2-70); d.setFont("helvetica","normal");
      d.text(lines, M+66, y); y+=Math.max(11,lines.length*9+3);
    }
    y+=6;
  }
  // requirement boxes
  for(let wk=0;wk<3;wk++){
    const r=reqsFor(w,wk); if(!REQS.some(([k])=>(r[k]||"").trim())) continue;
    if(y>PH-50){ d.addPage(); y=M; }
    d.setFont("helvetica","bold").setFontSize(9).text(`Anything you need — week ${wk+1} (${weekRangeLabel(weekStartN(wk))})`, M, y);
    y+=13; d.setFontSize(8);
    REQS.forEach(([k,lab])=>{ if(!(r[k]||"").trim()) return;
      if(y>PH-40){ d.addPage(); y=M; }
      d.setFont("helvetica","bold").text(lab+":", M+8, y);
      const lines=d.splitTextToSize(r[k], PW-M*2-18); d.setFont("helvetica","normal");
      d.text(lines, M+18, y+11); y+=11+lines.length*10+6;
    });
    y+=4;
  }
  d.save(`Lookahead_${String(w.foremanName||"").replace(/[^A-Za-z0-9]+/g,"-")||"foreman"}_${CUR_WEEK}.pdf`);
}

/* ---------- boot ---------- */
render(); startSync();
// A foreman's phone keeps this page open for days. Catch the new week when it starts.
setInterval(checkWeekRollover, 60000);
document.addEventListener("visibilitychange", ()=>{ if(!document.hidden) checkWeekRollover(); });
window.__laDebug={ get people(){return PEOPLE;}, get jobs(){return LA_JOBS;}, get weeks(){return LA_WEEKS;} };
