/* Phone notifications, the app's half: the card on My Jobs, turning it on and off, what a logged
   arrival queues, and where a tapped notification lands.

   Headless Chromium cannot reach a real push service and reports notification permission as
   denied, so permission and PushManager.subscribe are stood in for here. What is checked is
   everything this repository owns: what people are shown, what gets written, and to whom. */
import { chromium, devices } from "playwright";
import { startServer, routeCdn, CHROMIUM, report } from "./serve.mjs";
const { server, port: PORT } = await startServer();

const fails=[]; const chk=(c,m)=>{ if(!c) fails.push(m); };
const errs=[];
const browser=await chromium.launch({executablePath:CHROMIUM,args:["--no-sandbox"]});

const ME="p-jaren-eells", ANN="p-ann-lee", BOB="p-bob-ray";
const today=new Date(Date.now()-new Date().getTimezoneOffset()*60000).toISOString().slice(0,10);
const seed=()=>({
  people:{
    [ME]:{first:"Jaren",last:"Eells",email:"j@arctic.biz",nameNorm:"jaren eells",savedJobs:["25-0150","26-0147"],jobOrder:[],removedJobs:[]},
    [ANN]:{first:"Ann",last:"Lee",email:"a@arctic.biz",nameNorm:"ann lee",savedJobs:["25-0150"],jobOrder:[],removedJobs:[]},
    [BOB]:{first:"Bob",last:"Ray",email:"b@arctic.biz",nameNorm:"bob ray",savedJobs:["99-0001"],jobOrder:[],removedJobs:[]},
  },
  arrivals:{ a1:{dateReceived:today,jobNumber:"25-0150",jobName:"Riverside",description:"Old item",supplier:"Acme",seq:1},
             a2:{dateReceived:today,jobNumber:"26-0147",jobName:"Harbor",description:"Pump",supplier:"Acme",seq:2} },
  rentals:{},toolRentals:{},shares:{},webductOrders:{},config:{lastImport:{emailDateMs:1,importedAt:today}},
});

/* permission: "default" | "granted" | "denied" | null (leave Chromium's own answer alone) */
async function open({permission="default", url="/", ctxOpts={viewport:{width:1280,height:1000}}, hidden=false}={}){
  const ctx=await browser.newContext(ctxOpts);
  await routeCdn(ctx);
  const page=await ctx.newPage();
  page.on("pageerror",e=>errs.push("pageerror: "+e.message));
  page.on("console",m=>{const t=m.text();
    if(m.type()==="error" && !/net::ERR_|Failed to load resource/.test(t)) errs.push("console: "+t);});
  page.on("dialog",d=>d.accept().catch(()=>{}));
  await page.addInitScript(({s,permission,hidden})=>{
    window.__SEED=s;
    localStorage.setItem("er_user",JSON.stringify({first:"Jaren",last:"Eells",email:"j@arctic.biz",id:"p-jaren-eells"}));
    localStorage.setItem("tut_done","1");
    if(hidden) localStorage.setItem("er_push_hide","1");
    if(permission && window.Notification){
      let p=permission;
      Object.defineProperty(Notification,"permission",{get:()=>p,configurable:true});
      Notification.requestPermission=async()=>{ window.__ASKED=(window.__ASKED||0)+1; p="granted"; return p; };
      let sub=null;
      const fake={ endpoint:"https://web.push.apple.com/fake-1",
        toJSON(){ return {endpoint:this.endpoint,keys:{p256dh:"BNc_fake_p256dh",auth:"fake_auth"}}; },
        async unsubscribe(){ sub=null; window.__UNSUB=true; return true; } };
      PushManager.prototype.getSubscription=async function(){ return sub; };
      PushManager.prototype.subscribe=async function(){ sub=fake; return sub; };
    }
  },{s:seed(),permission,hidden});
  await page.goto(`http://localhost:${PORT}${url}`,{waitUntil:"networkidle"});
  await page.waitForTimeout(900);
  return { ctx, page };
}
const toJobs=page=>page.locator("nav.tabs .tab[data-view='jobs']").click().then(()=>page.waitForTimeout(400));
// The card fills in once the service worker answers, which is a beat after the page settles.
const cardText=async page=>{
  await page.waitForFunction(()=>document.getElementById("pushCard").innerText.trim()!=="",null,{timeout:8000}).catch(()=>{});
  return page.evaluate(()=>document.getElementById("pushCard").innerText.trim()); };
const writes=(page,coll,id)=>page.evaluate(([c,i])=>(window.__WRITES||[]).filter(w=>w.coll===c&&w.id===i).map(w=>w.data),[coll,id]);

