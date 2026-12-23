/* Superintendent console — the hidden manpower board at /super.html.

   Covers the two things that matter most: only Jaren can see the page at all,
   and the apprentice ratio maths are right (first 4 apprentices need 1 journeyman
   each, every apprentice after that needs 3 more). Then the crew/job/day-flag
   flows that the superintendent actually uses. */
import { chromium } from "playwright";
import { startServer, routeCdn, CHROMIUM } from "./serve.mjs";

const { server, port: PORT } = await startServer();
const fails=[]; const chk=(c,m)=>{ if(!c) fails.push(m); };
const b=await chromium.launch({executablePath:CHROMIUM,args:["--no-sandbox"]});

function isoD(d){ return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`; }
const TODAY=isoD(new Date());
const plus=n=>{ const d=new Date(); d.setDate(d.getDate()+n); return isoD(d); };

function seed(){
  return {
    people:{
      "p-jaren-eells":{first:"Jaren",last:"Eells",email:"jareneells@arctic.biz"},
      "p-rolly":{first:"Rolly",last:"Banks",email:"rolly@arctic.biz"},
      "p-tanner":{first:"Tanner",last:"Owen",email:"tanner@arctic.biz"},
    },
    arrivals:{ a1:{jobNumber:"26-0147",jobName:"Adventist Health",dateReceived:"2026-01-02"} },
    suJobs:{
      "25-0150":{jobNumber:"25-0150",jobName:"Riverside Medical",foreman:"Rolly Banks",pm:"Tanner Owen",
        address:"1200 Riverside Dr",startTime:"06:00",notes:"Gate code 4412",status:"active"},
      "26-0147":{jobNumber:"26-0147",jobName:"Adventist Health",foreman:"",pm:"",address:"",startTime:"",notes:"",status:"upcoming"},
    },
    // 25-0150: 2 journeymen + 3 apprentices -> OVER (2 JW allows only 2 apprentices)
    suCrew:{
      c1:{name:"Alan Reed",   cls:"jw",  job:"25-0150", address:"44 Pine St", active:true},
      c2:{name:"Brett Cole",  cls:"jw",  job:"25-0150", address:"", active:true},
      c3:{name:"Cody Nash",   cls:"app", job:"25-0150", address:"", active:true},
      c4:{name:"Dale Frye",   cls:"app", job:"25-0150", address:"", active:true},
      c5:{name:"Evan Potts",  cls:"app", job:"25-0150", address:"", active:true},
      c6:{name:"Finn Doyle",  cls:"jw",  job:"",        address:"", active:true},
    },
    suMarks:{
      m1:{job:"25-0150",date:TODAY,kind:"critical",n:0,note:"Shutdown"},
      m2:{job:"25-0150",date:plus(3),kind:"extra",n:3,note:"Crane pick"},
    },
  };
}
async function boot(user, extraSeed){
  const p=await b.newPage({viewport:{width:1280,height:1000}});
  const errs=[];
  p.on("pageerror",e=>errs.push("pageerror: "+e.message));
  p.on("console",m=>{const t=m.text(); if(m.type()==="error" && !/net::ERR_|Failed to load resource/.test(t)) errs.push("console: "+t);});
  await routeCdn(p);
  await p.addInitScript(([s,u])=>{ window.__SEED=s;
    if(u) localStorage.setItem("er_user",JSON.stringify(u)); else localStorage.removeItem("er_user"); },
    [{...seed(),...(extraSeed||{})},user]);
  await p.goto(`http://localhost:${PORT}/super.html`,{waitUntil:"networkidle"});
  await p.waitForTimeout(600);
  return {p,errs};
}

/* The Jobs tab opens as a list of foremen, each folded shut. A test that only wants to get at a
   job switches to the flat list, where every job is a row. */
async function jobsTab(p){
  await p.locator('[data-svtab="jobs"]').click(); await p.waitForTimeout(400);
  await p.locator('[data-svgroup="all"]').click(); await p.waitForTimeout(350);
}

// --- no emoji anywhere on the page: the foremen asked for a plain sheet, not decorations. ---
async function noEmoji(p){
  return await p.evaluate(()=>{
    const re=/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{FF00}-\u{FFEF}]/u;
    const out=[]; const walk=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
    for(let n=walk.nextNode();n;n=walk.nextNode()){ const m=n.nodeValue.match(re); if(m) out.push(m[0]+" in "+n.nodeValue.trim().slice(0,40)); }
    return out;
  });
}
const JAREN ={first:"Jaren",last:"Eells",email:"jareneells@arctic.biz",id:"p-jaren-eells"};
const ROLLY ={first:"Rolly",last:"Banks",email:"rolly@arctic.biz",id:"p-rolly"};

// --- 1. The page is invisible to everyone but Jaren. ---
{
  for(const [who,user] of [["a signed-out visitor",null],["another member",ROLLY]]){
    const {p,errs}=await boot(user);
    chk(await p.locator("#svApp").count()===0 || await p.locator("#svApp").isHidden(),`the console rendered for ${who}`);
    chk(await p.locator("#svGate").count()===1,`no 404 shown to ${who}`);
    const body=await p.locator("body").innerText();
    chk(/404/.test(body),`${who} should just see a 404`);
    // not a word about what this page is
    chk(!/superintendent|manpower|apprentice|ratio|crew/i.test(body),`the 404 leaked what the page is to ${who}: ${JSON.stringify(body)}`);
    chk(errs.length===0,"page errors: "+errs.join(" | "));
    await p.close();
  }
  // the markup is never shipped in the page itself — only app.js builds the tab, for Jaren
  const fs=await import("node:fs"); const path=await import("node:path");
  const root=path.resolve(new URL(".",import.meta.url).pathname,"..");
  for(const f of ["index.html","lookahead.html","lookahead.js"]){
    const src=fs.readFileSync(path.join(root,f),"utf8");
    chk(!/super\.html/.test(src),`${f} mentions super.html — it must only be reachable via the gated tab`);
  }
}

