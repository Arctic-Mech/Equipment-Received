/* Look-Ahead — the standalone 3-week lookahead page, modeled on Arctic's paper form.

   Serves the real repo (serve.mjs injects the firebase stub import map into every .html).
   Seeds the la* collections through window.__SEED and drives the page as each role sees it.
   Roles live on the person's record (laRole/laTrade); PM + Superintendent are one "management". */
import { chromium } from "playwright";
import fs from "node:fs"; import path from "node:path";
import { startServer, routeCdn, CHROMIUM, TESTS_DIR } from "./serve.mjs";

const { server, port: PORT } = await startServer();
const fails=[]; const chk=(c,m)=>{ if(!c) fails.push(m); };
const b=await chromium.launch({executablePath:CHROMIUM,args:["--no-sandbox"]});

function isoD(d){ return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`; }
function mondayOf(d){ const x=new Date(d); const off=(x.getDay()+6)%7; x.setDate(x.getDate()-off); x.setHours(0,0,0,0); return x; }
const CUR=isoD(mondayOf(new Date()));
const PREV=isoD(new Date(new Date(CUR+"T00:00:00").getTime()-7*86400000));
const OLD=isoD(new Date(new Date(CUR+"T00:00:00").getTime()-42*86400000));   // six weeks back
const wk=id=>`${id}__${CUR}`;
const days=(...pairs)=>{ const a=new Array(21).fill(0); pairs.forEach(([i,v])=>a[i]=v); return a; };

function seed(){
  return {
    people:{
      "p-jaren-eells":{first:"Jaren",last:"Eells",email:"jareneells@arctic.biz",laRole:"foreman",laTrade:"sheet"},
      // Rolly is a foreman with a PRIOR week but none this week — used for the Create / roll-forward flow.
      "p-rolly":{first:"Rolly",last:"Banks",email:"rolly@arctic.biz",laRole:"foreman",laTrade:"piping"},
      // Stan's last sheet is six weeks old — it must NOT come back looking like this week.
      "p-stan":{first:"Stan",last:"Pike",email:"stan@arctic.biz",laRole:"foreman",laTrade:"sheet"},
      "p-mgr":{first:"Morgan",last:"Reed",email:"morgan@arctic.biz",laRole:"management"},
      // Tanner has NO Look-Ahead role — he should get the view only by being named a PM.
      "p-tanner":{first:"Tanner",last:"Owen",email:"tanner@arctic.biz"},
      "p-nobody":{first:"No",last:"Body",email:"nobody@arctic.biz"},
    },
    laJobs:{
      "25-0150":{jobNumber:"25-0150",jobName:"Riverside Medical",pms:["Tanner Owen"],foremen:[{id:"p-jaren-eells",name:"Jaren Eells",trade:"sheet"}]},
    },
    // The main app's equipment data — job numbers + names Look-Ahead should pull from.
    arrivals:{ a1:{jobNumber:"26-0147",jobName:"Adventist Health",dateReceived:"2026-01-02"} },
    laWeeks:{
      [wk("p-jaren-eells")]:{foremanId:"p-jaren-eells",foremanName:"Jaren Eells",trade:"sheet",weekStart:CUR,
        tasks:[
          {id:"t1",job:"25-0150",text:"Hang duct mains",days:days([0,2],[1,2],[2,2],[3,2])},   // 2 men Mon–Thu wk1
          {id:"t2",job:"25-0150",text:"Set VAV boxes",  days:days([7,3],[8,3],[9,3])},          // 3 men Mon–Wed wk2
        ],
        // Day-detail tasks now live here; a 3-day task starting Monday of week 1.
        dayTasks:[{id:"d1",text:"Hang duct mains",start:0,span:3}],
        reqs:{labor:"2 mechanics steady",co:"RFI 214 pending"}, dateCompleted:""},
      // Rolly's prior week: work in week 2 so it survives the roll-forward into week 1.
      [`p-rolly__${PREV}`]:{foremanId:"p-rolly",foremanName:"Rolly Banks",trade:"piping",weekStart:PREV,
        tasks:[{id:"r1",job:"25-0150",text:"Rolled task",days:days([7,2],[8,2])}],
        dayTasks:[{id:"rd1",text:"Rolled detail",start:7,span:1}], reqs:{}},
      // Stan's only sheet is six weeks old. Its numbers say nothing about now.
      [`p-stan__${OLD}`]:{foremanId:"p-stan",foremanName:"Stan Pike",trade:"sheet",weekStart:OLD,
        tasks:[{id:"s1",job:"25-0150",text:"",cls:"jw",days:days([0,6],[1,6],[7,4])}],
        dayTasks:[{id:"sd1",text:"Stale detail",start:7,span:3,men:4,job:"25-0150"}],
        reqs:{labor:"Stale note"}, dateCompleted:""},
    },
    laMeta:{ seed:{seeded:true,removed:false} },   // disable auto-seed in tests
  };
}
async function boot(user, query){
  const p=await b.newPage({viewport:{width:420,height:900}});
  const errs=[];
  p.on("pageerror",e=>errs.push("pageerror: "+e.message));
  p.on("console",m=>{const t=m.text(); if(m.type()==="error" && !/net::ERR_|Failed to load resource/.test(t)) errs.push("console: "+t);});
  await routeCdn(p);
  await p.addInitScript(([s,u])=>{ window.__SEED=s; localStorage.setItem("er_user",JSON.stringify(u)); },[seed(),user]);
  await p.goto(`http://localhost:${PORT}/lookahead.html${query||""}`,{waitUntil:"networkidle"});
  await p.waitForTimeout(700);
  return {p,errs};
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
/* The foreman's sheet opens with all three weeks folded shut. Drop one down and walk it forward
   to the step the test needs (0 = just step 1 showing, 1 = steps 1-2, 2 = all three). */
async function openWeek(p, wk, upTo){
  if(await p.locator(`.wk-acc.open [data-lawk="${wk}"]`).count()===0){
    await p.locator(`[data-lawk="${wk}"]`).click(); await p.waitForTimeout(350); }
  for(let s=1;s<=(upTo||0);s++){ await p.locator(`[data-lastep="${wk}|${s}"]`).click(); await p.waitForTimeout(350); }
}
const finishWeek = async (p,wk) => { await p.locator(`[data-lastep="${wk}|3"]`).click(); await p.waitForTimeout(400); };
const JAREN ={first:"Jaren",last:"Eells",email:"jareneells@arctic.biz",id:"p-jaren-eells"};
const ROLLY ={first:"Rolly",last:"Banks",email:"rolly@arctic.biz",id:"p-rolly"};
const STAN  ={first:"Stan",last:"Pike",email:"stan@arctic.biz",id:"p-stan"};
const MGR   ={first:"Morgan",last:"Reed",email:"morgan@arctic.biz",id:"p-mgr"};
const TANNER={first:"Tanner",last:"Owen",email:"tanner@arctic.biz",id:"p-tanner"};
const NOBODY={first:"No",last:"Body",email:"nobody@arctic.biz",id:"p-nobody"};

// --- 1. No role -> the access message, never a stuck spinner. ---
{
  const {p,errs}=await boot(NOBODY);
  chk(await p.locator(".la-skel").count()===0,"page stuck on the loading skeleton for a no-access user");
  const notice=(await p.locator(".la-notice").innerText().catch(()=>"")).trim();
  console.log("no-role notice:", JSON.stringify(notice));
  chk(notice.includes("You need Look-Ahead access set up to use this"),`no-access message wrong: ${JSON.stringify(notice)}`);
  chk(!/bobby/i.test(notice),"no-access message must not name Bobby");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 2. Foreman edits the Excel-style day-by-day grid, enters PMs, marks done. ---
{
  const {p,errs}=await boot(JAREN);
  const nav0=(await p.locator("#laNav button").first().innerText()).trim();
  chk(nav0==="My Look-Ahead",`foreman's first tab should be "My Look-Ahead", got ${JSON.stringify(nav0)}`);

  /* The page opens on three shut weeks and nothing else — the foreman picks one to work on. */
  chk(await p.locator("[data-lawk]").count()===3,"the sheet should open on three weeks to choose from");
  chk(await p.locator("table.la-mp").count()===0,"nothing should be dropped down before a week is picked");
  chk(await p.locator(".la-days").count()===0,"the day list should stay shut until a week is picked");
  chk(await p.locator("[data-req]").count()===0,"the requirement boxes should stay shut until a week is picked");
  chk(await p.locator("#laMarkDone").isDisabled(),"the look-ahead must not be finishable with no week done");

  // Drop week 1 down: step 1 only, with just that week's seven days.
  await openWeek(p,0,0);
  chk(await p.locator("table.la-mp").count()===1,"the spreadsheet grid is missing");
  chk(await p.locator(".la-days").count()===0,"step 2 must stay shut until Continue is tapped on step 1");
  chk(await p.locator('[data-mp^="25-0150|jw|"]').count()===7,"one week's grid should show seven days, not all 21");
  chk(await p.locator('[data-lastep="0|1"]').count()===1,"step 1 needs a Continue button");
  chk(await p.locator('[data-lastep="0|2"]').count()===0,"step 2's Continue must not be reachable yet");
  // Nothing in the grid is typed any more: the job number is a label, and each job has exactly
  // two rows of number boxes, journeymen and apprentices.
  chk(await p.locator("[data-rowjob], [data-rowname], [data-rowtext]").count()===0,"the grid must not contain any typed fields");
  chk(/25-0150/.test(await p.locator("table.la-mp").innerText()),"seeded job number not shown in the grid");
  const gtxt=await p.locator("table.la-mp").innerText();
  chk(/Journeymen/i.test(gtxt) && /Apprentices/i.test(gtxt),"the grid should have a journeyman row and an apprentice row");
  chk(await p.locator('[data-mp^="25-0150|app|"]').count()===7,"apprentice row should have this week's seven day boxes");
  // the two seeded rows were both for one job, so they fold into that job's single pair of rows
  chk(await p.locator("tr.jstart").count()===1,"one seeded job should give exactly one block of rows");

  // edit a day cell
  const cell=p.locator('[data-mp="25-0150|app|0"]'); await cell.fill("5"); await cell.press("Tab"); await p.waitForTimeout(300);
  chk(await p.evaluate(()=> (window.__WRITES||[]).some(w=>w.op==="set"&&w.coll==="laWeeks"&&
    (w.data.tasks||[]).some(t=>t.job==="25-0150"&&t.cls==="app"&&t.days[0]===5))),"an apprentice count did not save");

  // adding a job is a tap, never typing: the picker lists the jobs the site already knows
  await p.locator("#laAddRow").click(); await p.waitForTimeout(400);
  chk(await p.locator('[data-lapickjob="26-0147"]').count()===1,"the job picker should offer 26-0147 from the equipment data");
  chk(await p.locator('[data-lapickjob="25-0150"]').count()===0,"a job already on the sheet should not be offered again");
  await p.locator('[data-lapickjob="26-0147"]').click(); await p.waitForTimeout(400);
  chk(await p.locator("tr.jstart").count()===2,"picking a job did not add it to the grid");
  chk(await p.locator('[data-mp^="26-0147|jw|"]').count()===7 && await p.locator('[data-mp^="26-0147|app|"]').count()===7,
    "a picked job should come with both a journeyman and an apprentice row");
  chk(/Adventist Health/.test(await p.locator("table.la-mp").innerText()),"the picked job's project name is missing");
  chk(await p.evaluate(()=> (window.__WRITES||[]).some(w=>w.op==="set"&&w.coll==="laJobs"&&w.id==="26-0147")),"picking a job did not save it");

  // PM entry with member suggestions — folded away until tapped, so the foreman's page is short
  chk(await p.locator('[data-pmjob="25-0150"]').count()===0,"the project-manager section should start folded away");
  chk(await p.locator('[data-lacollap="pm"]').count()===1,"no way to open the project-manager section");
  await p.locator('[data-lacollap="pm"]').click(); await p.waitForTimeout(300);
  const pmInput=p.locator('[data-pmjob="25-0150"]');
  chk(await pmInput.count()>=1 && await p.locator("#laPeopleList").count()>=1 && await pmInput.getAttribute("list")==="laPeopleList","PM field or member suggestions missing");
  await pmInput.fill("Dana Fox"); await pmInput.press("Tab"); await p.waitForTimeout(300);
  chk(await p.evaluate(()=> (window.__WRITES||[]).some(w=>w.op==="set"&&w.coll==="laJobs"&&w.id==="25-0150"&&(w.data.pms||[]).includes("Dana Fox"))),"entering a PM did not save");

  // Continue opens step 2 and leaves step 1 up, still editable.
  await p.locator('[data-lastep="0|1"]').click(); await p.waitForTimeout(400);
  chk(await p.locator("table.la-mp").count()===1,"step 1 should stay up once step 2 opens");
  chk(await p.locator(".la-days").count()===1,"Continue did not open step 2");
  chk(await p.locator(".la-days .drow").count()===7,"step 2 should list only the week being filled in");
  chk(await p.locator("[data-req]").count()===0,"step 3 must stay shut until Continue is tapped on step 2");

  // Continue again opens step 3 — the six boxes, asked for this week.
  await p.locator('[data-lastep="0|2"]').click(); await p.waitForTimeout(400);
  chk(await p.locator(".la-reqs textarea").count()===6,"the six requirement boxes are missing from step 3");
  chk(await p.locator('[data-reqwk="0"]').count()===6,"step 3's boxes should be the ones for week 1");
  const rq=p.locator('[data-req="labor"]'); await rq.fill("Two more sheet metal"); await rq.press("Tab"); await p.waitForTimeout(350);
  chk(await p.evaluate(()=> (window.__WRITES||[]).some(w=>w.op==="set"&&w.coll==="laWeeks"&&
    ((w.data.weekReqs||[])[0]||{}).labor==="Two more sheet metal")),"a week's requirement box did not save against that week");

  const emo=await noEmoji(p);
  chk(emo.length===0,"the foreman's page must have no emoji: "+emo.join(" | "));

  // --- a day with several pieces of work at once: 10 men split 5 / 3 / 2 ---
  await p.locator('[data-daynote="0"]').click(); await p.waitForTimeout(400);
  // Monday already has a seeded task, so there must be its card AND a blank one ready below it.
  chk(await p.locator(".dt-card:not(.new)").count()===1,"the day's existing task should show as its own card");
  chk(await p.locator(".dt-card.new").count()===1,"a blank card to add another task should always be ready");
  const nu=p.locator(".dt-card.new");
  await nu.locator('[data-f="text"]').fill("Sleeve the shafts");
  await nu.locator('[data-f="men"]').selectOption("2");
  await nu.locator('[data-f="job"]').selectOption("25-0150");
  await nu.locator("[data-dtadd]").click(); await p.waitForTimeout(500);
  chk(await p.evaluate(()=> (window.__WRITES||[]).some(w=>w.op==="set"&&w.coll==="laWeeks"&&
    (w.data.dayTasks||[]).some(t=>t.text==="Sleeve the shafts"&&t.men===2&&t.job==="25-0150"))),
    "a task's head count and job did not save");
  // the tally reconciles the day against the grid above it
  chk(/on a task/.test(await p.locator("#laModalBody").innerText()),"the day modal should tally men against the grid");
  // After adding, both tasks are cards and a fresh blank one waits — adding a third is just typing.
  chk(await p.locator(".dt-card:not(.new)").count()===2 && await p.locator(".dt-card.new").count()===1,
    "after adding a task the day should show both cards plus a fresh blank one");
  // Touching an existing task edits it in place: the screen must NOT turn into an edit form.
  const first=p.locator(".dt-card:not(.new)").first();
  await first.locator('[data-f="men"]').selectOption("4"); await p.waitForTimeout(400);
  chk(await p.locator(".dt-card:not(.new)").count()===2 && await p.locator(".dt-card.new").count()===1,
    "editing a task must not replace the list with an edit screen");
  chk(await p.evaluate(()=>{ const ws=(window.__WRITES||[]).filter(w=>w.op==="set"&&w.coll==="laWeeks");
      const last=ws[ws.length-1]; return !!last && (last.data.dayTasks||[]).some(t=>t.men===4); }),
    "editing a task's head count in place did not save");
  await p.locator(".la-x").click(); await p.waitForTimeout(400);
  const mon=await p.locator('.la-days [data-daynote="0"]').innerText();
  chk(/\b2\b/.test(mon) && /Sleeve the shafts/.test(mon),"the day should show how many men are on each piece of work");

  /* Finishing week 1 folds it away and drops week 2 down by itself. The whole look-ahead stays
     unfinishable until all three weeks have been walked through. */
  await finishWeek(p,0);
  chk(/Done/.test(await p.locator('[data-lawk="0"]').innerText()),"week 1 should read as done once it is finished");
  chk(await p.locator('.wk-acc.open [data-lawk="1"]').count()===1,"finishing week 1 should drop week 2 down");
  chk(await p.locator('[data-lastep="0|1"]').count()===0,"week 1 should have folded itself away");
  chk(await p.locator("#laMarkDone").isDisabled(),"the look-ahead must not be finishable with weeks 2 and 3 undone");
  await openWeek(p,1,2); await finishWeek(p,1);
  chk(await p.locator("#laMarkDone").isDisabled(),"the look-ahead must not be finishable with week 3 undone");
  await openWeek(p,2,2); await finishWeek(p,2);
  chk(!(await p.locator("#laMarkDone").isDisabled()),"with all three weeks done the look-ahead should be finishable");
  chk(await p.evaluate(()=> (window.__WRITES||[]).some(w=>w.op==="set"&&w.coll==="laWeeks"&&
    JSON.stringify(w.data.steps)==="[3,3,3]")),"the three weeks' progress did not save");

  // mark the whole look-ahead done
  await p.locator("#laMarkDone").click(); await p.waitForTimeout(250);
  chk(await p.evaluate(()=> (window.__WRITES||[]).some(w=>w.op==="set"&&w.coll==="laWeeks"&&w.data.dateCompleted)),"Mark done did not save");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 2b. A foreman with no current week auto-gets one, carrying last week forward. ---
{
  const {p,errs}=await boot(ROLLY);
  await p.waitForTimeout(500);   // ensureCurrentWeek creates + rolls forward on open
  await openWeek(p,0,1);
  chk(await p.locator("table.la-mp").count()===1,"foreman grid didn't render");
  chk(/25-0150/.test(await p.locator("table.la-mp").innerText()),"last week's job did not carry forward");
  // The day-detail task from week 2 last week should land in week 1 (Monday) now.
  chk(/Rolled detail/.test(await p.locator('.la-days [data-daynote="0"]').innerText()),"last week's day task did not roll forward");
  chk(await p.evaluate(cur=> (window.__WRITES||[]).some(w=>w.op==="set"&&w.coll==="laWeeks"&&w.id===("p-rolly__"+cur)),CUR),"current-week doc wasn't auto-created");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

/* --- 2bb. A sheet older than last week must NOT come back as this week. The page used to roll ANY
   previous sheet forward by exactly one week, so a foreman who last filled one out months ago
   opened the page and saw those old numbers sitting there as the current week. --- */
{
  const {p,errs}=await boot(STAN);
  await p.waitForTimeout(600);
  chk(/Week of/.test(await p.locator("#laWeekLabel").innerText()),"the week label is missing");
  const made=await p.evaluate(cur=> (window.__WRITES||[]).find(w=>w.op==="set"&&w.coll==="laWeeks"&&w.id===("p-stan__"+cur)),CUR);
  chk(!!made,"a current-week doc wasn't created for a foreman whose last sheet is six weeks old");
  if(made){
    chk(made.data.weekStart===CUR,"the new week must start on this Monday");
    chk((made.data.tasks||[]).every(t=>(t.days||[]).every(n=>!n)),"six-week-old manpower numbers were carried into this week");
    chk((made.data.dayTasks||[]).length===0,"six-week-old day tasks were carried into this week");
    chk(!Object.values(made.data.reqs||{}).some(v=>v),"six-week-old notes were carried into this week");
    // The jobs themselves stay, so he doesn't have to pick them all over again.
    chk((made.data.tasks||[]).some(t=>t.job==="25-0150"),"the job should stay on the sheet even when the numbers don't");
  }
  await openWeek(p,0,1);
  const grid=await p.locator("table.la-mp").innerText();
  chk(!/\b6\b/.test(grid),"the stale sheet's numbers are still showing in the grid");
  chk(!/Stale detail/.test(await p.locator(".la-days").innerText()),"a stale day task is still showing on the calendar");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 2c. Day-detail calendar: job badges from manpower + adding a task with a multi-day span. ---
{
  const {p,errs}=await boot(JAREN);
  await openWeek(p,0,1);
  chk(await p.locator(".la-days").count()===1,"the day-detail list is missing");
  chk(await p.locator(".la-days .drow").count()===7,"the day list should show the week being filled in");
  // Monday wk1 has crew on job 25-0150, so its badge should show inside that day box.
  chk(/25-0150/.test(await p.locator('.la-days [data-daynote="0"]').innerText()),"job-number badge missing on a day with crew");
  // The seeded 3-day task shows on Mon/Tue/Wed of week 1.
  chk(/Hang duct mains/.test(await p.locator('.la-days [data-daynote="2"]').innerText()),"multi-day task not carried across its days");
  chk(!/Hang duct mains/.test(await p.locator('.la-days [data-daynote="3"]').innerText()),"a task spanning 3 days should not reach the 4th day");
  // Open Thursday wk1 and add a task that carries for 2 days.
  await p.locator('.la-days [data-daynote="3"]').click(); await p.waitForTimeout(250);
  chk(await p.locator("#laModal.show").count()===1,"day-task modal did not open");
  chk(await p.locator('.dt-card.new [data-f="text"]').count()===1 && await p.locator('.dt-card.new [data-f="span"]').count()===1,
    "the blank task card (what they're doing + how many days) is missing");
  const nu2=p.locator(".dt-card.new");
  await nu2.locator('[data-f="text"]').fill("Crane pick");
  await nu2.locator('[data-f="span"]').selectOption("2");
  await nu2.locator("[data-dtadd]").click(); await p.waitForTimeout(300);
  chk(await p.evaluate(()=> (window.__WRITES||[]).some(w=>w.op==="set"&&w.coll==="laWeeks"&&Array.isArray(w.data.dayTasks)
     && w.data.dayTasks.some(t=>t.text==="Crane pick"&&t.start===3&&t.span===2))),"day task did not save to laWeeks.dayTasks");
  chk(/Crane pick/.test(await p.locator('.la-days [data-daynote="4"]').innerText()),"the 2-day task did not carry to the next day");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 3. Management VIEWS a foreman's sheet (read-only grid) and can pin a foreman to the top. ---
{
  const {p,errs}=await boot(MGR);
  const nav0=(await p.locator("#laNav button").first().innerText()).trim();
  chk(nav0==="Foremen",`management's first tab should be "Foremen", got ${JSON.stringify(nav0)}`);
  chk(await p.locator('[data-laopenforeman="p-jaren-eells"]').count()===1,"foreman not listed for management");
  // favorite (pin) the foreman -> saved on the manager's own record
  await p.locator('[data-lafavforeman="p-jaren-eells"]').click(); await p.waitForTimeout(300);
  const favWrote=await p.evaluate(()=> (window.__WRITES||[]).some(w=>w.op==="set"&&w.coll==="people"&&w.id==="p-mgr"
     && Array.isArray(w.data.laFavForemen) && w.data.laFavForemen.includes("p-jaren-eells")));
  chk(favWrote,"pinning a foreman did not save");
  // open the foreman's sheet — must be view only
  await p.locator('[data-laopenforeman="p-jaren-eells"]').click(); await p.waitForTimeout(350);
  chk(await p.locator("#laBack").count()===1,"no back button on the opened foreman sheet");
  chk(await p.locator("table.la-mp").count()===1,"foreman's grid not shown to management");
  chk(await p.locator(".la-mp .tc-job", {hasText:"25-0150"}).count()>=1,"job number not shown in the read-only grid");
  chk(await p.locator("[data-mp]").count()===0,"management view must be read-only — no editable day cells");
  chk(await p.locator("#laAddRow").count()===0,"management must not see Add row");
  // Day-detail tasks are visible (read-only) to management in the calendar.
  chk(/Hang duct mains/.test(await p.locator(".la-days").innerText()),"day-detail task not shown to management");
  chk(await p.locator('.la-days [data-daynote]').count()===0,"management must not get editable day boxes");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 4. Management labor roll-up, sortable by trade. ---
{
  const {p,errs}=await boot(MGR);
  await p.locator('#laNav button', {hasText:"Labor"}).click(); await p.waitForTimeout(300);
  chk(await p.locator("table.la-table").count()===1,"labor roll-up table missing");
  const body=await p.locator("table.la-table").innerText();
  chk(/25-0150/.test(body),"labor table missing the job");
  chk(/\b2\b/.test(body) && /\b3\b/.test(body),"labor table missing the weekly peak crews (2 and 3)");
  // sort by trade still renders
  await p.locator('[data-lasort="trade"]').click(); await p.waitForTimeout(250);
  chk(await p.locator("table.la-table").count()===1,"labor table gone after sorting by trade");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 5. Jobs tab: per-job 3-week lookahead, pinnable, no delete. ---
{
  const {p,errs}=await boot(MGR);
  await p.locator('#laNav button', {hasText:"Jobs"}).click(); await p.waitForTimeout(300);
  chk(await p.locator("[data-lajobdel]").count()===0,"management should not be able to delete jobs");
  chk(await p.locator('[data-laopenjob="25-0150"]').count()===1,"job not listed on the Jobs tab");
  // pin a job
  await p.locator('[data-lafavjob="25-0150"]').click(); await p.waitForTimeout(300);
  const favJob=await p.evaluate(()=> (window.__WRITES||[]).some(w=>w.op==="set"&&w.coll==="people"&&w.id==="p-mgr"
     && Array.isArray(w.data.laFavJobs) && w.data.laFavJobs.includes("25-0150")));
  chk(favJob,"pinning a job did not save");
  // open the job's combined 3-week lookahead
  await p.locator('[data-laopenjob="25-0150"]').click(); await p.waitForTimeout(350);
  chk(await p.locator("#laBackJob").count()===1,"no back button on the per-job sheet");
  chk(await p.locator("table.la-mp").count()===1,"per-job grid missing");
  chk(/Jaren Eells/.test(await p.locator("#laMain").innerText()),"per-job grid missing the foreman working it");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 6. Roles are assigned from the MAIN APP's admin (Manage People), with Foreman + Management only. ---
{
  const SEED=JSON.parse(fs.readFileSync(path.join(TESTS_DIR,"seed.json"),"utf8"));
  const p=await b.newPage({viewport:{width:420,height:900}});
  const errs=[];
  p.on("pageerror",e=>errs.push("pageerror: "+e.message));
  p.on("console",m=>{const t=m.text(); if(m.type()==="error" && !/net::ERR_|Failed to load resource/.test(t)) errs.push("console: "+t);});
  await routeCdn(p);
  await p.addInitScript(sd=>{ window.__SEED=sd;
    localStorage.setItem("er_user",JSON.stringify({first:"Jaren",last:"Eells",email:"jareneells@arctic.biz",id:"p-jaren-eells"}));
    localStorage.setItem("tut_done","1"); },SEED);
  await p.goto(`http://localhost:${PORT}/`,{waitUntil:"networkidle"});
  await p.waitForTimeout(500);
  await p.locator("#btnAdminOpen").click(); await p.waitForTimeout(200);
  await p.locator("#pinInput").fill("1977"); await p.waitForTimeout(400);
  await p.locator("#btnPeople").click(); await p.waitForTimeout(400);
  chk(await p.locator("#peopleList", {hasText:"Look-Ahead"}).count()>=1,"main admin Manage People has no Look-Ahead controls");
  const someone=await p.locator("#peopleList [data-popen]").first().getAttribute("data-popen");
  await p.locator(`[data-popen="${someone}"]`).click(); await p.waitForTimeout(250);
  // Management option exists (PM/Superintendent were merged away)
  chk(await p.locator(`[data-larole="${someone}|||management"]`).count()===1,"Management role option missing in admin");
  await p.locator(`[data-larole="${someone}|||foreman"]`).click(); await p.waitForTimeout(350);
  const roleWrote=await p.evaluate(id=> (window.__WRITES||[]).some(w=>w.op==="set"&&w.coll==="people"&&w.id===id&&w.data.laRole==="foreman"),someone);
  chk(roleWrote,"assigning a Look-Ahead role from the admin did not save to the person's record");
  chk(await p.locator("#laSampleLoad").count()===1,"Look-Ahead sample load/remove is not in the main admin");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

// --- 7. Being NAMED a PM (no admin role) grants the view and a "Jobs you're managing" section. ---
{
  const {p,errs}=await boot(TANNER);
  const tabs=(await p.locator("#laNav button").allInnerTexts()).map(s=>s.trim());
  chk(tabs.includes("Jobs"),`a named PM did not get the management view (tabs: ${JSON.stringify(tabs)})`);
  await p.locator('#laNav button', {hasText:"Jobs"}).click(); await p.waitForTimeout(300);
  const body=await p.locator("#laMain").innerText();
  chk(/Jobs You'?re Managing/i.test(body),"no 'Jobs you're managing' section for the named PM");
  chk(await p.locator('[data-laopenjob="25-0150"]').count()>=1,"the PM's managed job is not listed");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

/* --- The manpower board links a foreman's name straight to his three-week sheet. --- */
{
  const {p,errs}=await boot(MGR, "?foreman=p-jaren-eells");
  const body=await p.locator("#laMain").innerText();
  // Straight onto his sheet, not the list of foremen
  chk(/Jaren Eells/.test(body),`?foreman= did not open that foreman's sheet: ${JSON.stringify(body.slice(0,300))}`);
  chk(/Hang duct mains/.test(body),"the sheet it opened is not the foreman's own work");
  chk(await p.locator("#laBack").count()===1,"there is no way back to the list of foremen");
  // Read only: management never edits a foreman's numbers.
  chk(await p.locator("#laMain [data-mp]").count()===0,"management should not be able to type on a foreman's sheet");
  // And the way back still works, so the link is not a dead end.
  await p.locator("#laBack").click(); await p.waitForTimeout(400);
  chk(/Foremen/i.test(await p.locator("#laMain").innerText())||await p.locator("[data-laopenforeman]").count()>0,
    "going back did not land on the list of foremen");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

/* --- A name works as well as an id, since the manpower board knows foremen by name. --- */
{
  const {p,errs}=await boot(MGR, "?foreman=Rolly%20Banks");
  chk(/Rolly Banks/.test(await p.locator("#laMain").innerText()),"a foreman's name did not open his sheet");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

/* --- Someone with no look-ahead access is not let in by a link. --- */
{
  const {p,errs}=await boot(NOBODY, "?foreman=p-rolly");
  const body=await p.locator("#laMain").innerText();
  chk(/need Look-Ahead access/i.test(body),`a link must not open a sheet for someone with no access: ${JSON.stringify(body.slice(0,200))}`);
  chk(!/Hang duct mains/.test(body),"a foreman's work leaked to someone with no access");
  chk(errs.length===0,"page errors: "+errs.join(" | "));
  await p.close();
}

await b.close(); server.close();
console.log("\n"+"=".repeat(58));
if(fails.length){ console.log("FAILURES:"); fails.forEach(f=>console.log("  -",f)); process.exit(1); }
console.log("PASS  lookahead");