/* ---- 1. the service worker is registered on every launch, whatever the card says ---- */
{
  const { ctx, page } = await open({permission:null});
  const reg=await page.evaluate(async()=>{ const r=await navigator.serviceWorker.getRegistration(); return r?new URL(r.active?.scriptURL||r.installing?.scriptURL||r.waiting?.scriptURL||"").pathname:""; });
  chk(reg.endsWith("/sw.js"), `service worker not registered: ${reg}`);
  // Start-up speed: the Excel and PDF libraries (about 1.3 MB of code, each one freezing the page
  // for a moment when it arrives) load the first time they're used, never with the page.
  const heavy=await page.evaluate(()=>performance.getEntriesByType("resource").map(e=>e.name).filter(n=>/xlsx|pdf\.min|jspdf|pdf-lib/.test(n)));
  chk(heavy.length===0, `big libraries loaded at start-up: ${heavy.join(", ")}`);
  const man=await page.evaluate(()=>document.querySelector('link[rel="manifest"]')?.getAttribute("href"));
  chk(man==="/Equipment-Received/manifest.webmanifest", `manifest link should be absolute: ${man}`);
  const mres=await page.evaluate(async()=>{ const r=await fetch("/Equipment-Received/manifest.webmanifest"); return [r.status,(await r.json()).icons.length]; });
  chk(mres[0]===200 && mres[1]>=3, `manifest not served with its icons: ${mres}`);
  // Chromium's own answer here is "denied": the card says how to unblock, never a dead button.
  await toJobs(page);
  const t=await cardText(page);
  const native=await page.evaluate(()=>Notification.permission);
  console.log("Chromium's own permission answer:", native);
  if(native==="denied") chk(/blocked/i.test(t) && !(await page.locator("#pushCard [data-push='on']").count()), `blocked state wrong: ${t}`);
  else chk(t!=="", `card blank with permission "${native}"`);
  await ctx.close();
}

/* ---- 2. turn on: one tap, permission asked from that tap, the device stored under this person ---- */
{
  const { ctx, page } = await open();
  await toJobs(page);
  const t=await cardText(page);
  chk(/Get a notification when something comes in on your jobs/.test(t), `ready card missing: ${t}`);
  chk(await page.evaluate(()=>!window.__ASKED), "permission was asked before anyone tapped");
  await page.locator("#pushCard [data-push='on']").click();
  await page.waitForTimeout(500);
  chk(await page.evaluate(()=>window.__ASKED===1), "tapping Turn on did not ask for permission");
  const w=await writes(page,"config","push-subs");
  const devs=w.length?w[w.length-1].subs?.[ME]:null;
  const rec=devs?Object.values(devs)[0]:null;
  chk(rec && rec.endpoint==="https://web.push.apple.com/fake-1" && rec.keys?.auth==="fake_auth" && rec.deviceId===Object.keys(devs)[0],
    `subscription not stored per person per device: ${JSON.stringify(w)}`);
  // next it asks what to be notified about, with "Just my jobs" already picked
  const ask=await cardText(page);
  chk(/What do you want to be notified about/.test(ask) && /Just my jobs/.test(ask) && /Everything/.test(ask), `scope question missing: ${ask}`);
  chk(await page.locator("#pushCard input[value='mine']").isChecked(), "Just my jobs is not the default");
  // pick Everything and save it on the person, so it follows them to every device
  await page.locator("#pushCard label.pc-opt", {hasText:"Everything"}).click();
  await page.locator("#pushCard [data-push='scope']").click();
  await page.waitForTimeout(400);
  const pw=await writes(page,"people",ME);
  chk(pw.some(d=>d.pushScope==="all"), `the choice was not saved on the person: ${JSON.stringify(pw)}`);
  const on=await cardText(page);
  chk(/on/.test(on) && /everything/i.test(on) && await page.locator("#pushCard [data-push='change']").count()===1, `on state wrong: ${on}`);
  // Change brings the choice back, now with Turn off. Back to just my jobs:
  await page.locator("#pushCard [data-push='change']").click();
  chk(await page.locator("#pushCard input[value='all']").isChecked(), "Change didn't show the current choice");
  await page.locator("#pushCard label.pc-opt", {hasText:"Just my jobs"}).click();
  await page.locator("#pushCard [data-push='scope']").click();
  await page.waitForTimeout(400);
  chk(/just my jobs/i.test(await cardText(page)), `switching back to just my jobs didn't stick: ${await cardText(page)}`);
  // and off again: this device only, written as null so the worker skips it
  await page.locator("#pushCard [data-push='change']").click();
  await page.locator("#pushCard [data-push='off']").click();
  await page.waitForTimeout(400);
  const w2=await writes(page,"config","push-subs");
  const last=w2[w2.length-1]?.subs?.[ME]||{};
  chk(Object.values(last).length===1 && Object.values(last)[0]===null, `turn off didn't null this device: ${JSON.stringify(last)}`);
  chk(await page.evaluate(()=>window.__UNSUB===true), "the browser subscription was not released");
  chk(/off/i.test(await cardText(page)) && await page.locator("#pushCard [data-push='on']").count()===1, `off state lost its way back on: ${await cardText(page)}`);
  await ctx.close();
}