// --- 1b. The main app shows a Manpower tab to Jaren and to nobody else. ---
{
  const fs=await import("node:fs"); const path=await import("node:path");
  const root=path.resolve(new URL(".",import.meta.url).pathname,"..");
  const mainSeed=JSON.parse(fs.readFileSync(path.join(root,"tests","seed.json"),"utf8"));
  async function openApp(user){
    const p=await b.newPage({viewport:{width:1100,height:900}});
    const errs=[];
    p.on("pageerror",e=>errs.push("pageerror: "+e.message));
    await routeCdn(p);
    await p.addInitScript(([s,u])=>{ window.__SEED=s; localStorage.setItem("tut_done","1");
      if(u) localStorage.setItem("er_user",JSON.stringify(u)); else localStorage.removeItem("er_user"); },[mainSeed,user]);
    await p.goto(`http://localhost:${PORT}/`,{waitUntil:"networkidle"});
    await p.waitForTimeout(700);
    return {p,errs};
  }
  // The crew tabs can be switched off as a whole (SHOW_CREW_TABS in app.js). Off: nobody gets the
  // Manpower or Look-Ahead tab, Jaren included, and the pages still open by their own address.
  const crewTabsOn=/const SHOW_CREW_TABS\s*=\s*true/.test(fs.readFileSync(path.join(root,"app.js"),"utf8"));
  if(!crewTabsOn){
    const {p,errs}=await openApp(JAREN);
    chk(await p.locator("#superTab").count()===0,"crew tabs are switched off, but Jaren still has a Manpower tab");
    chk(!(await p.locator("#laTab").isVisible()),"crew tabs are switched off, but the Look-Ahead tab shows");
    chk(errs.length===0,"page errors: "+errs.join(" | "));
    await p.close();
  }
  // Jaren: the tab is there, sits after Safety, and points at the console
  if(crewTabsOn){
    const {p,errs}=await openApp(JAREN);
    chk(await p.locator("#superTab").count()===1,"Jaren has no Manpower tab in the main app");
    chk(await p.locator("#superTab").getAttribute("href")==="super.html","the Manpower tab doesn't point at the console");
    const tabs=(await p.locator(".tabs .tab").allInnerTexts()).map(s=>s.trim());
    const iSafety=tabs.findIndex(t=>/safety/i.test(t)), iSuper=tabs.findIndex(t=>/manpower/i.test(t));
    chk(iSafety>=0 && iSuper>iSafety,`Manpower should sit to the right of Safety, got ${JSON.stringify(tabs)}`);
    chk(errs.length===0,"page errors: "+errs.join(" | "));
    await p.close();
  }
  // everyone else: no tab, and no mention of the console anywhere in the page
  for(const [who,user] of [["a signed-out visitor",null],["another member",ROLLY]]){
    const {p,errs}=await openApp(user);
    chk(await p.locator("#superTab").count()===0,`${who} can see the Manpower tab`);
    chk(!/manpower/i.test(await p.locator(".tabs").innerText()),`the nav names Manpower to ${who}`);
    chk(await p.locator('a[href="super.html"]').count()===0,`${who} has a link to the console in the page`);
    chk(errs.length===0,"page errors: "+errs.join(" | "));
    await p.close();
  }
}

