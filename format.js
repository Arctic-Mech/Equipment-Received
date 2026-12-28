/* Moved verbatim out of app.js: the Utils section, plus esc, which rateChips calls.

   normJob, makeId and fmtDateKey are re-implemented in Python in email_import.py as
   norm_job, make_id and fmt_date_key, under a header that reads "Helpers that MUST
   match the website exactly". The importer builds each arrival's Firestore document
   ID from makeId([...normJob(job), fmtDateKey(date)...]) — so if these three drift
   from their Python mirrors the IDs stop matching, and the daily email import writes
   duplicate arrivals instead of updating the existing ones. Change any of the three
   here and change email_import.py in the same commit.

   This is enforced now, not just documented: contract_check.py runs both real
   implementations over a shared corpus and fails CI on any disagreement. It was added
   after the two had already drifted — see the notes on fmtDateKey and on make_id. */

const esc=s=>String(s==null?"":s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

/* ---------- Utils ---------- */
function normJob(j){ return String(j==null?"":j).trim().toUpperCase(); }
function isRealJob(j){ const n=normJob(j); return n&&n!=="NA"&&n!=="N/A"&&n!=="-"; }
function makeId(parts){ const key=parts.join("|").toLowerCase(); let h=5381; for(let i=0;i<key.length;i++){h=((h<<5)+h)^key.charCodeAt(i);} return "a"+(h>>>0).toString(36)+key.length.toString(36); }
// The written-out forms below are spelled out rather than handed to new Date(), because
// new Date() also accepts things fmt_date_key() in email_import.py rejects — "2026/07/09",
// "7-9-26", and any bare number ("12345" parsed as the year 12345). Those produced a real
// date key here and "" in the importer, so the same spreadsheet row got two different
// document IDs and imported as a duplicate arrival. Keep these rules in lockstep with
// fmt_date_key(); contract_check.py fails the build if they drift.
const monIdx=n=>MON.findIndex(m=>m.toLowerCase()===String(n).slice(0,3).toLowerCase())+1;
function fmtDateKey(d){ if(!d)return""; if(d instanceof Date&&!isNaN(d))return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")+"-"+String(d.getDate()).padStart(2,"0"); const s=String(d).trim(); let m=s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/); if(m)return m[1]+"-"+m[2].padStart(2,"0")+"-"+m[3].padStart(2,"0"); m=s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/); if(m){let y=m[3];if(y.length===2)y="20"+y;return y+"-"+m[1].padStart(2,"0")+"-"+m[2].padStart(2,"0");} m=s.match(/([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?\s*,?\s*(\d{4})/); if(m&&monIdx(m[1]))return String(Number(m[3])).padStart(4,"0")+"-"+String(monIdx(m[1])).padStart(2,"0")+"-"+String(Number(m[2])).padStart(2,"0"); m=s.match(/(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?\s*,?\s*(\d{4})/); if(m&&monIdx(m[2]))return String(Number(m[3])).padStart(4,"0")+"-"+String(monIdx(m[2])).padStart(2,"0")+"-"+String(Number(m[1])).padStart(2,"0"); return""; }
const MON=["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
/* These four are handed values straight out of Firestore, and Firestore holds whatever the
   importer or a hand-edit put there -- a renamed spreadsheet column has already produced an Excel
   serial NUMBER in a date cell. `iso.split` on a number throws and takes the whole render with it,
   so every one of them coerces first and degrades to showing the raw cell rather than crashing.
   isoParts also rejects dates Date() would silently roll forward (2026-02-31 -> Mar 3), which is
   how "undefined 45" used to reach the screen.
   Not part of the contract_check contract -- only normJob, fmtDateKey and makeId are pinned to
   email_import.py -- so these are free to be stricter than their Python counterparts. */
const ISO_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;
function isoParts(v){
  const m = ISO_RE.exec(String(v == null ? "" : v).trim());
  if(!m) return null;
  const y = +m[1], mo = +m[2], da = +m[3];
  if(mo < 1 || mo > 12 || da < 1 || da > 31) return null;
  const d = new Date(y, mo - 1, da);
  if(d.getFullYear() !== y || d.getMonth() !== mo - 1 || d.getDate() !== da) return null;
  return { y, mo, da, d };
}
const rawStr = v => String(v == null ? "" : v).trim();
function rowDate(iso){
  const raw = rawStr(iso);
  if(!raw) return { top:"—", bot:"" };
  const p = isoParts(raw);
  if(!p) return { top: raw, bot:"" };
  const today = new Date(); today.setHours(0,0,0,0);
  const diff = Math.round((today - p.d) / 86400000);
  const top = MON[p.mo - 1] + " " + p.da;
  if(diff === 0) return { top, bot:"Today", rel:true };
  if(diff === 1) return { top, bot:"Yesterday", rel:true };
  if(diff >= 2 && diff <= 6) return { top, bot: diff + " days ago", rel:true };
  return { top, bot: String(p.y) };
}
function longDate(iso){ const p = isoParts(iso); return p ? MON[p.mo - 1] + " " + p.da + ", " + p.y : rawStr(iso); }
function monthKey(iso){ const p = isoParts(iso); return p ? p.y + "-" + String(p.mo).padStart(2,"0") : ""; }
function monthLabel(k){
  const m = /^(\d{4})-(\d{1,2})$/.exec(rawStr(k));
  return (m && +m[2] >= 1 && +m[2] <= 12) ? MON[+m[2] - 1] + " " + m[1] : rawStr(k);
}
function todayIso(){ return fmtDateKey(new Date()); }

// Daily/Weekly/Monthly are assigned by POSITION, so only label a split rate when every part is
// actually a number. The Rate column is free text, and "$310/wk" would otherwise render as
// Daily $310 / Weekly "wk". Anything that isn't a clean 2-3 number split falls through to the
// rate printed as-is, which is always correct if less pretty.
const rateNum=p=>/^\$?\s*\d[\d,]*(\.\d+)?$/.test(p);
function rateChips(rate){ if(!rate)return""; const parts=String(rate).split("/").map(s=>s.replace(/,+$/,"").trim()).filter(Boolean); const labels=["Daily","Weekly","Monthly"]; if(parts.length>=2&&parts.length<=3&&parts.every(rateNum)) return `<div class="rate-line">${parts.map((p,i)=>`<span class="rate-chip"><span class="rl">${labels[i]}</span><b>${esc(p)}</b></span>`).join("")}</div>`; return `<span class="v">${esc(rate)}</span>`; }
/* "Last seen" for the admin people list. Coarse on purpose: the question an admin is asking is
   "is this person actually using it", not "what minute did they open it". Anything inside the
   last five minutes reads as right now, because that is usually the admin's own row. */
function lastSeenText(ms,now){
  if(!ms) return "Never opened it";
  const n=now||Date.now(), diff=n-ms;
  if(diff<0) return "Just now";                       // clock skew between a phone and the server
  const mins=Math.floor(diff/60000);
  if(mins<5) return "Just now";
  if(mins<60) return mins+" min ago";
  const hrs=Math.floor(mins/60);
  if(hrs<24) return hrs===1?"1 hour ago":hrs+" hours ago";
  const days=Math.floor(hrs/24);
  if(days===1) return "Yesterday";
  if(days<7) return days+" days ago";
  if(days<14) return "Last week";
  if(days<60) return Math.floor(days/7)+" weeks ago";
  const d=new Date(ms);
  return MON[d.getMonth()]+" "+d.getDate()+", "+d.getFullYear();
}
function money(v){ if(v===""||v==null)return"—"; const s=String(v).trim(); if(s==="-"||s==="")return"—"; return s.startsWith("$")?s:"$"+s; }

/* ---------- Who to notify about new arrivals, and what to say ----------
   MUST match push_plan() in email_import.py exactly: the website (a hand-logged arrival, or an
   Excel upload) and the email importer both decide this, and contract_check.py runs both over
   the same cases and fails on any difference.

   rows        the arrivals that are NEW in this save/import: {jobNumber, jobName, description, dateReceived}
   people      [{id, savedJobs, pushScope}] — savedJobs is each person's My Jobs list (the same
               list the NEW marks come from); pushScope is "all" for people who asked to hear
               about everything, anything else means just their jobs
   today       "YYYY-MM-DD"
   exclude     a person id never to notify — whoever logged it already knows
   includeAll  true only for the morning email import: that is when "everything" people get
               their one summary. A single hand-logged item doesn't buzz the whole company.

   One notification per person per save, never one per item. People who would get the same
   words share one message: [{to, title, body, url, tag}], in order of the first person (by id).

   The words are short and plain, the way a person would text it:
     one job, one item     "25-0150 Riverside Medical" / "New arrival: Fire dampers"
     one job, several      "25-0150 Riverside Medical" / "4 new arrivals: Ductwork, Grilles, +2 more"
     several of my jobs    "5 new arrivals on your jobs" / "25-0150 (3), 26-0147 (2)"
     everything            "12 new arrivals" / "3 on your jobs, 9 others"

   Guard rails, each a mistake that would otherwise reach everybody's lock screen:
     - only rows received in the last PUSH_RECENT_WEEKDAYS work days (Mon-Fri). An old row
       whose description was corrected on the sheet gets a new id and looks new; it is not news.
       Counted in work days, not calendar days: things received the day before Christmas
       reach the sheet the Monday after, and that IS news.
     - more than PUSH_MAX_ROWS new rows at once means something other than deliveries
       changed (a reformatted sheet, a wiped collection) — say nothing rather than flood. */
const PUSH_RECENT_WEEKDAYS = 5;
const PUSH_MAX_ROWS = 150;
const PUSH_DESC_MAX = 40;
const PUSH_JOBS_SHOWN = 3;
function pushPlan(rows, people, today, exclude, includeAll){
  const t=Date.parse(String(today||"")+"T00:00:00Z");
  if(!Number.isFinite(t)) return [];
  let c=t, left=PUSH_RECENT_WEEKDAYS;
  while(left>0){ c-=86400000; const wd=new Date(c).getUTCDay(); if(wd!==0 && wd!==6) left--; }
  const cutoff=new Date(c).toISOString().slice(0,10);
  const recent=(rows||[]).filter(r=>{ const d=String((r&&r.dateReceived)||""); return /^\d{4}-\d{2}-\d{2}$/.test(d) && d>=cutoff; });
  if(recent.length>PUSH_MAX_ROWS) return [];
  const groups=new Map();
  for(const r of recent){
    const job=normJob(r.jobNumber); if(!job) continue;
    if(!groups.has(job)) groups.set(job,[]);
    groups.get(job).push(r);
  }
  const jobs=[...groups.keys()].sort();
  const total=jobs.reduce((n,j)=>n+groups.get(j).length,0);
  if(!total) return [];
  const plural=(n,word)=>`${n} ${word}${n===1?"":"s"}`;
  const cut=s=>{ const ch=Array.from(s); return ch.length>PUSH_DESC_MAX ? ch.slice(0,PUSH_DESC_MAX-1).join("").trimEnd()+"…" : s; };
  const oneJob=job=>{
    const list=groups.get(job);
    const name=(list.map(r=>String(r.jobName||"").trim()).find(Boolean))||"";
    const descs=[]; for(const r of list){ const d=String(r.description||"").trim(); if(d && !descs.includes(d)) descs.push(d); }
    const shown=descs.slice(0,2).map(cut), n=list.length, more=n-shown.length;
    const body = n===1
      ? (shown[0] ? `New arrival: ${shown[0]}` : "New arrival on this job")
      : `${n} new arrivals` + (shown.length ? `: ${shown.join(", ")}${more>0?`, +${more} more`:""}` : "");
    return { title:(job+" "+name).trim(), body, url:"?job="+encodeURIComponent(job), tag:"job-"+job };
  };
  const msgs=new Map();
  const ppl=(people||[]).filter(p=>p && p.id && p.id!==exclude).slice().sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
  for(const p of ppl){
    const saved=new Set(Array.isArray(p.savedJobs)?p.savedJobs.map(j=>normJob(j)):[]);
    const mineJobs=jobs.filter(j=>saved.has(j));
    const mine=mineJobs.reduce((n,j)=>n+groups.get(j).length,0), others=total-mine;
    let m=null;
    if(includeAll && p.pushScope==="all" && others>0){
      m={ title:plural(total,"new arrival"), body: mine ? `${mine} on your jobs, ${plural(others,"other")}` : "None on your jobs",
          url:"?view=feed", tag:"arrivals" };
    }else if(mineJobs.length===1){
      m=oneJob(mineJobs[0]);
    }else if(mineJobs.length>1){
      const more=mineJobs.length-PUSH_JOBS_SHOWN;
      m={ title:`${mine} new arrivals on your jobs`,
          body: mineJobs.slice(0,PUSH_JOBS_SHOWN).map(j=>`${j} (${groups.get(j).length})`).join(", ")+(more>0?`, +${more} more`:""),
          url:"?view=jobs", tag:"my-jobs" };
    }
    if(!m) continue;
    const key=[m.title,m.body,m.url,m.tag].join("\u0000");
    if(!msgs.has(key)) msgs.set(key,{to:[],...m});
    msgs.get(key).to.push(p.id);
  }
  return [...msgs.values()];
}

export {
  pushPlan, PUSH_RECENT_WEEKDAYS, PUSH_MAX_ROWS,
  esc,
  normJob, isRealJob, makeId, fmtDateKey, MON, rowDate, longDate,
  todayIso, monthKey, monthLabel, rateChips, money, lastSeenText,
};