/* ---- 2b. the same offer on the Arrivals tab, which is where most people start ---- */
{
  const { ctx, page } = await open();
  await page.waitForFunction(()=>document.getElementById("pushCardFeed").innerText.trim()!=="",null,{timeout:8000}).catch(()=>{});
  const t=await page.evaluate(()=>document.getElementById("pushCardFeed").innerText);
  chk(/Get a notification/.test(t) && await page.locator("#pushCardFeed [data-push='on']").isVisible(), `no offer on Arrivals: ${t}`);
  await page.locator("#pushCardFeed [data-push='on']").click();
  await page.waitForTimeout(500);
  chk(await page.locator("#pushCardFeed input[value='mine']").isChecked(), "Arrivals: no scope question after turning on");
  await page.locator("#pushCardFeed [data-push='scope']").click();
  await page.waitForTimeout(400);
  // once decided, the main tab is clean again
  chk((await page.evaluate(()=>document.getElementById("pushCardFeed").innerText.trim()))==="", "Arrivals still shows the card after it was set up");
  await ctx.close();
}
{
  const { ctx, page } = await open();
  await page.waitForFunction(()=>document.getElementById("pushCardFeed").innerText.trim()!=="",null,{timeout:8000}).catch(()=>{});
  await page.locator("#pushCardFeed [data-push='hide']").click();
  chk((await page.evaluate(()=>document.getElementById("pushCardFeed").innerText.trim()))==="", "Not now on Arrivals left something behind");
  await ctx.close();
}

/* ---- 3. Not now folds it away, but leaves a way back ---- */
{
  const { ctx, page } = await open();
  await toJobs(page);
  await page.locator("#pushCard [data-push='hide']").click();
  const t=await cardText(page);
  chk(/off/i.test(t) && await page.locator("#pushCard .push-card").count()===0, `Not now didn't fold the card: ${t}`);
  chk(await page.locator("#pushCard [data-push='on']").count()===1, "folded line has no Turn on");
  await ctx.close();
}

/* ---- 4. iPhone in Safari: the Home Screen steps, no button that cannot work ---- */
{
  const { ctx, page } = await open({ctxOpts:{...devices["iPhone 13"]}});
  await toJobs(page);
  const t=await cardText(page);
  chk(/Home Screen/.test(t) && /Share/.test(t), `iPhone steps missing: ${t}`);
  chk(await page.locator("#pushCard [data-push='on']").count()===0, "iPhone in Safari was offered a Turn on that cannot work");
  await page.screenshot({path:"/tmp/claude-0/s/925088861074/scratchpad/push-iphone.png"});
  await ctx.close();
}

/* ---- 5. logging an arrival queues one message for the others on that job, not for me ---- */
{
  const { ctx, page } = await open();
  await page.evaluate(()=>document.getElementById("btnLog").click());
  await page.waitForTimeout(400);
  await page.fill("#f_job","25-0150"); await page.fill("#f_jobname","Riverside"); await page.fill("#f_desc","Fire dampers");
  await page.evaluate(()=>document.getElementById("logSubmit").click());
  await page.waitForTimeout(600);
  const q=await writes(page,"config","push-outbox");
  const items=q.flatMap(d=>Object.values(d.pending||{}));
  chk(items.length===1, `expected one queued message, got ${items.length}: ${JSON.stringify(q)}`);
  const m=items[0]||{};
  chk(JSON.stringify(m.to)===JSON.stringify([ANN]), `wrong recipients (the logger must be left out, Bob isn't on the job): ${JSON.stringify(m.to)}`);
  chk(m.title==="25-0150 Riverside" && m.body==="New arrival: Fire dampers" && m.url==="?job=25-0150" && m.tag==="job-25-0150" && m.kind==="arrival",
    `wrong message: ${JSON.stringify(m)}`);
  // editing an existing arrival is not news
  await page.evaluate(()=>{ window.__WRITES=[]; });
  await ctx.close();
}

/* ---- 6. a tapped notification opens My Jobs on that job ---- */
{
  const { ctx, page } = await open({url:"/?job=26-0147"});
  await page.waitForTimeout(600);
  const st=await page.evaluate(()=>({ jobs:document.getElementById("view-jobs").classList.contains("active"),
    picked:document.querySelector(".mj-job.on,.mjp-row.on")?.dataset.mjpick||"", q:location.search }));
  chk(st.jobs, "?job= did not open My Jobs");
  chk(st.picked==="26-0147", `?job= did not pick the job: ${st.picked}`);
  chk(st.q==="", `?job= was left in the address bar (a reload would jump again): ${st.q}`);
  await ctx.close();
}

/* ---- 7. the summary notifications open the right tab ---- */
for(const [q,view] of [["?view=feed","feed"],["?view=jobs","jobs"]]){
  const { ctx, page } = await open({url:"/"+q});
  await page.waitForTimeout(400);
  chk(await page.evaluate(v=>document.getElementById("view-"+v).classList.contains("active"),view), `${q} did not open ${view}`);
  chk(await page.evaluate(()=>location.search)==="", `${q} was left in the address bar`);
  await ctx.close();
}

await browser.close(); server.close();
report("push", fails, errs);