// --- 2. The apprentice ratio rule. ---
{
  const {p,errs}=await boot(JAREN);
  const r=await p.evaluate(()=>{
    const d=window.__svDebug, out={max:{},need:{}};
    for(const jw of [0,1,2,3,4,5,6,7,8,9,10,13]) out.max[jw]=d.maxApprentices(jw);
    for(const ap of [0,1,4,5,6,7])              out.need[ap]=d.jwNeededFor(ap);
    return out;
  });
  // first 4 apprentices: 1:1
  chk(r.max[0]===0 && r.max[1]===1 && r.max[2]===2 && r.max[3]===3 && r.max[4]===4,
      "first 4 apprentices should be 1 per journeyman, got "+JSON.stringify(r.max));
  // past 4: one more apprentice per 3 more journeymen
  chk(r.max[5]===4 && r.max[6]===4 && r.max[7]===5 && r.max[9]===5 && r.max[10]===6 && r.max[13]===7,
      "apprentices 5+ should need 3 journeymen each, got "+JSON.stringify(r.max));
  chk(r.need[4]===4 && r.need[5]===7 && r.need[6]===10 && r.need[7]===13,
      "journeymen required per apprentice count is wrong: "+JSON.stringify(r.need));
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 3. The board shows the ratio violation and today's critical day. ---
{
  const {p,errs}=await boot(JAREN);
  chk(await p.locator("#svApp").isVisible(),"the console did not open for Jaren");
  const body=await p.locator("#svMain").innerText();
  // 25-0150 has 2 JW and 3 apprentices -> over by 1, needs 1 more journeyman
  chk(/Over ratio/i.test(body),"board is missing the over-ratio warning");
  chk(/25-0150/.test(body),"board is missing the job");
  chk(/over/i.test(body),`board did not flag the over-ratio job: ${JSON.stringify(body.slice(0,400))}`);
  chk(/critical day/i.test(body),"today's critical day is not on the board");
  chk(/Shutdown/.test(body),"the critical day's note is missing");
  // crew split 2 JW / 3 APP
  chk(/\b2\b/.test(body) && /\b3\b/.test(body),"the crew split is missing");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

/* --- 3b. Today's jobs sit in foreman folders, shut, each linking to his look-ahead. --- */
{
  const {p,errs}=await boot(JAREN);
  chk(await p.locator(".sv-t tr[data-svjob]").count()===0,
    "the board's jobs should start folded into the foreman who runs them");
  const heads=await p.locator(".sv-fold h2").allInnerTexts();
  chk(heads.includes("Rolly Banks"),`a foreman should head his own folder: ${JSON.stringify(heads)}`);
  chk(heads.some(t=>/Nobody runs these yet/i.test(t)),"jobs nobody runs need a folder of their own");
  // Shut, the folder still says how many jobs he has and how many men are with him.
  const rolly=p.locator(".sv-foldrow").filter({hasText:"Rolly Banks"}).first();
  const meta=await rolly.innerText();
  chk(/1 job/.test(meta)&&/5 with him/.test(meta),`a shut folder should carry his numbers: ${JSON.stringify(meta)}`);
  // His name is a way into his three-week look-ahead.
  const link=rolly.locator("a.fmlink");
  chk(await link.count()===1,"a foreman's folder has no link to his look-ahead");
  chk(/lookahead\.html\?foreman=p-rolly/.test(await link.first().getAttribute("href")||""),
    `the look-ahead link points somewhere else: ${await link.first().getAttribute("href")}`);
  // Opening the folder shows his jobs, and only his.
  await rolly.locator(".sv-fold").click(); await p.waitForTimeout(350);
  chk(await p.locator('.sv-t tr[data-svjob="25-0150"]').count()===1,"opening the folder did not show his job");
  chk(await p.locator(".sv-t tr[data-svjob]").count()===1,"opening one foreman should not open the rest");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 4. Sending a journeyman off the bench to the foreman fixes the ratio and saves. ---
{
  const {p,errs}=await boot(JAREN);
  await jobsTab(p);
  await p.locator('[data-svjob="25-0150"]').first().click(); await p.waitForTimeout(350);
  /* The crew belongs to the foreman who runs the job, not to the job. */
  chk(/Rolly Banks's crew/i.test(await p.locator("#svMain").innerText()),"the job does not show its foreman's crew");
  /* Sending someone is typing a name: nothing is listed until a letter is typed, and then only
     the people who match. */
  chk(await p.locator("#svAssignIn").count()===1,"no way to type a name to send someone to the foreman");
  chk(await p.locator("#svAssignInPick .pick").count()===0,"nobody should be suggested before a letter is typed");
  await p.locator("#svAssignIn").fill("zzzz"); await p.waitForTimeout(300);
  chk(await p.locator('#svAssignInPick [data-svassign]').count()===0,"a name nobody matches must suggest nobody");
  chk(await p.locator("#svAssignNew").count()===1,"a name nobody matches should offer to add them to the roster");
  await p.locator("#svAssignIn").fill("doy"); await p.waitForTimeout(300);
  const sugg=await p.locator("#svAssignInPick [data-svassign]");
  chk(await sugg.count()===1,"typing part of a name should suggest just the people who match");
  const sTxt=await sugg.first().innerText();
  chk(/Finn Doyle/.test(sTxt),"the suggestion should name the person");
  chk(/bench/i.test(sTxt),"the suggestion should say where they already are");
  chk(await p.locator("#svAssignNew").count()===0,"no add-new offer when somebody matches");
  await sugg.first().click(); await p.waitForTimeout(350);
  // A man off the bench belongs to nobody, so he moves with no question asked.
  chk(await p.locator("#svOk").count()===0,"sending a man off the bench should not need confirming");
  const wrote=await p.evaluate(()=> (window.__WRITES||[]).some(w=>w.op==="set"&&w.coll==="suCrew"&&w.id==="c6"&&w.data.fm==="Rolly Banks"));
  chk(wrote,"sending a man off the bench to the foreman did not save");
  // 3 JW + 3 APP is in ratio
  // the ratio is fine again, so it says nothing at all about it
  const body=await p.locator("#svMain").innerText();
  chk(!/over ratio/i.test(body),`the ratio should go quiet once the foreman is legal: ${JSON.stringify(body.slice(0,300))}`);
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

/* --- 4b. The Jobs tab opens grouped by who runs each job, with a flat list a tap away. --- */
{
  const {p,errs}=await boot(JAREN);
  await p.locator('[data-svtab="jobs"]').click(); await p.waitForTimeout(400);
  chk(await p.locator('[data-svgroup="foreman"]').getAttribute("class")==="on","Jobs should open grouped by foreman");
  const heads=await p.locator(".sv-fold h2").allInnerTexts();
  chk(heads.includes("Rolly Banks"),`a foreman should head his own block: ${JSON.stringify(heads)}`);
  chk(heads.some(t=>/Nobody runs these yet/i.test(t)),"jobs with no foreman need a block of their own");
  /* Every foreman starts shut: the list of foremen is the page, and you open the one you came for. */
  chk(await p.locator("[data-svjob]").count()===0,
    "the foremen should start folded shut, not with every job already showing");
  chk((await p.locator(".sv-fold").first().innerText()).includes("job"),
    "a shut foreman should still say how many jobs he has");
  // His name is a way into his three-week look-ahead here too.
  const rollyRow=p.locator(".sv-foldrow").filter({hasText:"Rolly Banks"}).first();
  chk(/lookahead\.html\?foreman=p-rolly/.test(await rollyRow.locator("a.fmlink").first().getAttribute("href")||""),
    "the Jobs tab's foreman folder has no link to his look-ahead");
  const rolly=p.locator(".sv-panel").filter({hasText:"Rolly Banks"}).first();
  await rolly.locator(".sv-fold").click(); await p.waitForTimeout(350);
  // Inside a foreman's block the "Runs it" column is dead weight — his name is the heading.
  chk(await rolly.locator('[data-svjob="25-0150"]').count()===1,"Rolly's job is not under his heading");
  chk(!/Runs it/.test(await rolly.innerText()),"a foreman's own block should not repeat his name in a column");
  // The other foremen stay shut: opening one does not open the lot.
  chk(await p.locator("[data-svjob]").count()===1,"opening one foreman should not open the rest");
  // The jobs are still the way into a job.
  await p.locator('[data-svjob="25-0150"]').first().click(); await p.waitForTimeout(350);
  chk(/crew/i.test(await p.locator("#svMain").innerText()),"a grouped row did not open the job");
  await p.locator("#svBack").click(); await p.waitForTimeout(350);
  chk(await p.locator('[data-svjob="25-0150"]').count()===1,"coming back should leave the foreman open");
  // The flat list puts the column back and drops the per-foreman headings.
  await p.locator('[data-svgroup="all"]').click(); await p.waitForTimeout(350);
  chk(/Runs it/.test(await p.locator("#svMain").innerText()),"the flat list should name who runs each job");
  chk(await p.locator(".sv-fold").count()===0,"the flat list should not keep the per-foreman headings");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

/* --- 4c. A job carries its look-ahead: the weeks gone, this week and the weeks ahead. --- */
{
  const mon=(d=>{const x=new Date(d);x.setDate(x.getDate()-((x.getDay()+6)%7));x.setHours(0,0,0,0);return isoD(x);})(new Date());
  const back=n=>isoD(new Date(new Date(mon+"T00:00:00").getTime()-n*7*86400000));
  const d=(...pairs)=>{ const a=new Array(21).fill(0); pairs.forEach(([i,v])=>a[i]=v); return a; };
  const {p,errs}=await boot(JAREN,{laWeeks:{
    // A sheet from four weeks ago — history, and the only word on the weeks before this one.
    ["p-rolly__"+back(4)]:{foremanId:"p-rolly",foremanName:"Rolly Banks",weekStart:back(4),
      tasks:[{id:"h1",job:"25-0150",cls:"jw",days:d([0,2],[8,9])}]},
    // Rolly's live sheet: 7 this week (5 JW + 2 APP), 4 next week, nothing in week 3.
    ["p-rolly__"+mon]:{foremanId:"p-rolly",foremanName:"Rolly Banks",weekStart:mon,
      tasks:[{id:"t1",job:"25-0150",cls:"jw",days:d([2,5],[9,4])},
             {id:"t2",job:"25-0150",cls:"app",days:d([2,2])}]}}});
  await jobsTab(p);
  await p.locator('[data-svjob="25-0150"]').first().click(); await p.waitForTimeout(450);
  const body=await p.locator("#svMain").innerText();
  chk(/Look-ahead/i.test(body),"the job does not show its look-ahead");
  chk(/This week/i.test(body) && /Next week/i.test(body),"the current and coming weeks are not marked");
  // The number and the split together, so a stray 7 in a date can never stand in for the real one.
  chk(/\b7 \(5 JW \+ 2 APP\)/.test(body),
    `this week's biggest day and its trade split are missing: ${JSON.stringify(body.slice(0,700))}`);
  // 5 are on the job in the seed, so a 7-man day is two short.
  chk(/2 short/i.test(body),"being two men short this week was not flagged");
  // History is folded away: the past is not what has to be staffed.
  chk(!/\b9 \(9 JW\)/.test(body),"a week already gone should not be showing by default");
  chk(await p.locator('[data-svfold^="ask-"]').count()===1,"no way to look back at the weeks gone by");
  await p.locator('[data-svfold^="ask-"]').click(); await p.waitForTimeout(300);
  chk(/\b9 \(9 JW\)/.test(await p.locator("#svMain").innerText()),"the weeks gone by did not open");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 5. Job details: foreman, PM, address, start time and notes all save. ---
{
  const {p,errs}=await boot(JAREN);
  await p.locator('[data-svjob="26-0147"]').first().click(); await p.waitForTimeout(350);
  // Job details is set once and rarely touched, so it opens folded away.
  chk(await p.locator('[data-svfield="foreman"]').count()===0,"the job details form should start folded away");
  await p.locator('[data-svfold="jd-26-0147"]').click(); await p.waitForTimeout(300);
  chk(await p.locator('[data-svfield="foreman"]').count()===1,"the job details form did not open");
  // The site's members must be tappable in the page itself. A <datalist> is not good enough:
  // iPhones and iPads either hide it or bury it under their own AutoFill bar.
  chk(await p.locator('#jdForemanPick [data-pick]').count()===0,"names are suggested before a letter has been typed");
  chk(await p.locator('[data-svfield="foreman"]').getAttribute("list")===null,"the foreman field still leans on a datalist");
  // typing a letter suggests the matching members; tapping one fills the field and saves it
  await p.locator('#jdForeman').fill("roll"); await p.waitForTimeout(250);
  chk(await p.locator('#jdForemanPick [data-pick="Rolly Banks"]').count()===1,"typing a letter did not suggest a matching member");
  await p.locator('#jdForemanPick [data-pick="Rolly Banks"]').click(); await p.waitForTimeout(400);
  chk((await p.evaluate(()=>(window.__WRITES||[]).filter(x=>x.coll==="suJobs"&&x.id==="26-0147").map(x=>x.data)))
       .some(d=>d.foreman==="Rolly Banks"),"tapping a member name did not save the foreman");
  // a name that is NOT a member must still be allowed
  await p.locator('[data-svfield="foreman"]').fill("Hank Mercer");
  await p.locator('[data-svfield="foreman"]').blur(); await p.waitForTimeout(300);
  await p.locator('[data-svfield="address"]').fill("88 Harbor Rd"); await p.locator('[data-svfield="address"]').blur(); await p.waitForTimeout(300);
  await p.locator('[data-svfield="startTime"]').fill("06:30"); await p.locator('[data-svfield="startTime"]').blur(); await p.waitForTimeout(300);
  const w=await p.evaluate(()=>(window.__WRITES||[]).filter(x=>x.op==="set"&&x.coll==="suJobs"&&x.id==="26-0147").map(x=>x.data));
  chk(w.some(d=>d.foreman==="Hank Mercer"),"a non-member foreman did not save");
  chk(w.some(d=>d.address==="88 Harbor Rd"),"the optional job address did not save");
  chk(w.some(d=>d.startTime==="06:30"),"the job start time did not save");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 6. Crew roster: optional address, classification, bench state. ---
{
  const {p,errs}=await boot(JAREN);
  await p.locator('[data-svtab="crew"]').click(); await p.waitForTimeout(350);
  const body=await p.locator("#svMain").innerText();
  chk(/Alan Reed/.test(body),"roster is missing a crew member");
  chk(/44 Pine St/.test(body),"the optional employee address is not shown");
  chk(/Bench/i.test(body),"the unassigned crew member is not shown as on the bench");
  // edit one and give them an address
  await p.locator('[data-svcrew="c2"]').click(); await p.waitForTimeout(300);
  chk(await p.locator("#mcName").inputValue()==="Brett Cole","crew editor opened on the wrong person");
  await p.locator("#mcAddr").fill("9 Alder Ave");
  await p.locator('#mcCls [data-cls="app"]').click();
  await p.locator("#mcSave").click(); await p.waitForTimeout(350);
  const wrote=await p.evaluate(()=>(window.__WRITES||[]).some(w=>w.op==="set"&&w.coll==="suCrew"&&w.id==="c2"&&w.data.address==="9 Alder Ave"&&w.data.cls==="app"));
  chk(wrote,"editing a crew member did not save the address/classification");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 7. Schedule: flag a day as needing extra help / fewer hands / critical. ---
{
  const {p,errs}=await boot(JAREN);
  await p.locator('[data-svtab="schedule"]').click(); await p.waitForTimeout(350);
  chk(await p.locator(".cal .day").count()===28,"the schedule should show 4 weeks of days");
  chk(/Shutdown/.test(await p.locator("#svMain").innerText()),"an existing critical day is missing from the schedule");
  const target=plus(5);
  await p.locator(`[data-svday="${target}"]`).click(); await p.waitForTimeout(300);
  chk(await p.locator("#mkJob").count()===1,"the day flag editor did not open");
  await p.locator('#mkKind [data-kind="less"]').click();
  await p.locator("#mkN").fill("2");
  await p.locator("#mkNote").fill("Topping out");
  await p.locator("#mkSave").click(); await p.waitForTimeout(350);
  const wrote=await p.evaluate(d=>(window.__WRITES||[]).some(w=>w.op==="set"&&w.coll==="suMarks"
     &&w.data.kind==="less"&&w.data.n===2&&w.data.date===d&&w.data.note==="Topping out"),target);
  chk(wrote,"flagging a day as needing fewer hands did not save");
  chk(/Topping out/.test(await p.locator("#svMain").innerText()),"the new flag is not on the schedule");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 8. Adding a job pulls its name from the main app's equipment data. ---
{
  const {p,errs}=await boot(JAREN);
  await p.locator('[data-svtab="jobs"]').click(); await p.waitForTimeout(300);
  await p.locator("#svAddJob").click(); await p.waitForTimeout(300);
  await p.locator("#mjNum").fill("26-0147"); await p.waitForTimeout(250);
  chk(await p.locator("#mjName").inputValue()==="Adventist Health","the job name did not fill in from the equipment data");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 9. Foremen: a third classification that runs the job and counts as journey-level. ---
{
  const {p,errs}=await boot(JAREN);
  // the board flags a job nobody is running
  const board=await p.locator("#svMain").innerText();
  chk(/nobody is running this job yet/i.test(board),"the board does not flag the job with no foreman");

  await p.locator('[data-svtab="crew"]').click(); await p.waitForTimeout(350);
  // adding someone new: the site's members must be there to tap straight away, no typing first
  await p.locator("#svAddCrew").click(); await p.waitForTimeout(300);
  chk(await p.locator('#mcNamePick [data-pick]').count()===0,"names are suggested before a letter has been typed");
  await p.locator("#mcName").fill("ow"); await p.waitForTimeout(250);
  chk(await p.locator('#mcNamePick [data-pick]').count()===1,"typing a letter did not suggest the matching member");
  await p.locator('#mcNamePick [data-pick="Tanner Owen"]').click(); await p.waitForTimeout(200);
  chk(await p.locator("#mcName").inputValue()==="Tanner Owen","tapping a member name did not fill the field in");
  await p.locator('[data-svclose]').first().click(); await p.waitForTimeout(300);

  await p.locator('[data-svcrew="c6"]').click(); await p.waitForTimeout(300);
  // the picker must be in the crew modal too — this is the one the phone could not use
  chk(await p.locator('#mcNamePick [data-pick]').count()===0,"a pre-filled name should not suggest anything until it is edited");
  chk(await p.locator('#mcName').getAttribute("list")===null,"the crew name field still leans on a datalist");
  chk(await p.locator('#mcCls [data-cls="fm"]').count()===1,"there is no Foreman option when adding a crew member");
  await p.locator('#mcCls [data-cls="fm"]').click();
  await p.locator('#mcJobs [data-mcjob="26-0147"]').click();
  await p.locator('#mcJobs [data-mcjob="25-0150"]').click();   // one person, two jobs
  await p.locator("#mcSave").click(); await p.waitForTimeout(450);

  const crewW=await p.evaluate(()=>(window.__WRITES||[]).filter(w=>w.coll==="suCrew"&&w.id==="c6").map(w=>w.data));
  chk(crewW.some(d=>d.cls==="fm"&&(d.jobs||[]).includes("26-0147")&&(d.jobs||[]).includes("25-0150")),
      "a crew member could not be saved as a foreman on two jobs");
  // every job is run by a foreman, so the job's foreman line fills itself in
  const jobW=await p.evaluate(()=>(window.__WRITES||[]).filter(w=>w.coll==="suJobs"&&w.id==="26-0147").map(w=>w.data));
  chk(jobW.some(d=>d.foreman==="Finn Doyle"),"assigning a foreman did not set the job's foreman");

  // a foreman is journey-level, so he carries an apprentice
  const r=await p.evaluate(()=>window.__svDebug.ratioFor(1,1));
  chk(r.ok&&r.max===1,"one journey-level worker should allow one apprentice");
  const badge=await p.locator("#svMain").innerText();
  chk(/\bFM\b/.test(badge),"the roster shows no FM badge for the foreman");
  chk(/Foremen/i.test(badge),"the crew tab has no foreman count");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 10. A write that never comes back must not hold up the screen. ---
{
  const {p,errs}=await boot(JAREN);
  await p.evaluate(()=>{ window.__STALL=true; });        // weak signal: nothing is acknowledged
  await jobsTab(p);
  await p.locator("#svAddJob").click(); await p.waitForTimeout(300);
  await p.locator("#mjNum").fill("27-0001");
  await p.locator("#mjName").fill("Harbor Clinic"); await p.waitForTimeout(150);
  await p.locator("#mjSave").click(); await p.waitForTimeout(450);
  chk(/27-0001/.test(await p.locator("#svMain").innerText()),"a new job did not show up without refreshing the page");

  await p.locator('[data-svtab="crew"]').click(); await p.waitForTimeout(300);
  await p.locator("#svAddCrew").click(); await p.waitForTimeout(300);
  await p.locator("#mcName").fill("Nora Vance"); await p.waitForTimeout(150);
  await p.locator("#mcSave").click(); await p.waitForTimeout(450);
  chk(/Nora Vance/.test(await p.locator("#svMain").innerText()),"a new crew member did not show up without refreshing the page");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 11. One person is one row, however many jobs they run. ---
{
  const {p,errs}=await boot(JAREN);
  await p.locator('[data-svtab="crew"]').click(); await p.waitForTimeout(350);
  const before=await p.locator("[data-svcrew]").count();
  await p.locator("#svAddCrew").click(); await p.waitForTimeout(300);
  await p.locator("#mcName").fill("alan  reed");         // the same man, typed loosely
  await p.locator('#mcCls [data-cls="fm"]').click();     // a foreman is the one who runs jobs
  await p.locator('#mcJobs [data-mcjob="26-0147"]').click();
  await p.locator("#mcSave").click(); await p.waitForTimeout(500);
  const after=await p.locator("[data-svcrew]").count();
  chk(after===before,`adding a name already on the roster added a second row (${before} -> ${after})`);
  const w=await p.evaluate(()=>(window.__WRITES||[]).filter(x=>x.coll==="suCrew").map(x=>({id:x.id,d:x.data})));
  chk(w.some(x=>x.id==="c1"&&(x.d.jobs||[]).includes("26-0147")&&(x.d.jobs||[]).includes("25-0150")),
      "the second entry was not folded into the person already on the roster");
  // and both jobs are shown against the one person
  const row=await p.locator('[data-svcrew="c1"]').innerText();
  chk(/25-0150/.test(row)&&/26-0147/.test(row),`the roster row does not list both jobs: ${JSON.stringify(row)}`);
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 12. A job can have two foremen, but the first one added keeps it until told otherwise. ---
{
  const {p,errs}=await boot(JAREN);
  // 25-0150 already has Rolly Banks as the one running it (from the seed)
  await p.locator('[data-svtab="crew"]').click(); await p.waitForTimeout(350);
  await p.locator('[data-svcrew="c6"]').click(); await p.waitForTimeout(300);
  await p.locator('#mcCls [data-cls="fm"]').click();
  await p.locator('#mcJobs [data-mcjob="25-0150"]').click();
  await p.locator("#mcSave").click(); await p.waitForTimeout(500);
  // a second foreman must NOT quietly take the job off the first
  const jobW=await p.evaluate(()=>(window.__WRITES||[]).filter(w=>w.coll==="suJobs"&&w.id==="25-0150").map(w=>w.data));
  chk(!jobW.some(d=>d.foreman==="Finn Doyle"),"a second foreman took the job off the first one without being asked");
  // instead the board asks who runs it
  await p.locator('[data-svtab="board"]').click(); await p.waitForTimeout(350);
  chk(/Who runs it/i.test(await p.locator("#svMain").innerText()),"the board does not ask who runs a job with two foremen");
  // and one tap on the job settles it
  await jobsTab(p);
  await p.locator('[data-svjob="25-0150"]').first().click(); await p.waitForTimeout(400);
  chk(/Rolly Banks runs it/i.test(await p.locator("#svMain").innerText()),"the job does not say who runs it");
  await p.locator('[data-svlead="Finn Doyle"]').click(); await p.waitForTimeout(400);
  const after=await p.evaluate(()=>(window.__WRITES||[]).filter(w=>w.coll==="suJobs"&&w.id==="25-0150").map(w=>w.data));
  chk(after.some(d=>d.foreman==="Finn Doyle"),"naming the other foreman as the one running the job did not save");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 12b. A job that only exists on a foreman's look-ahead joins the job list by itself. ---
{
  const mon=(d=>{const x=new Date(d);x.setDate(x.getDate()-((x.getDay()+6)%7));x.setHours(0,0,0,0);return isoD(x);})(new Date());
  const days=new Array(21).fill(0); days[0]=3; days[1]=3;
  const {p,errs}=await boot(JAREN,{laWeeks:{
    ["p-rolly__"+mon]:{foremanId:"p-rolly",foremanName:"Rolly Banks",weekStart:mon,
      // 27-0310 is on nobody's job list — the foreman is the first to mention it
      tasks:[{id:"t1",job:"27-0310",cls:"jw",days}]}}});
  await p.waitForTimeout(500);
  const wrote=await p.evaluate(()=>(window.__WRITES||[]).filter(w=>w.coll==="suJobs"&&w.id==="27-0310").map(w=>w.data));
  chk(wrote.length>=1,"a job from a look-ahead was not added to the job list");
  chk(wrote.length===1,`the job should be added once, not on every snapshot (${wrote.length} writes)`);
  chk(wrote[0] && wrote[0].status==="active","an adopted job should land as active");
  await jobsTab(p);
  chk(/27-0310/.test(await p.locator("#svMain").innerText()),"the adopted job is missing from the Jobs tab");
  // a job already on the board is left exactly as it is
  const touched=await p.evaluate(()=>(window.__WRITES||[]).filter(w=>w.coll==="suJobs"&&w.id==="25-0150").length);
  chk(touched===0,"adopting must not rewrite a job that is already on the board");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 13. The superintendent sees what the foremen asked for on their look-aheads. ---
{
  const mon=(d=>{const x=new Date(d);x.setDate(x.getDate()-((x.getDay()+6)%7));x.setHours(0,0,0,0);return isoD(x);})(new Date());
  // Rolly's rolling 3-week sheet: 25-0150 needs 6 on the Wednesday of week 1 and 2 in week 2.
  const days=new Array(21).fill(0); days[0]=4; days[2]=6; days[8]=2;
  const {p,errs}=await boot(JAREN,{laWeeks:{
    ["p-rolly__"+mon]:{foremanId:"p-rolly",foremanName:"Rolly Banks",weekStart:mon,
      tasks:[{id:"t1",job:"25-0150",text:"Riser",days}]}}});
  await p.locator('[data-svtab="asked"]').click(); await p.waitForTimeout(400);
  const body=await p.locator("#svMain").innerText();
  chk(/What the foremen asked for/i.test(body),"the asked-for view did not open");
  chk(/25-0150/.test(body),"the job the foreman asked about is missing");
  chk(/Rolly Banks/.test(body),"it does not say which foreman asked");
  // the number to plan to is the biggest single day of the week, not the total
  chk(/\b6 \(6 JW\)/.test(body),`week one should show the 6-man day: ${JSON.stringify(body.slice(0,500))}`);
  // 5 are on the job in the seed, so a 6-man day is one short and must be called out
  chk(/1 short/i.test(body),"being a man short was not flagged");
  // and the board says it too, without opening the tab
  await p.locator('[data-svtab="board"]').click(); await p.waitForTimeout(350);
  const board=await p.locator("#svMain").innerText();
  // the board carries the shortfall, and now the trade split the foreman asked for with it
  chk(/asked for 6 \(6 JW\) this week/i.test(board),`the board does not carry the shortfall: ${JSON.stringify(board.slice(0,600))}`);
  const emo=await noEmoji(p);
  chk(emo.length===0,"the manpower board must have no emoji: "+emo.join(" | "));
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

/* --- 13b. A man is with one foreman. Sending him to another asks first, then moves him. --- */
{
  const {p,errs}=await boot(JAREN,{suJobs:{
    "25-0150":{jobNumber:"25-0150",jobName:"Riverside Medical",foreman:"Rolly Banks",pm:"",
      address:"",startTime:"",notes:"",status:"active"},
    "26-0147":{jobNumber:"26-0147",jobName:"Adventist Health",foreman:"Hank Mercer",pm:"",
      address:"",startTime:"",notes:"",status:"active"},
  }});
  await jobsTab(p);
  await p.locator('[data-svjob="26-0147"]').first().click(); await p.waitForTimeout(400);
  chk(/Hank Mercer's crew/i.test(await p.locator("#svMain").innerText()),"the job does not show its foreman's crew");
  await p.locator("#svAssignIn").fill("alan"); await p.waitForTimeout(300);
  const sugg=p.locator('#svAssignInPick [data-svassign]');
  chk(await sugg.count()===1,"Alan Reed should come up when his name is typed");
  chk(/with Rolly Banks/i.test(await sugg.first().innerText()),
    "the suggestion must say which foreman he is with now");
  await sugg.first().click(); await p.waitForTimeout(400);
  // Somebody was counting on him, so nothing moves until it is confirmed.
  chk(await p.locator("#svOk").count()===1,"taking a man off another foreman was not confirmed first");
  const asked=await p.locator("#svModalBody").innerText();
  chk(/Rolly Banks/.test(asked)&&/Hank Mercer/.test(asked),
    `the question should name both foremen: ${JSON.stringify(asked)}`);
  chk(await p.evaluate(()=>(window.__WRITES||[]).every(w=>!(w.coll==="suCrew"&&w.id==="c1"))),
    "the man was moved before the question was answered");
  await p.locator("#svOk").click(); await p.waitForTimeout(450);
  const w=await p.evaluate(()=>(window.__WRITES||[]).filter(x=>x.coll==="suCrew"&&x.id==="c1").map(x=>x.data));
  chk(w.some(d=>d.fm==="Hank Mercer"),`saying yes did not move him: ${JSON.stringify(w)}`);
  // and he is off the first foreman, not on both: a man is with exactly one.
  chk(w.every(d=>!(d.jobs||[]).length),"moving a man should not leave him on his old foreman's job");
  const body=await p.locator("#svMain").innerText();
  chk(/Alan Reed/.test(body),"he is not shown with his new foreman");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

/* --- 13c. Saying no leaves him where he is. --- */
{
  const {p,errs}=await boot(JAREN,{suJobs:{
    "25-0150":{jobNumber:"25-0150",jobName:"Riverside Medical",foreman:"Rolly Banks",pm:"",
      address:"",startTime:"",notes:"",status:"active"},
    "26-0147":{jobNumber:"26-0147",jobName:"Adventist Health",foreman:"Hank Mercer",pm:"",
      address:"",startTime:"",notes:"",status:"active"},
  }});
  await jobsTab(p);
  await p.locator('[data-svjob="26-0147"]').first().click(); await p.waitForTimeout(400);
  await p.locator("#svAssignIn").fill("alan"); await p.waitForTimeout(300);
  await p.locator('#svAssignInPick [data-svassign]').first().click(); await p.waitForTimeout(400);
  await p.locator('[data-svclose]').last().click(); await p.waitForTimeout(400);
  chk(await p.evaluate(()=>(window.__WRITES||[]).every(w=>!(w.coll==="suCrew"&&w.id==="c1"))),
    "saying no still moved the man");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 14. No look-ahead numbers yet: say so plainly rather than showing an empty grid. ---
{
  const {p,errs}=await boot(JAREN);
  await p.locator('[data-svtab="asked"]').click(); await p.waitForTimeout(400);
  const body=await p.locator("#svMain").innerText();
  chk(/come straight off the foremen's look-aheads/i.test(body),"the empty state does not explain where the numbers come from");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

/* --- 15. A headcount and its trade split must never run together into one number. ---
   "4" beside "4 JW" reads, copies and speaks as "44 JW". Wherever a count is followed by its
   split, the split is bracketed with a real space in front of it. --- */
{
  const {p,errs}=await boot(JAREN);
  await p.locator('[data-svtab="crew"]').click(); await p.waitForTimeout(400);
  const body=await p.locator("#svMain").innerText();
  chk(/Manpower by foreman/i.test(body),"the manpower-by-foreman panel is missing");
  // Rolly has five men on the seed: two journeymen and three apprentices.
  chk(/\b5 \(2 JW \/ 3 APP\)/.test(body),
    `the "with him" count ran into its split: ${JSON.stringify(body.slice(0,700))}`);
  /* Every number-and-trade pair on the page must be one number, one space, one label. A line
     break between them means the split is being laid out as flex items again, which is what
     breaks copying and screen readers even when the page looks right. */
  const pairs=body.match(/\d+\s*(JW|APP|FM)\b/g)||[];
  console.log("number+trade pairs on the page:", JSON.stringify(pairs));
  chk(pairs.length>0,"no trade splits on the page at all — this check would pass vacuously");
  chk(pairs.every(s=>/^\d+ (JW|APP|FM)$/.test(s)),
    `a count and its trade label are not one clean "N LABEL": ${JSON.stringify(pairs)}`);
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

await b.close(); server.close();
console.log("\n"+"=".repeat(58));
if(fails.length){ console.log("FAILURES:"); fails.forEach(f=>console.log("  -",f)); process.exit(1); }
console.log("PASS  super");
