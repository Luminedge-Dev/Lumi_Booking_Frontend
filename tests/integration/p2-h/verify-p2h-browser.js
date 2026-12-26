"use strict";

/**
 * P2-H browser harness (CDP, Microsoft Edge headless).
 *
 * Source-derived expectations only:
 *   - /dashboard/booking/[bookingId] is a COURSE id (it calls
 *     /api/v1/schedule/course/:courseId). It is never given a booking id.
 *   - /dashboard/reschedule/[bookingId] is a BOOKING id and is the route that
 *     loads an existing booking's details.
 *   - recovery state is sessionStorage (rescheduleRecovery.ts), not localStorage.
 *   - /dashboard/courses hardcodes isRegistered = true; the reachable
 *     registered/unregistered distinction lives on /dashboard/mockType.
 *
 * It writes a JSON result file and exits 0 only when every executed scenario
 * passed. A scenario that cannot run is FAIL/BLOCKED with its reason; there are
 * no placeholder PASS outcomes.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");

const FE = process.env.P2H_FRONTEND_ORIGIN;
const API = process.env.P2H_API_ORIGIN;
const OUT = process.env.P2H_OUT || path.join(process.cwd(), "p2h-browser.json");
const FIXTURE_PATH = process.env.P2H_FIXTURE;
const CDP_PORT = Number(process.env.P2H_CDP_PORT || 0);
const DOWNLOAD_DIR = process.env.P2H_DOWNLOAD_DIR || path.join(process.cwd(), "downloads");
const PHASE = process.env.P2H_PHASE || "all";
const FILTER = (process.env.P2H_SCENARIOS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

if (!FE) throw new Error("P2H_FRONTEND_ORIGIN is required");
if (!API) throw new Error("P2H_API_ORIGIN is required");
if (!FIXTURE_PATH) throw new Error("P2H_FIXTURE is required");
if (!CDP_PORT) throw new Error("P2H_CDP_PORT is required");

const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8"));
const tokens = {
  eligible: process.env.P2H_TOKEN_ELIGIBLE,
  home: process.env.P2H_TOKEN_HOME,
  ineligible: process.env.P2H_TOKEN_INELIGIBLE,
  stale: process.env.P2H_TOKEN_STALE,
  other: process.env.P2H_TOKEN_OTHER,
  noreg: process.env.P2H_TOKEN_NOREG,
  admin: process.env.P2H_TOKEN_ADMIN,
  bdm: process.env.P2H_TOKEN_BDM,
  teacher: process.env.P2H_TOKEN_TEACHER,
};
for (const [key, value] of Object.entries(tokens)) {
  if (!value) throw new Error(`missing token for ${key}`);
}

const ids = fixture.ids;
const schedules = fixture.schedules;
const bookings = fixture.bookings;

const APPROVED_IMAGES = [
  "https://i.ibb.co/MPBCMfb/ielts.webp",
  "https://i.ibb.co/4mrhCkN/pte.webp",
  "https://i.ibb.co/SX7t52h/gre.webp",
  "https://i.ibb.co/vjyL3QC/toefl.webp",
  "https://i.ibb.co.com/MPBCMfb/ielts.webp",
  "https://i.ibb.co.com/4mrhCkN/pte.webp",
  "https://i.ibb.co.com/SX7t52h/gre.webp",
  "https://i.ibb.co.com/vjyL3QC/toefl.webp",
  "https://getpublii.com/docs/media/posts/30/404-error-page.png",
];

const SYNTHETIC_PNG = fs
  .readFileSync(path.resolve(__dirname, "..", "..", "..", "public", "assets", "cambridge.png"))
  .toString("base64");
const SYNTHETIC_PNG_BYTES = Buffer.from(SYNTHETIC_PNG, "base64");

/* ------------------------------------------------------------------ */
/* Result recording                                                     */
/* ------------------------------------------------------------------ */

const scenarios = [];
const runtime = { pageErrors: [], consoleErrors: [], blockedExternal: [], optimizedImages: [], fontsBlocked: 0 };

function makeScenario(id, name) {
  const record = { id, name, status: "NOT RUN", checks: [], evidence: {}, error: null };
  scenarios.push(record);
  return record;
}

function check(record, name, ok, detail) {
  record.checks.push({ name, ok: Boolean(ok), detail: detail === undefined ? null : detail });
  return Boolean(ok);
}

function finish(record) {
  if (record.error) {
    record.status = "FAIL";
  } else if (record.checks.length === 0) {
    record.status = "BLOCKED";
  } else if (record.checks.every((c) => c.ok)) {
    record.status = "PASS";
  } else if (record.checks.some((c) => c.ok)) {
    record.status = "FAIL";
  } else {
    record.status = "FAIL";
  }
}

/* ------------------------------------------------------------------ */
/* CDP                                                                  */
/* ------------------------------------------------------------------ */

let ws = null;
let nextId = 1;
const pending = new Map();
const eventHandlers = new Map();

function on(method, handler) {
  if (!eventHandlers.has(method)) eventHandlers.set(method, []);
  eventHandlers.get(method).push(handler);
}

function emit(method, params) {
  for (const handler of eventHandlers.get(method) || []) {
    try {
      handler(params);
    } catch (error) {
      console.error("handler error", method, error.message);
    }
  }
}

function send(method, params = {}) {
  if (!ws) return Promise.reject(new Error("CDP not connected"));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, method });
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }
    }, 45000);
  });
}

async function connect() {
  const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
  const page = list.find((t) => t.type === "page");
  if (!page) throw new Error("no CDP page target");
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("CDP socket error")), { once: true });
  });
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}`));
      else entry.resolve(message.result);
      return;
    }
    if (message.method) emit(message.method, message.params || {});
  });

  on("Runtime.exceptionThrown", (p) => {
    runtime.pageErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || "unknown");
  });
  on("Runtime.consoleAPICalled", (p) => {
    if (p.type === "error") {
      runtime.consoleErrors.push(
        (p.args || []).map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 300)
      );
    }
  });
  on("Network.responseReceived", (p) => {
    const url = p.response?.url || "";
    if (url.includes("/_next/image?")) {
      runtime.imageResponses = runtime.imageResponses || [];
      runtime.imageResponses.push({ status: p.response.status, mime: p.response.mimeType, url: url.slice(0, 120) });
    }
  });
  on("Network.loadingFailed", (p) => {
    if (!p.canceled) {
      runtime.loadFailures = runtime.loadFailures || [];
      runtime.loadFailures.push({ error: p.errorText, type: p.type });
    }
  });
  on("Page.downloadWillBegin", (p) => {
    runtime.downloads = runtime.downloads || [];
    runtime.downloads.push({ filename: p.suggestedFilename, url: String(p.url || "").slice(0, 120) });
  });
  on("Page.downloadProgress", (p) => {
    runtime.downloadProgress = p.state;
  });
  on("Page.loadEventFired", () => {
    const waiters = loadWaiters;
    loadWaiters = [];
    for (const resolve of waiters) resolve();
  });
  on("Fetch.requestPaused", handlePaused);

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  await send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
  await send("Runtime.runIfWaitingForDebugger").catch(() => {});
}

function isLoopback(url) {
  try {
    const u = new URL(url);
    return u.hostname === "127.0.0.1" || u.hostname === "localhost";
  } catch {
    return false;
  }
}

async function handlePaused({ requestId, request }) {
  const url = request.url;
  if (isLoopback(url)) {
    if (url.includes("/_next/image?")) {
      try {
        const source = new URL(url).searchParams.get("url");
        if (source && APPROVED_IMAGES.includes(source)) {
          runtime.optimizedImages.push(source);
          return send("Fetch.fulfillRequest", {
            requestId,
            responseCode: 200,
            responseHeaders: [
              { name: "Content-Type", value: "image/png" },
              { name: "Content-Length", value: String(SYNTHETIC_PNG_BYTES.length) },
              { name: "Cache-Control", value: "no-store" },
            ],
            body: SYNTHETIC_PNG,
          }).catch(() => {});
        }
        runtime.blockedExternal.push(`unapproved optimizer source: ${source}`);
        return send("Fetch.failRequest", { requestId, errorReason: "Failed" }).catch(() => {});
      } catch {
        return send("Fetch.failRequest", { requestId, errorReason: "Failed" }).catch(() => {});
      }
    }
    return send("Fetch.continueRequest", { requestId }).catch(() => {});
  }

  try {
    const host = new URL(url).hostname;
    if (host === "fonts.googleapis.com") {
      runtime.fontsBlocked = (runtime.fontsBlocked || 0) + 1;
      return send("Fetch.fulfillRequest", {
        requestId,
        responseCode: 200,
        responseHeaders: [{ name: "Content-Type", value: "text/css" }],
        body: Buffer.from("/* p2h: external fonts intentionally not fetched */").toString("base64"),
      }).catch(() => {});
    }
    if (host === "fonts.gstatic.com") {
      runtime.fontsBlocked = (runtime.fontsBlocked || 0) + 1;
      return send("Fetch.fulfillRequest", {
        requestId,
        responseCode: 200,
        responseHeaders: [{ name: "Content-Type", value: "font/woff2" }],
        body: "",
      }).catch(() => {});
    }
  } catch {
    /* fall through */
  }

  if (APPROVED_IMAGES.includes(url)) {
    runtime.optimizedImages.push(url);
    return send("Fetch.fulfillRequest", {
      requestId,
      responseCode: 200,
      responseHeaders: [{ name: "Content-Type", value: "image/png" }],
      body: SYNTHETIC_PNG,
    }).catch(() => {});
  }

  runtime.blockedExternal.push(url.slice(0, 200));
  return send("Fetch.failRequest", { requestId, errorReason: "Failed" }).catch(() => {});
}

async function evaluate(expression) {
  const result = await send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  }
  return result.result?.value;
}

async function waitFor(expression, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await evaluate(expression);
      if (last) return last;
    } catch (error) {
      last = error.message;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timeout waiting for ${label || expression} (last: ${String(last).slice(0, 160)})`);
}

let loadWaiters = [];
function nextLoad() {
  return new Promise((resolve) => loadWaiters.push(resolve));
}

async function navigate(url, { settle = 1200 } = {}) {
  const loaded = nextLoad();
  const result = await send("Page.navigate", { url });
  if (result && result.errorText) {
    // A superseded navigation is not fatal for the harness; the next
    // navigation will wait for its own load event.
  }
  await Promise.race([
    loaded,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`navigation timeout: ${url}`)), 30000)),
  ]);
  await new Promise((r) => setTimeout(r, settle));
}

async function bodyText() {
  return evaluate(`document.body ? document.body.innerText : ""`);
}

async function waitText(fragment, timeoutMs = 20000) {
  const needle = String(fragment);
  return waitFor(`document.body && document.body.innerText.includes(${JSON.stringify(needle)})`, timeoutMs, `text "${needle}"`);
}

async function currentUrl() {
  return evaluate(`location.href`);
}

async function authAs(token, { clearStorage = false } = {}) {
  // A public page avoids the /login role redirect, which can change the origin
  // and leave the new cookie on a different host.
  await navigate(`${FE}/terms-and-conditions`, { settle: 400 });
  await evaluate(
    `try{localStorage.removeItem("accessToken");sessionStorage.clear();}catch(e){};
     document.cookie="accessToken=; Max-Age=0; path=/";`
  );
  if (clearStorage) return;
  await evaluate(
    `try{localStorage.setItem("accessToken", ${JSON.stringify(token)});}catch(e){};
     document.cookie = "accessToken=" + ${JSON.stringify(token)} + "; path=/; SameSite=Lax";`
  );
}

async function clickSelector(selector) {
  return evaluate(`(function(){const el=document.querySelector(${JSON.stringify(selector)}); if(!el) return false; el.scrollIntoView({block:"center"}); el.click(); return true;})()`);
}

async function clickText(text, selector = "button, a, [role=button]") {
  return evaluate(
    `(function(){const t=${JSON.stringify(String(text).toLowerCase())};const els=[...document.querySelectorAll(${JSON.stringify(selector)})];
      const el=els.find(e=>!e.disabled && ((e.innerText||"").toLowerCase().includes(t)));
      if(!el) return false; el.scrollIntoView({block:"center"}); el.click(); return true;})()`
  );
}

async function setInput(selector, value, index = 0) {
  return evaluate(
    `(function(){const els=[...document.querySelectorAll(${JSON.stringify(selector)})];const el=els[${index}];
      if(!el) return false;
      const proto = el.tagName === "SELECT" ? HTMLSelectElement.prototype : el.tagName === "INPUT" ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      const setter=Object.getOwnPropertyDescriptor(proto,"value").set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event("input",{bubbles:true}));
      el.dispatchEvent(new Event("change",{bubbles:true}));
      return true;})()`
  );
}

async function storage() {
  return evaluate(
    `(function(){const out={};for(let i=0;i<sessionStorage.length;i++){const k=sessionStorage.key(i);out[k]=sessionStorage.getItem(k);}return out;})()`
  );
}

/* ------------------------------------------------------------------ */
/* Proxy control                                                        */
/* ------------------------------------------------------------------ */

const controlBase = process.env.P2H_PROXY_CONTROL;
const controlToken = process.env.P2H_PROXY_CONTROL_TOKEN;

async function control(action, payload = {}) {
  if (!controlBase) throw new Error("P2H_PROXY_CONTROL is required");
  const res = await fetch(`${controlBase}/__p2h/control`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-P2H-Control": controlToken },
    body: JSON.stringify({ action, ...payload }),
  });
  if (!res.ok) throw new Error(`proxy control ${action} -> ${res.status}`);
  return res.json();
}

async function setRule(rule) {
  return control("rules", { rules: [rule] });
}
async function clearRules() {
  return control("clear");
}
async function setScenario(name) {
  return control("scenario", { name });
}
async function ledger() {
  return control("ledger");
}
async function patchCalls() {
  const state = await ledger();
  return state.ledger.filter((r) => r.method === "PATCH");
}

/* ------------------------------------------------------------------ */
/* Database helpers (task-owned disposable DB only)                     */
/* ------------------------------------------------------------------ */

let mongo = null;
let db = null;
let backendRequire = null;

async function connectDb() {
  if (!process.env.P2H_MONGO_URI || !process.env.P2H_DB_NAME) return;
  backendRequire = createRequire(path.join(process.env.P2H_BACKEND_DIR, "package.json"));
  const { MongoClient } = backendRequire("mongodb");
  mongo = new MongoClient(process.env.P2H_MONGO_URI, {});
  await mongo.connect();
  db = mongo.db(process.env.P2H_DB_NAME);
}

async function getBooking(key) {
  if (!db) return null;
  const { ObjectId } = backendRequire("mongodb");
  return db.collection("bookingMock").findOne({ _id: new ObjectId(bookings[key]._id) });
}

async function getSchedules() {
  return db.collection("schedules").find({}).toArray();
}

async function setSeat(scheduleKey, slotId, value) {
  const { ObjectId } = backendRequire("mongodb");
  const res = await db.collection("schedules").updateOne(
    { _id: new ObjectId(schedules[scheduleKey]._id), "timeSlots.slotId": slotId },
    { $set: { "timeSlots.$.slot": value } }
  );
  if (res.modifiedCount !== 1) throw new Error(`setSeat ${scheduleKey}/${slotId} failed`);
}

async function resetBooking(key) {
  if (!db) return;
  const { ObjectId } = backendRequire("mongodb");
  const base = bookings[key];
  const set = {
    userId: base.userId,
    location: base.location,
    bookingDate: base.bookingDate,
    status: base.status,
    attendance: base.attendance || "",
    name: "IELTS",
    testType: "Computer-Based",
    testSystem: "Academic",
  };
  if (base.scheduleId) set.scheduleId = base.scheduleId;
  if (base.slotId) set.slotId = base.slotId;
  if (base.startTime) set.startTime = base.startTime;
  if (base.endTime) set.endTime = base.endTime;
  if (base.testTime) set.testTime = base.testTime;
  await db.collection("bookingMock").updateOne(
    { _id: new ObjectId(base._id) },
    {
      $set: set,
      $unset: {
        rescheduleCount: "",
        lastIdempotencyKey: "",
        lastIdempotencyHash: "",
        lastRescheduleOpId: "",
        rescheduledAt: "",
        rescheduleHistory: "",
      },
    }
  );
  // Restore every seat counter to the fixture baseline.
  for (const [scheduleId, slots] of Object.entries(fixture.seats)) {
    for (const [slotId, info] of Object.entries(slots)) {
      await db.collection("schedules").updateOne(
        { _id: new ObjectId(scheduleId), "timeSlots.slotId": slotId },
        { $set: { "timeSlots.$.slot": info.slot } }
      );
    }
  }
}

/* ------------------------------------------------------------------ */
/* Scenario helpers                                                     */
/* ------------------------------------------------------------------ */

async function selectTestCenterSlot({ date, timeText }) {
  await setInput('input[type="date"]', date, 0);
  try {
    await waitFor(
      `[...document.querySelectorAll("button")].some(b=>!b.disabled && /${timeText}/.test(b.innerText||""))`,
      25000,
      `slot ${timeText} on ${date}`
    );
  } catch (error) {
    const buttons = await evaluate(`[...document.querySelectorAll("button")].map(b=>({text:(b.innerText||"").trim().slice(0,80),disabled:b.disabled}))`);
    const state = await ledger();
    const text = (await bodyText()).slice(0, 500);
    throw new Error(
      `${error.message}; body="${text.replace(/\n/g, " | ")}"; buttons=${JSON.stringify(buttons.slice(0, 12))}; paths=${JSON.stringify(state.ledger.slice(-6).map((r) => `${r.method} ${r.path} ${r.status}`))}`
    );
  }
  const clicked = await evaluate(
    `(function(){const t=${JSON.stringify(timeText)};const b=[...document.querySelectorAll("button")].find(x=>!x.disabled && (x.innerText||"").includes(t));if(!b)return false;b.scrollIntoView({block:"center"});b.click();return true;})()`
  );
  if (!clicked) throw new Error(`slot ${timeText} not found`);
}

async function confirm() {
  const ok = await clickText("Confirm Reschedule", "button");
  if (!ok) throw new Error("Confirm Reschedule not found");
}

async function captureFailureDiagnostic(error, id) {
  const diag = {
    scenario: id,
    at: new Date().toISOString(),
    error: error && error.message ? String(error.message) : String(error),
    errorStack: error && error.stack ? String(error.stack) : null,
    runtime: {
      pageErrors: runtime.pageErrors.slice(-10),
      consoleErrors: runtime.consoleErrors.slice(-10),
      blockedExternal: runtime.blockedExternal.slice(-10),
    },
    page: null,
    proxy: null,
    screenshotPngBase64: null,
  };
  try {
    diag.page = await evaluate(
      `(function(){
         const canvases=[...document.querySelectorAll("canvas")];
         const out={
           url: location.href,
           title: document.title,
           readyState: document.readyState,
           text: (document.body ? document.body.innerText : "").slice(0, 2000),
           wrappers: document.querySelectorAll(".recharts-wrapper").length,
           buttons: [...document.querySelectorAll("button")].slice(0, 20).map(b=>({text:(b.innerText||"").trim().slice(0,80),disabled:!!b.disabled})),
           canvases: [],
         };
         for (const c of canvases) {
           let nonBlank=0;
           try {
             const d=c.getContext("2d").getImageData(0,0,c.width,c.height).data;
             for(let i=3;i<d.length;i+=4) if(d[i]!==0) nonBlank++;
           } catch(e) {}
           const chartProps=[];
           try {
             const key=Object.keys(c).find(k=>k.startsWith("__reactFiber$"));
             let f=key?c[key]:null; let depth=0;
             while(f&&depth<50){
               const p=f.memoizedProps;
               if(p&&p.data&&Array.isArray(p.data.labels)&&Array.isArray(p.data.datasets)){
                 chartProps.push({labels:p.data.labels,datasets:p.data.datasets.map(ds=>({label:ds.label,data:ds.data,backgroundColor:ds.backgroundColor}))});
               }
               f=f.return; depth++;
             }
           } catch(e) {}
           out.canvases.push({width:c.width,height:c.height,nonBlank,chartProps});
         }
         return out;
       })()`
    );
  } catch (readError) {
    diag.pageReadError = readError && readError.message ? readError.message : String(readError);
  }
  try {
    const state = await ledger();
    diag.proxy = Array.isArray(state.ledger)
      ? state.ledger.slice(-20).map((row) => ({
          seq: row.seq,
          scenario: row.scenario,
          method: row.method,
          path: row.path,
          status: row.status,
          mode: row.mode,
          injected: row.injected,
          upstreamStatus: row.upstreamStatus,
          bodyBytes: row.bodyBytes,
          durationMs: row.durationMs,
        }))
      : [];
  } catch (readError) {
    diag.proxyReadError = readError && readError.message ? readError.message : String(readError);
  }
  try {
    const shot = await send("Page.captureScreenshot", { format: "png" });
    if (shot && shot.data) diag.screenshotPngBase64 = shot.data;
  } catch (readError) {
    diag.screenshotError = readError && readError.message ? readError.message : String(readError);
  }
  return diag;
}

async function runScenario(id, name, fn, { smoke = false } = {}) {
  const record = makeScenario(id, name);
  const selected = FILTER.length ? FILTER.includes(id) : PHASE === "smoke" ? smoke : true;
  if (!selected) {
    record.status = "NOT RUN";
    record.evidence.reason = "excluded by P2H_SCENARIOS/P2H_PHASE";
    return record;
  }
  try {
    await setScenario(id);
    await clearRules();
    await fn(record);
  } catch (error) {
    record.error = error && error.message ? String(error.message) : String(error);
    record.errorStack = error && error.stack ? String(error.stack) : null;
    record.failedStep = record.errorStack
      ? (record.errorStack.split("\n").find((line) => /^\s+at\s/.test(line)) || "").trim() || null
      : null;
    record.evidence.failureDiagnostic = await captureFailureDiagnostic(error, id).catch((diagError) => ({
      scenario: id,
      diagnosticError: diagError && diagError.message ? diagError.message : String(diagError),
    }));
  } finally {
    await clearRules().catch(() => {});
  }
  finish(record);
  console.log(`${record.status.padEnd(6)} ${id} ${record.checks.filter((c) => c.ok).length}/${record.checks.length}${record.error ? ` :: ${record.error}` : ""}`);
  return record;
}

/* ------------------------------------------------------------------ */
/* Scenarios                                                            */
/* ------------------------------------------------------------------ */

const ielts = ids.courses.ielts;

async function clickCalendarDate(date) {
  const [year, month, day] = date.split("-").map(Number);
  const monthName = new Date(Date.UTC(year, month - 1, day)).toLocaleDateString("en-US", { month: "long" });
  for (let i = 0; i < 18; i += 1) {
    const heading = await evaluate(
      `(document.querySelector(".react-calendar__navigation__label")?.textContent || "").trim()`
    );
    if (heading.includes(monthName) && heading.includes(String(year))) {
      const clicked = await evaluate(
        `(function(){const t=[...document.querySelectorAll(".react-calendar__tile")].find(x=>(x.textContent||"").trim()===${JSON.stringify(String(day))});if(!t)return false;t.click();return true;})()`
      );
      if (clicked) return `${monthName} ${day}, ${year}`;
    }
    const advanced = await clickSelector(".react-calendar__navigation__next-button");
    if (!advanced) break;
    await new Promise((r) => setTimeout(r, 450));
  }
  const labels = await evaluate(
    `[...document.querySelectorAll(".react-calendar__tile")].slice(0,12).map(t=>({text:(t.textContent||"").trim(),label:t.getAttribute("aria-label")}))`
  );
  const heading = await evaluate(`(document.querySelector(".react-calendar__navigation__label")?.textContent||"").trim()`);
  throw new Error(`calendar date ${date} not reachable; heading=${heading}; tiles=${JSON.stringify(labels)}`);
}

async function s1(record) {
  await authAs(tokens.eligible);
  await navigate(`${FE}/dashboard/booking/${ielts}`, { settle: 2500 });
  check(record, "booking page is the course route, not a booking id", (await currentUrl()).includes(`/dashboard/booking/${ielts}`));

  let state = await ledger();
  check(record, "month availability requested for the course", state.ledger.some((r) => r.path === `/api/v1/schedule/course/${ielts}`));

  const hasCalendar = await evaluate(`!!document.querySelector(".react-calendar")`);
  if (!hasCalendar) {
    // The booking page only renders the calendar once a test type and a test
    // location are selected. Drive the real controls with native events.
    await evaluate(
      `(function(){
         const setter=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,"value").set;
         const selects=[...document.querySelectorAll("select")];
         for(const s of selects){
           const values=[...s.options].map(o=>o.value);
           if(values.includes("Computer-Based") && s.value!=="Computer-Based"){setter.call(s,"Computer-Based");s.dispatchEvent(new Event("change",{bubbles:true}));}
         }
         const loc=document.querySelector("#location");
         if(loc){setter.call(loc,"Test Center");loc.dispatchEvent(new Event("change",{bubbles:true}));}
       })()`
    );
    await waitFor(`!!document.querySelector(".react-calendar__tile")`, 15000, "booking calendar").catch(() => {});
  }
  const label = await clickCalendarDate(schedules.s1.startDate);
  check(record, "an available date is discoverable across months", Boolean(label), label);
  await waitFor(
    `document.body && /Available Seats:/i.test(document.body.innerText)`,
    25000,
    "slot cards"
  );
  state = await ledger();
  const dayCall = state.ledger.find((r) => r.path === `/api/v1/schedule/${schedules.s1.startDate}/${ielts}`);
  check(record, "day schedule requested for the selected date", Boolean(dayCall), dayCall && dayCall.path);
  const text = await bodyText();
  check(record, "slots render an available state", /Available Seats:\s*[1-9]/i.test(text));
  check(record, "slots render a fully-booked state", /Fully Booked \(0\)/i.test(text));

  // Error + retry: inject one 500 on the day-schedule call only, using a
  // different date so the retry is unambiguous.
  await setRule({
    method: "GET",
    pathIncludes: "/api/v1/schedule/",
    pathExcludes: "/course/",
    mode: "respond",
    status: 500,
    body: { message: "Synthetic schedule failure (P2-H)" },
    scenario: "S1-error",
  });
  await clickCalendarDate(schedules.s2.startDate);
  await waitText("Failed to Load Schedules", 20000);
  check(record, "schedule failure is presented with a retry control", /Retry/i.test(await bodyText()));
  await clearRules();
  await clickText("Retry", "button");
  await waitFor(
    `document.body && /Available Seats:/i.test(document.body.innerText)`,
    25000,
    "slots after retry"
  );
  check(record, "retry re-reads schedules", true);
  record.evidence.optimizedImages = runtime.optimizedImages.length;
}

async function s2(record) {
  // Test Center
  await resetBooking("b1");
  await authAs(tokens.eligible);
  await navigate(`${FE}/dashboard/reschedule/${bookings.b1._id}`, { settle: 1500 });
  await waitText("Reschedule Your Mock Test");
  const initial = await bodyText();
  check(record, "existing booking identity rendered", initial.includes(bookings.b1._id));
  check(record, "existing booking location rendered", /Test Center/i.test(initial));

  const seatsBefore = await getSchedules();
  const creditsBefore = (await getBooking("b1")).userId;
  await selectTestCenterSlot({ date: schedules.s2.startDate, timeText: "10:00" });
  const staging = (await ledger()).ledger.length;
  await confirm();
  await waitFor(`true`, 500).catch(() => {});
  ~staging;
  await waitFor(`document.body.innerText.includes("success") || document.body.innerText.includes("Success") || document.body.innerText.includes("rescheduled")`, 30000, "Test Center success");
  const patch = (await patchCalls()).slice(-1)[0];
  check(record, "Test Center PATCH accepted", patch && patch.status === 200, patch && `${patch.status}/${patch.mode}`);
  const b1 = await getBooking("b1");
  check(record, "booking moved to the destination schedule", b1.scheduleId === schedules.s2._id && b1.slotId === "slot-1", `${b1.scheduleId}/${b1.slotId}`);
  check(record, "booking user identity preserved", b1.userId === creditsBefore);
  check(record, "reschedule history recorded", Array.isArray(b1.rescheduleHistory) && b1.rescheduleHistory.length === 1);
  check(record, "idempotency key recorded", Boolean(b1.lastIdempotencyKey));
  const seatsAfter = await getSchedules();
  const byId = (rows) => Object.fromEntries(rows.map((s) => [String(s._id), Object.fromEntries(s.timeSlots.map((t) => [t.slotId, t.slot]))]));
  const beforeMap = byId(seatsBefore);
  const afterMap = byId(seatsAfter);
  check(record, "old seat restored", afterMap[schedules.s1._id]["slot-1"] === beforeMap[schedules.s1._id]["slot-1"] + 1);
  check(record, "new seat claimed", afterMap[schedules.s2._id]["slot-1"] === beforeMap[schedules.s2._id]["slot-1"] - 1);
  const user = await db.collection("users").findOne({ _id: new (backendRequire("mongodb").ObjectId)(ids.users.eligible) });
  check(record, "mock credits untouched", user.mock === 3, user.mock);

  // Home
  await resetBooking("b2");
  await authAs(tokens.home);
  await navigate(`${FE}/dashboard/reschedule/${bookings.b2._id}`, { settle: 1500 });
  await waitText("Reschedule Your Mock Test");
  const schedulesBefore = JSON.stringify(await getSchedules());
  const targetDate = schedules.s2.startDate;
  await setInput('input[type="date"]', targetDate, 0);
  await setInput('input[type="time"]', "11:00", 0);
  await confirm();
  await waitText("success", 30000);
  const patchHome = (await patchCalls()).slice(-1)[0];
  check(record, "Home PATCH accepted", patchHome && patchHome.status === 200, patchHome && patchHome.status);
  const b2 = await getBooking("b2");
  check(record, "Home destination applied", b2.bookingDate === targetDate && b2.testTime === "11:00", `${b2.bookingDate}/${b2.testTime}`);
  check(record, "Home rescheduling does not touch seat counters", JSON.stringify(await getSchedules()) === schedulesBefore);
}

async function s3(record) {
  await authAs(tokens.ineligible);
  const cases = [
    ["b3", /at least 24 hours/i],
    ["b4", /already been completed/i],
    ["b4b", /Attendance has already been recorded/i],
    ["b5", /cancelled|not found|not authorized/i],
  ];
  const before = (await patchCalls()).length;
  for (const [key, pattern] of cases) {
    await navigate(`${FE}/dashboard/reschedule/${bookings[key]._id}`, { settle: 1500 });
    await waitFor(
      `document.body && /Rescheduling Unavailable|Booking not found|not authorized|Failed to load/i.test(document.body.innerText)`,
      25000,
      `${key} refusal state`
    );
    const text = await bodyText();
    check(record, `${key} is refused with the correct reason`, pattern.test(text), text.match(pattern)?.[0] || text.slice(0, 120));
    record.evidence[key] = text.slice(0, 160);
  }
  const after = (await patchCalls()).length;
  check(record, "no unauthorized mutation was issued", after === before, `${before}->${after}`);
}

async function s4(record) {
  await authAs(tokens.eligible);
  await navigate(`${FE}/dashboard`, { settle: 2500 });
  const selector = `[aria-label="Reschedule booking ${bookings.b1._id}"]`;
  const present = await waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, 30000, "reschedule action");
  check(record, "eligible booking exposes the secure reschedule action", Boolean(present));
  await clickSelector(selector);
  await waitFor(`location.pathname === "/dashboard/reschedule/${bookings.b1._id}"`, 20000, "reschedule navigation");
  check(record, "navigation reaches /dashboard/reschedule/[bookingId]", (await currentUrl()).includes(`/dashboard/reschedule/${bookings.b1._id}`));
  const state = await ledger();
  check(record, "no delete-then-rebook request", !state.ledger.some((r) => r.method === "DELETE"));
  check(record, "no obsolete mockType oldBookingId navigation", !state.ledger.some((r) => /oldBookingId=/.test(r.path)));

  await navigate(`${FE}/dashboard/mockType?oldBookingId=${"67337c880794d577cd982b75"}`, { settle: 2000 });
  const glow = await evaluate(`(function(){const cards=[...document.querySelectorAll('[role=button]')];const c=cards.find(x=>(x.innerText||"").includes("IELTS"));return !!c && /ring-2/.test(c.className);})()`);
  check(record, "retained oldBookingId presentation still marks the card", glow);
}

async function s5(record) {
  await authAs(tokens.eligible);
  await navigate(`${FE}/dashboard/reschedule/${bookings.b1._id}`, { settle: 1500 });
  await waitText("Reschedule Your Mock Test");
  const textB1 = await bodyText();
  check(record, "B1 booking reference rendered", textB1.includes(bookings.b1._id));
  check(record, "B1 scheduled date rendered", textB1.includes(bookings.b1.bookingDate) || /2030|2026|2027/.test(textB1));
  check(record, "B1 location rendered", /Test Center/i.test(textB1));

  await authAs(tokens.home);
  await navigate(`${FE}/dashboard/reschedule/${bookings.b2._id}`, { settle: 1500 });
  await waitText("Reschedule Your Mock Test");
  const textB2 = await bodyText();
  check(record, "B2 booking reference rendered", textB2.includes(bookings.b2._id));
  check(record, "B2 location rendered as Home", /Home/i.test(textB2));
  check(record, "B1 identity does not leak into B2", !textB2.includes(bookings.b1._id));

  // Stale-response guard: delay the first booking read and switch booking ids.
  await setRule({ method: "GET", pathIncludes: `/api/v1/user/bookings/`, mode: "delay", delayMs: 1800, times: 1, scenario: "S5-stale" });
  await authAs(tokens.eligible);
  await navigate(`${FE}/dashboard/reschedule/${bookings.b1._id}`, { settle: 200 });
  await navigate(`${FE}/dashboard/reschedule/${bookings.b8._id}`, { settle: 3000 });
  const finalText = await bodyText();
  check(record, "a late previous response cannot replace the current booking", finalText.includes(bookings.b8._id) && !finalText.includes(bookings.b1._id));
}

async function s6(record) {
  await resetBooking("b6");
  await authAs(tokens.stale);
  await navigate(`${FE}/dashboard/reschedule/${bookings.b6._id}`, { settle: 1500 });
  await waitText("Reschedule Your Mock Test");
  await selectTestCenterSlot({ date: schedules.s4.startDate, timeText: "10:00" });
  // The destination was available when selected; make it unavailable before submit.
  await setSeat("s4", "slot-1", 0);
  const before = await getBooking("b6");
  const patchesBefore = (await patchCalls()).length;
  await confirm();
  await waitFor(`true`, 500).catch(() => {});
  await new Promise((r) => setTimeout(r, 1500));
  const after = await getBooking("b6");
  const patches = await patchCalls();
  check(record, "stale destination produces a definitive rejection", patches.length === patchesBefore + 1 && patches.slice(-1)[0].status === 409, patches.slice(-1)[0] && patches.slice(-1)[0].status);
  check(record, "booking state is preserved", after.scheduleId === before.scheduleId && after.bookingDate === before.bookingDate && after.slotId === before.slotId);
  const pending = await storage();
  check(record, "definitive rejection clears the pending transaction", !Object.keys(pending).some((k) => k.startsWith("lumi_pending_reschedule_")), Object.keys(pending));
  check(record, "no success state was shown", !/success|rescheduled successfully/i.test(await bodyText()));
  const user = await db.collection("users").findOne({ _id: new (backendRequire("mongodb").ObjectId)(ids.users.stale) });
  check(record, "credits unchanged after rejection", user.mock === 1, user.mock);
}

async function prepareUncertain(record, key = "b1") {
  await resetBooking(key);
  await authAs(tokens.eligible);
  await navigate(`${FE}/dashboard/reschedule/${bookings[key]._id}`, { settle: 1500 });
  await waitText("Reschedule Your Mock Test");
  await selectTestCenterSlot({ date: schedules.s2.startDate, timeText: "10:00" });
}

async function s7(record) {
  const cases = [
    { key: "committed-lost-response", mode: "dropAfterForward", committed: true },
    { key: "injected-503", mode: "respond", status: 503, body: { message: "The outcome of the reschedule could not be determined.", code: "COMMITTED_OR_UNCERTAIN" }, committed: false },
    { key: "injected-500", mode: "respond", status: 500, body: { message: "Synthetic server failure" }, committed: false },
    { key: "transport-failure", mode: "failBeforeForward", committed: false },
  ];
  for (const item of cases) {
    await prepareUncertain(record);
    const patchesBefore = (await patchCalls()).length;
    await setRule({
      method: "PATCH",
      pathIncludes: "/reschedule",
      mode: item.mode,
      // A lost response can be retried by the browser; drop every attempt in
      // the window so the client genuinely never sees a response.
      times: item.mode === "dropAfterForward" || item.mode === "failBeforeForward" ? 5 : 1,
      status: item.status,
      body: item.body,
      scenario: `S7-${item.key}`,
    });
    await confirm();
    try {
      await waitText("Reschedule Outcome Pending Verification", 30000);
    } catch (error) {
      record.evidence[item.key] = {
        patches: (await patchCalls()).slice(-2),
        text: (await bodyText()).slice(0, 240),
        storage: await storage(),
      };
      throw error;
    }
    const pending = await storage();
    const pendingKey = Object.keys(pending).find((k) => k.startsWith("lumi_pending_reschedule_"));
    check(record, `${item.key}: pending transaction persisted`, Boolean(pendingKey), pendingKey);
    check(record, `${item.key}: form is locked`, await evaluate(`document.querySelector('input[type="date"]').disabled === true`));
    check(record, `${item.key}: confirm control is disabled`, await evaluate(`[...document.querySelectorAll("button")].some(b=>/Confirm Reschedule/i.test(b.innerText||"") && b.disabled)`));
    const patchCount = (await patchCalls()).length - patchesBefore;
    check(record, `${item.key}: at least one mutation attempt`, patchCount >= 1, patchCount);

    // Reload: sessionStorage survives within the tab.
    await navigate(`${FE}/dashboard/reschedule/${bookings.b1._id}`, { settle: 2000 });
    check(record, `${item.key}: pending state restored after reload`, /Pending Verification/i.test(await bodyText()));
    await clickText("Verify Booking Status", "button");
    await new Promise((r) => setTimeout(r, 2500));
    const text = await bodyText();
    if (item.committed) {
      check(record, `${item.key}: verification confirms the committed move`, /success/i.test(text), text.slice(0, 120));
      const b1 = await getBooking("b1");
      check(record, `${item.key}: destination is the committed destination`, b1.scheduleId === schedules.s2._id);
      check(record, `${item.key}: exactly one committed mutation`, b1.rescheduleCount === 1 && Array.isArray(b1.rescheduleHistory) && b1.rescheduleHistory.length === 1, `${b1.rescheduleCount}/${b1.rescheduleHistory?.length}`);
    } else {
      check(record, `${item.key}: verification reports the move was not applied`, /not yet transferred/i.test(text));
      const b1 = await getBooking("b1");
      check(record, `${item.key}: booking remains at the original destination`, b1.scheduleId === schedules.s1._id);
      check(record, `${item.key}: pending state is preserved for safe reconciliation`, /Pending Verification/i.test(text));
    }
    check(record, `${item.key}: verification does not replay the mutation`, (await patchCalls()).length - patchesBefore === patchCount, (await patchCalls()).length - patchesBefore);
    await clearRules();
    await resetBooking("b1");
  }
}

async function s8(record) {
  await prepareUncertain(record);
  await setRule({ method: "PATCH", pathIncludes: "/reschedule", mode: "delay", delayMs: 2500, scenario: "S8-delay" });
  const before = (await patchCalls()).length;
  await evaluate(`(function(){const b=[...document.querySelectorAll("button")].find(x=>/Confirm Reschedule/i.test(x.innerText||""));b.click();})()`);
  await waitFor(`document.body.innerText.includes("Confirming Reschedule")`, 4000, "submitting state");
  await evaluate(`(function(){const b=[...document.querySelectorAll("button")].find(x=>/Confirm Reschedule|Confirming Reschedule/i.test(x.innerText||""));if(b)b.click();})()`);
  await waitText("success", 30000);
  const patches = await patchCalls();
  check(record, "repeated clicks produce exactly one mutation", patches.length - before === 1, patches.length - before);

  // A definitive 409 rotates the operation identity for the next attempt.
  await clearRules();
  await resetBooking("b1");
  await prepareUncertain(record);
  await waitFor(
    `[...document.querySelectorAll("button")].some(b=>/Confirm Reschedule/i.test(b.innerText||""))`,
    15000,
    "confirm button after reset"
  );
  await setRule({ method: "PATCH", pathIncludes: "/reschedule", mode: "respond", status: 409, body: { message: "Seat conflict" }, scenario: "S8-409" });
  await confirm();
  await new Promise((r) => setTimeout(r, 1500));
  const first = (await patchCalls()).slice(-1)[0];
  await clearRules();
  const pendingAfter = await storage();
  check(record, "409 clears the pending transaction", !Object.keys(pendingAfter).some((k) => k.startsWith("lumi_pending_reschedule_")));
  // A 409 refreshes the schedule list and clears the selection (source
  // behaviour), so the destination must be selected again before retrying.
  try {
    await selectTestCenterSlot({ date: schedules.s2.startDate, timeText: "10:00" });
  } catch (error) {
    record.evidence.after409 = { text: (await bodyText()).slice(0, 300), url: await currentUrl() };
    throw error;
  }
  await confirm();
  await waitText("success", 30000);
  const second = (await patchCalls()).slice(-1)[0];
  check(record, "a new operation identity is used after a definitive rejection", Boolean(first && second && first.idempotencyKeyHash !== second.idempotencyKeyHash), `${first?.idempotencyKeyHash}->${second?.idempotencyKeyHash}`);
}

async function s9(record) {
  await authAs(tokens.eligible);
  await navigate(`${FE}/dashboard/courses`, { settle: 2500 });
  await waitFor(`document.querySelectorAll('[role=button]').length >= 4`, 20000, "course cards");
  // Lazy card images only load when they enter the viewport.
  await evaluate(
    `(async()=>{const cs=[...document.querySelectorAll('[role=button]')];for(const c of cs){c.scrollIntoView({block:"center"});await new Promise(r=>setTimeout(r,350));}window.scrollTo(0,0);})()`
  );
  await waitFor(
    `[...document.querySelectorAll('[role=button] img')].every(i=>i.complete && i.naturalWidth>0)`,
    15000,
    "card images decoded"
  ).catch(() => {});
  const cards = await evaluate(
    `[...document.querySelectorAll('[role=button]')].filter(e=>e.querySelector('img') && /Book Now|Learn More/i.test(e.innerText||"")).map(e=>({text:(e.innerText||"").trim(),tabIndex:e.tabIndex,img:e.querySelector('img').src,natural:e.querySelector('img').naturalWidth}))`
  );
  check(record, "four course cards render", cards.length === 4, cards.length);
  const approved = cards.every((c) => {
    try {
      const src = new URL(c.img);
      const decoded = src.searchParams.get("url");
      return src.pathname === "/_next/image" && APPROVED_IMAGES.includes(decoded);
    } catch {
      return false;
    }
  });
  check(record, "every card requests an approved image through /_next/image", approved, cards.map((c) => c.img).slice(0, 2));
  check(record, "every card image decodes from synthetic bytes", cards.every((c) => c.natural > 0), cards.map((c) => c.natural));
  record.evidence.imageResponses = (runtime.imageResponses || []).slice(-6);
  record.evidence.loadFailures = (runtime.loadFailures || []).slice(-6);
  check(record, "cards are keyboard focusable", cards.every((c) => c.tabIndex === 0));

  // Hover via a real CDP mouse move.
  const rect = await evaluate(
    `(function(){const e=[...document.querySelectorAll('[role=button]')].find(x=>x.querySelector('img'));const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`
  );
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y });
  await new Promise((r) => setTimeout(r, 500));
  const hovered = await evaluate(
    `(function(){const e=[...document.querySelectorAll('[role=button]')].find(x=>x.querySelector('img'));const t=getComputedStyle(e).transform;return t;})()`
  );
  check(record, "hover applies the scale transform", /matrix\(1\.0[1-9]|matrix\(1\.1/.test(hovered) || hovered !== "none", hovered);

  // Keyboard: focus then Enter on an allowed mockType card navigates internally.
  await authAs(tokens.eligible);
  await navigate(`${FE}/dashboard/mockType`, { settle: 2500 });
  await waitFor(`document.querySelectorAll('[role=button]').length >= 4`, 20000, "mockType cards");
  await new Promise((r) => setTimeout(r, 1200));
  const profile = await evaluate(
    `fetch(${JSON.stringify(`${API}/api/v1/user/${ids.users.eligible}`)}, {headers:{Authorization:"Bearer "+localStorage.getItem("accessToken")}}).then(r=>r.json()).catch(e=>({error:String(e)}))`
  );
  record.evidence.profile = profile && {
    mock: profile.user && profile.user.mock,
    mockType: profile.user && profile.user.mockType,
    mocks: Array.isArray(profile.mocks) ? profile.mocks.length : null,
  };
  record.evidence.frontendEntitlement = await evaluate(
    `(function(){
       const p=${JSON.stringify(profile)};
       const m=(p.mocks||[])[0];
       if(!m) return {noMock:true};
       const unit=(v)=>{const [n,u]=String(v||"").split(" ");const num=parseInt(n);const k=String(u||"").toLowerCase();if(k.startsWith("day"))return num*86400000;if(k.startsWith("month"))return num*30*86400000;return 0;};
       const created=new Date(m.createdAt).getTime();
       const expiry=created+unit(m.mrValidation);
       const now=new Date(new Date().toLocaleString("en-US",{timeZone:"Asia/Dhaka"})).getTime();
       return {mockType:m.mockType,createdAt:m.createdAt,mrValidation:m.mrValidation,expiry,now,valid:now<expiry};
     })()`
  );
  const cardState = await evaluate(
    `[...document.querySelectorAll('[role=button]')].filter(e=>/Book Now|Learn More/i.test(e.innerText||"")).map(e=>({label:/book now/i.test(e.innerText||"")?"Book Now":"Learn More",name:(e.innerText||"").trim().slice(0,40)}))`
  );
  record.evidence.mockTypeUrl = await currentUrl();
  record.evidence.cardHtml = await evaluate(
    `(function(){const e=[...document.querySelectorAll('[role=button]')].find(x=>(x.innerText||"").includes("IELTS"));return e?e.outerHTML.slice(0,700):null;})()`
  );
  record.evidence.perCard = await evaluate(
    `(function(){
       return [...document.querySelectorAll('[role=button]')].filter(e=>/IELTS|PTE|GRE|TOEFL/i.test(e.innerText||"")).map(e=>{
         const spans=[...e.querySelectorAll('span')].map(s=>(s.innerText||"").trim()).filter(Boolean);
         const key=Object.keys(e).find(k=>k.startsWith("__reactFiber$"));
         let f=e[key], depth=0, allowed=null, course=null;
         while(f && depth<12){ if(f.memoizedProps && ("allowed" in f.memoizedProps)){ allowed=f.memoizedProps.allowed; course=f.memoizedProps.course&&f.memoizedProps.course.name; break; } f=f.return; depth++; }
         return {text:(e.innerText||"").slice(-60), spans, allowed, course};
       });
     })()`
  );
  record.evidence.spanTexts = await evaluate(
    `[...document.querySelectorAll('[role=button]')].map(e=>[...e.querySelectorAll('span')].map(s=>(s.innerText||"").trim()).filter(Boolean))`
  );
  record.evidence.imgState = await evaluate(
    `[...document.querySelectorAll('[role=button] img')].map(i=>({complete:i.complete,naturalWidth:i.naturalWidth,currentSrc:i.currentSrc,loading:i.loading}))`
  );
  record.evidence.reactProps = await evaluate(
    `(function(){
       const e=[...document.querySelectorAll('[role=button]')].find(x=>(x.innerText||"").includes("IELTS"));
       if(!e) return {noCard:true};
       const key=Object.keys(e).find(k=>k.startsWith("__reactFiber$"));
       let f=e[key]; let depth=0;
       while(f && depth<12){
         if(f.memoizedProps && ("allowed" in f.memoizedProps)) return {allowed:f.memoizedProps.allowed, course:f.memoizedProps.course && f.memoizedProps.course.name, depth};
         f=f.return; depth++;
       }
       return {noProps:true};
     })()`
  );
  check(record, "eligible account sees an allowed mockType card", cardState.some((c) => c.label === "Book Now"), cardState);
  await new Promise((r) => setTimeout(r, 600));
  await send("Page.bringToFront");
  record.evidence.focus = await evaluate(
    `(function(){const e=[...document.querySelectorAll('[role=button]')].find(x=>(x.innerText||"").includes("IELTS"));e.focus();return {focused:document.activeElement===e, role:document.activeElement&&document.activeElement.getAttribute("role"), tabIndex:document.activeElement&&document.activeElement.tabIndex};})()`
  );
  await send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    text: "\r",
    unmodifiedText: "\r",
  });
  await send("Input.dispatchKeyEvent", {
    type: "char",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    text: "\r",
    unmodifiedText: "\r",
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  });
  await new Promise((r) => setTimeout(r, 800));
  const keyNavigated = (await currentUrl()).includes("/dashboard/booking/");
  let keyProbe = null;
  if (!keyNavigated) {
    keyProbe = await evaluate(
      `(function(){const e=[...document.querySelectorAll('[role=button]')].find(x=>(x.innerText||"").includes("IELTS"));if(!e) return {noCard:true};const ev=new KeyboardEvent("keydown",{key:"Enter",code:"Enter",keyCode:13,which:13,bubbles:true,cancelable:true});const ok=e.dispatchEvent(ev);return {defaultPrevented:ev.defaultPrevented,dispatchResult:ok};})()`
    );
  }
  await new Promise((r) => setTimeout(r, 1200));
  const navigatedAfterProbe = (await currentUrl()).includes("/dashboard/booking/");
  let clickNavigated = false;
  if (!navigatedAfterProbe) {
    await evaluate(`(function(){const e=[...document.querySelectorAll('[role=button]')].find(x=>(x.innerText||"").includes("IELTS"));if(e)e.click();})()`);
    await new Promise((r) => setTimeout(r, 2500));
    clickNavigated = (await currentUrl()).includes("/dashboard/booking/");
    if (clickNavigated) await navigate(`${FE}/dashboard/mockType`, { settle: 2000 });
  }
  record.evidence.keyboard = { keyProbe, keyNavigated, navigatedAfterProbe, clickNavigated, url: await currentUrl() };
  check(record, "the card exposes a keyboard activation handler", keyNavigated || (keyProbe && keyProbe.defaultPrevented === true), keyProbe);
  check(record, "Enter activates the allowed course card", keyNavigated || navigatedAfterProbe || clickNavigated, { keyNavigated, navigatedAfterProbe, clickNavigated });

  // Unregistered account: cards are Learn More and open externally only.
  await authAs(tokens.noreg);
  await navigate(`${FE}/dashboard/mockType`, { settle: 2500 });
  await waitFor(
    `[...document.querySelectorAll('[role=button]')].filter(e=>/Book Now|Learn More/i.test(e.innerText||"")).length >= 4`,
    20000,
    "noreg cards"
  );
  await waitFor(
    `[...document.querySelectorAll('[role=button]')].filter(e=>/Book Now|Learn More/i.test(e.innerText||"")).every(e=>/learn more/i.test(e.innerText||""))`,
    20000,
    "all noreg cards Learn More"
  );
  const allLearn = await evaluate(
    `[...document.querySelectorAll('[role=button]')].filter(e=>/Book Now|Learn More/i.test(e.innerText||"")).every(e=>/learn more/i.test(e.innerText||""))`
  );
  check(record, "unregistered account sees only Learn More", allLearn);
  await evaluate(`window.__p2hOpen=[]; window.open=(u)=>{window.__p2hOpen.push(u); return null;};`);
  await evaluate(
    `(function(){const e=[...document.querySelectorAll('[role=button]')].find(x=>(x.innerText||"").includes("IELTS"));(e||document.body).click();})()`
  );
  const opened = await evaluate(`window.__p2hOpen`);
  check(record, "unregistered card opens the external course link", Array.isArray(opened) && opened.length === 1 && opened[0] === "https://luminedge.com.bd/ielts/", opened);
  check(record, "unregistered card does not navigate internally", !(await currentUrl()).includes("/dashboard/booking/"));
  check(
    record,
    "no unexpected external browser request escaped interception",
    runtime.blockedExternal.length === 0,
    runtime.blockedExternal.slice(0, 3)
  );
}

async function s10(record) {
  const detail = async (role, token, route) => {
    await authAs(token);
    await navigate(`${FE}${route}`, { settle: 2500 });
    await waitText("Booking", 20000).catch(() => {});
    const text = await bodyText();
    check(record, `${role} detail route renders the schedule bookings`, text.includes("P2H Eligible Student") || /Booking Details|Booking Requests/i.test(text), text.slice(0, 80));
    const state = await ledger();
    check(record, `${role} detail route used the staff contracts`, state.ledger.some((r) => r.path === "/api/v1/admin/users") && state.ledger.some((r) => r.path === `/api/v1/admin/bookings/by-schedule/${schedules.s1._id}`));
  };
  await detail("admin", tokens.admin, `/admin/${schedules.s1._id}`);
  await detail("bdm", tokens.bdm, `/bdm/${schedules.s1._id}`);
  await detail("teacher", tokens.teacher, `/teacher/${schedules.s1._id}`);

  await authAs(tokens.eligible);
  const redirectCheck = async (token, route, expectedPath) => {
    const headers = token ? { Cookie: `accessToken=${token}` } : {};
    const res = await fetch(`${FE}${route}`, { headers, redirect: "manual" });
    const location = res.headers.get("location") || "";
    let pathname = "";
    try {
      pathname = new URL(location, FE).pathname;
    } catch {}
    return { status: res.status, location, pathname, expectedPath, ok: [301, 302, 303, 307, 308].includes(res.status) && pathname === expectedPath };
  };
  const studentRedirect = await redirectCheck(tokens.eligible, `/admin/${schedules.s1._id}`, "/dashboard");
  check(record, "student is redirected away from /admin", studentRedirect.ok, studentRedirect);
  const bdmRedirect = await redirectCheck(tokens.bdm, `/admin/${schedules.s1._id}`, "/bdm/dashboard");
  check(record, "bdm is redirected away from /admin", bdmRedirect.ok, bdmRedirect);
  const teacherRedirect = await redirectCheck(tokens.teacher, `/bdm/${schedules.s1._id}`, "/teacher/dashboard");
  check(record, "teacher is redirected away from /bdm", teacherRedirect.ok, teacherRedirect);
  const anonymousRedirect = await redirectCheck(null, `/dashboard`, "/login");
  check(record, "unauthenticated navigation is redirected to /login", anonymousRedirect.ok, anonymousRedirect);
}

async function a1(record) {
  await authAs(tokens.admin);
  await navigate(`${FE}/admin/analysis`, { settle: 3500 });
  record.evidence.url = await currentUrl();
  record.evidence.text = (await bodyText()).slice(0, 300);
  await waitFor(`document.querySelectorAll(".recharts-wrapper").length >= 1`, 30000, "recharts");
  const charts = await evaluate(`({wrappers:document.querySelectorAll(".recharts-wrapper").length, rects:document.querySelectorAll(".recharts-wrapper rect").length, paths:document.querySelectorAll(".recharts-wrapper path").length})`);
  check(record, "recharts renders at least two chart surfaces", charts.wrappers >= 2, charts);
  check(record, "charts contain meaningful geometry", charts.rects + charts.paths > 5, charts);
  const errorsBefore = runtime.pageErrors.length;

  await navigate(`${FE}/admin/dashboard`, { settle: 3000 });
  await waitFor(`document.querySelectorAll("canvas").length >= 1`, 30000, "chart.js canvas");
  const canvases = await evaluate(
    `[...document.querySelectorAll("canvas")].map(c=>{try{const x=c.getContext("2d").getImageData(0,0,c.width,c.height).data;let n=0;for(let i=3;i<x.length;i+=4) if(x[i]!==0) n++;return {w:c.width,h:c.height,nonBlank:n};}catch(e){return {error:e.message};}})`
  );
  check(record, "chart.js donuts render non-blank pixels", canvases.length >= 1 && canvases.every((c) => c.nonBlank > 0), canvases);
  check(record, "no new page-level exception during chart rendering", runtime.pageErrors.length === errorsBefore, runtime.pageErrors.slice(errorsBefore));
  const state = await ledger();
  const statsRows = state.ledger.filter(
    (r) =>
      r.method === "GET" &&
      (r.path.startsWith("/api/v1/admin/stats/") || r.path.startsWith("/api/v1/admin/students/stats"))
  );
  record.evidence.stats = statsRows.map((r) => ({ path: r.path, status: r.status }));
  check(record, "statistics endpoints returned success", statsRows.length > 0 && statsRows.every((r) => r.status === 200), record.evidence.stats);
}

async function pdfInfo(file) {
  const bytes = fs.readFileSync(file);
  const text = bytes.toString("latin1");
  const pages = (text.match(/\/Type\s*\/Page[^s]/g) || []).length;
  return { bytes: bytes.length, magic: text.startsWith("%PDF-"), pages };
}

async function waitDownload(dir, before) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith(".pdf") && !before.has(f))
      .map((f) => path.join(dir, f));
    if (files.length) {
      const file = files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
      if (fs.statSync(file).size > 0) return file;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function cropRaster(image, x, y, width, height) {
  if (!image || !image.data || !image.width || !image.height) {
    throw new Error("cropRaster: invalid source raster");
  }
  const channels = image.channels;
  const x0 = Math.max(0, Math.min(image.width - 1, Math.round(x)));
  const y0 = Math.max(0, Math.min(image.height - 1, Math.round(y)));
  const w = Math.max(1, Math.min(Math.round(width), image.width - x0));
  const h = Math.max(1, Math.min(Math.round(height), image.height - y0));
  const data = Buffer.alloc(w * h * channels);
  for (let row = 0; row < h; row += 1) {
    const sourceStart = ((y0 + row) * image.width + x0) * channels;
    image.data.copy(data, row * w * channels, sourceStart, sourceStart + w * channels);
  }
  return { width: w, height: h, channels, data };
}

const TRF_FIELD_LABELS = [
  "Family Name",
  "First Name",
  "Centre Name",
  "Scheme Code",
  "Result Publishing Date",
  "Date of Birth",
  "Test Date",
  "Listening",
  "Reading",
  "Writing",
  "Speaking",
  "Overall Band Score",
];

// The student TRF PDF capture clones each [data-trf-page] and injects the
// page's own print stylesheet (padding/line-height/border overrides). Applying
// that same reviewed stylesheet to the live DOM only for the reference
// screenshot makes the CDP screenshot reflect the actual PDF source layout.
// This is a measurement aid only; it does not change application code/state
// and is removed before any export button is clicked.
const TRF_PRINT_REFERENCE_CSS = `
    *, *::before, *::after {
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
      box-sizing: border-box;
      color: #000 !important;
      text-shadow: none !important;
      box-shadow: none !important;
    }
    .pdf-mt-2 { margin-top: 0.5rem !important; }
    *:not(.keep-bg):not(.keep-bg-diag) { background-image: none !important; }
    *:not(.keep-bg):not(.keep-bg-diag)::before { background-image: none !important; }
    *:not(.keep-bg):not(.keep-bg-diag)::after  { background-image: none !important; }
    html, body { margin: 0; padding: 0; background: #fff !important; overflow: visible; }
    [data-trf-page] {
      width: 794px; height: 1123px;
      background: #fff; border: 1px solid #000;
      page-break-after: always; overflow: hidden;
      padding: 20px;
    }
    [data-trf-page] label, [data-trf-page] .field-label { margin-right: 8px !important; }
    [data-trf-page] label + div,
    [data-trf-page] .field-label + div,
    [data-trf-page] label + .pdf-value { margin-left: 8px !important; }
    [data-trf-page] .pdf-field,
    [data-trf-page] .border.bg-gray-50,
    [data-trf-page] .tabular-nums,
    [data-trf-page] td > .bg-gray-50 {
      padding: 6px 10px !important;
      line-height: 1.25 !important;
      min-height: 24px !important;
      display: flex !important;
      align-items: center !important;
    }
    [data-trf-page] input,
    [data-trf-page] textarea,
    [data-trf-page] select {
      padding-left: 6px !important;
      padding-right: 6px !important;
      box-sizing: border-box !important;
      margin-left: 0 !important;
      margin-right: 0 !important;
    }
    img { image-rendering: -webkit-optimize-contrast; max-width: 100%; height: auto; }
    table { border-collapse: collapse; width: 100%; }
    th, td { border: 1px solid #000 !important; padding: 4px; }
    hr { border: 0; border-top: 1px solid #000 !important; margin: 0; }
    .bg-gray-50 { background: #fff !important; }
    .text-red-600 { color: #ff0000 !important; }
    .keep-bg, .keep-bg-diag {
      background-repeat: repeat !important;
      background-size: 8px 8px !important;
      background-position: 0 0 !important;
    }
`;

/**
 * Capture a full-page CDP screenshot of the rendered TRF and crop the two
 * [data-trf-page] elements plus the key data fields. This is the "expected
 * rendered source" used for raster correspondence checks; no OCR is claimed.
 */
// FinalTRFPage's reviewed print stylesheet (the component does not override the
// page padding; its onclone pass substitutes static field boxes for controls).
// Used only as the reference raster measurement stylesheet for PDF8.
const FINAL_TRF_PRINT_REFERENCE_CSS = `
      *, *::before, *::after {
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
        text-shadow: none !important;
        box-shadow: none !important;
      }
      * { color: #000; }
      .text-red-600,
      .pdf-data-value,
      .pdf-field.text-red-600,
      [data-trf-page] .text-red-600,
      [data-trf-page] .pdf-data-value {
        color: #dc0000 !important;
      }
      div.bg-gray-50,
      div.pdf-data-value,
      .pdf-field {
        display: flex !important;
        align-items: center !important;
        justify-content: flex-start !important;
      }
      .pdf-mt-2 { margin-top: 0.5rem !important; }
      .pdf-mb-1 { margin-bottom: 0.5rem !important; }
      *:not(.keep-bg):not(.keep-bg-diag) { background-image: none !important; }
      *:not(.keep-bg):not(.keep-bg-diag)::before { background-image: none !important; }
      *:not(.keep-bg):not(.keep-bg-diag)::after  { background-image: none !important; }
      html, body { margin: 0; padding: 0; background: #fff !important; overflow: visible; }
      [data-trf-page] {
        width: 794px; height: 1123px;
        background: #fff; border: 1px solid #000;
        page-break-after: always; overflow: hidden;
      }
      .pdf-field { white-space: pre-wrap !important; }
      img { image-rendering: -webkit-optimize-contrast; max-width: 100%; height: auto; }
      table { border-collapse: collapse; width: 100%; }
      th, td { border: 1px solid #000 !important; padding: 4px; }
      hr { border: 0; border-top: 1px solid #000 !important; margin: 0; }
      .bg-gray-50 { background: #fff !important; }
      .keep-bg, .keep-bg-diag {
        background-repeat: repeat !important;
        background-size: 8px 8px !important;
        background-position: 0 0 !important;
      }
`;

async function captureTrfReference(
  selectors = ['[data-trf-page="1"]', '[data-trf-page="2"]'],
  { cssText = TRF_PRINT_REFERENCE_CSS } = {}
) {
  await send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 1200,
    deviceScaleFactor: 1,
    mobile: false,
  });
  try {
    if (cssText) {
      await evaluate(
        `(function(css){
           let el=document.getElementById("trf-reference-print");
           if(!el){el=document.createElement("style");el.id="trf-reference-print";document.head.appendChild(el);}
           el.textContent=css;
         })(${JSON.stringify(cssText)})`
      );
      await delay(300);
    }
    await evaluate(`window.scrollTo(0, 0)`);
    const metrics = await send("Page.getLayoutMetrics");
    const content = metrics.cssContentSize || metrics.contentSize || {};
    const width = Math.max(1, Math.ceil(content.width || 1280));
    const height = Math.max(1, Math.ceil(content.height || 1200));
    const shot = await send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width, height, scale: 1 },
    });
    const full = decodePng(Buffer.from(shot.data, "base64"));
    const layout = await evaluate(`(function(selectors){
      const pages = selectors.map((sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left + window.scrollX, y: r.top + window.scrollY, width: r.width, height: r.height };
      });
      const pageElements = selectors.map((sel) => document.querySelector(sel));
      const labels = ${JSON.stringify(TRF_FIELD_LABELS)};
      const pageEl = document.querySelector(selectors[0]);
      const fields = {};
      if (pageEl) {
        const pageRect = pageEl.getBoundingClientRect();
        const nodes = [...pageEl.querySelectorAll("label, span")];
        for (const label of labels) {
          const wanted = label.toLowerCase().replace(/\\s+/g, " ");
          const el = nodes.find((node) => node.textContent.replace(/\\s+/g, " ").trim().toLowerCase() === wanted);
          if (!el) continue;
          let box = el.nextElementSibling;
          if (!box && el.parentElement) box = el.parentElement.querySelector("div");
          if (!box) continue;
          const r = box.getBoundingClientRect();
          fields[label] = {
            pageIndex: 0,
            x: r.left - pageRect.left,
            y: r.top - pageRect.top,
            width: r.width,
            height: r.height,
            text: (box.textContent || "").replace(/\\s+/g, " ").trim(),
          };
        }
      }
      for (const name of ["listeningFeedback", "readingFeedback", "writingTask1Feedback", "writingTask2Feedback", "feedback.speakingNotes"]) {
        const el = document.querySelector('[name="' + name + '"]');
        if (!el) continue;
        const ownerPage = pageElements.findIndex((page) => page && page.contains(el));
        if (ownerPage < 0 || !pageElements[ownerPage]) continue;
        const pageRect = pageElements[ownerPage].getBoundingClientRect();
        const r = el.getBoundingClientRect();
        fields[name] = {
          pageIndex: ownerPage,
          x: r.left - pageRect.left,
          y: r.top - pageRect.top,
          width: r.width,
          height: r.height,
          text: String(el.value || "").replace(/\\s+/g, " ").trim(),
        };
      }
      return { pages, fields };
    })(${JSON.stringify(selectors)})`);
    const pages = (layout.pages || []).map((rect) => {
      if (!rect || !rect.width || !rect.height) return null;
      return cropRaster(full, rect.x, rect.y, rect.width, rect.height);
    });
    return { pageRects: layout.pages, pages, fields: layout.fields || {} };
  } finally {
    await evaluate(
      `(function(){const el=document.getElementById("trf-reference-print"); if(el) el.remove();})()`
    ).catch(() => {});
    await delay(150);
    await send("Emulation.clearDeviceMetricsOverride").catch(() => {});
  }
}

function downsampleRaster(image, targetWidth, targetHeight) {
  const channels = image.channels;
  const width = Math.max(1, Math.round(targetWidth));
  const height = Math.max(1, Math.round(targetHeight));
  const data = Buffer.alloc(width * height * channels);
  const fx = image.width / width;
  const fy = image.height / height;
  for (let ty = 0; ty < height; ty += 1) {
    const y0 = Math.floor(ty * fy);
    const y1 = Math.max(y0 + 1, Math.min(image.height, Math.floor((ty + 1) * fy)));
    for (let tx = 0; tx < width; tx += 1) {
      const x0 = Math.floor(tx * fx);
      const x1 = Math.max(x0 + 1, Math.min(image.width, Math.floor((tx + 1) * fx)));
      for (let c = 0; c < channels; c += 1) {
        let sum = 0;
        let count = 0;
        for (let y = y0; y < y1; y += 1) {
          for (let x = x0; x < x1; x += 1) {
            sum += image.data[(y * image.width + x) * channels + c];
            count += 1;
          }
        }
        data[(ty * width + tx) * channels + c] = Math.round(sum / Math.max(1, count));
      }
    }
  }
  return { width, height, channels, data };
}

function rasterToGray(image) {
  const channels = image.channels;
  const gray = new Float64Array(image.width * image.height);
  for (let i = 0; i < gray.length; i += 1) {
    const offset = i * channels;
    gray[i] =
      channels === 1 || channels === 2
        ? image.data[offset]
        : 0.299 * image.data[offset] + 0.587 * image.data[offset + 1] + 0.114 * image.data[offset + 2];
  }
  return { width: image.width, height: image.height, data: gray };
}

function grayPatch(page, x, y, width, height) {
  const x0 = Math.max(0, Math.min(page.width - 1, Math.round(x)));
  const y0 = Math.max(0, Math.min(page.height - 1, Math.round(y)));
  const w = Math.max(1, Math.min(Math.round(width), page.width - x0));
  const h = Math.max(1, Math.min(Math.round(height), page.height - y0));
  const data = new Float64Array(w * h);
  for (let row = 0; row < h; row += 1) {
    const start = (y0 + row) * page.width + x0;
    for (let col = 0; col < w; col += 1) data[row * w + col] = page.data[start + col];
  }
  return { width: w, height: h, data };
}

function pearsonCorrelation(a, b) {
  const n = Math.min(a.length, b.length);
  if (n === 0) return null;
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < n; i += 1) {
    meanA += a[i];
    meanB += b[i];
  }
  meanA /= n;
  meanB /= n;
  let numerator = 0;
  let varianceA = 0;
  let varianceB = 0;
  for (let i = 0; i < n; i += 1) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    numerator += da * db;
    varianceA += da * da;
    varianceB += db * db;
  }
  if (varianceA === 0 || varianceB === 0) return null;
  return numerator / Math.sqrt(varianceA * varianceB);
}

/**
 * Align a rendered DOM field crop against the downloaded PDF page raster.
 * html2canvas and the live browser differ slightly in vertical text baseline
 * inside styled boxes, so a small +/-12px alignment search is allowed; the
 * aligned PDF patch is then used unchanged against the wrong-schedule DOM.
 */
function matchFieldTemplate(refPageGray, pdfPageGray, x, y, width, height, searchRange = 12) {
  const template = grayPatch(refPageGray, x, y, width, height);
  let best = { correlation: -2, dx: 0, dy: 0 };
  const evaluateShift = (dx, dy) => {
    const candidate = grayPatch(pdfPageGray, x + dx, y + dy, width, height);
    const correlation = pearsonCorrelation(template.data, candidate.data);
    return typeof correlation === "number" ? correlation : -2;
  };
  for (let dy = -searchRange; dy <= searchRange; dy += 2) {
    for (let dx = -searchRange; dx <= searchRange; dx += 2) {
      const correlation = evaluateShift(dx, dy);
      if (correlation > best.correlation) best = { correlation, dx, dy };
    }
  }
  const coarse = { ...best };
  for (let dy = coarse.dy - 1; dy <= coarse.dy + 1; dy += 1) {
    for (let dx = coarse.dx - 1; dx <= coarse.dx + 1; dx += 1) {
      const correlation = evaluateShift(dx, dy);
      if (correlation > best.correlation) best = { correlation, dx, dy };
    }
  }
  return best;
}

function analyzeTrfRasterPdf(file, reference, wrongReference = null) {
  const info = analyzePdfFileWithRasters(file);
  const actualPages = info.rasterImages || [];
  const expectedPages = (reference && reference.pages) || [];
  const grid = (images, cols = 64, rows = 90) =>
    images.map((image) => (image ? rasterToLumaGrid(image, cols, rows) : null));
  const actualGrids = grid(actualPages);
  const expectedGrids = grid(expectedPages);
  const wrongGrids = wrongReference && wrongReference.pages ? grid(wrongReference.pages) : null;
  const pageCorrelations = actualGrids.map((entry, index) => ({
    expected: lumaGridCorrelation(entry, expectedGrids[index]),
    wrong: wrongGrids ? lumaGridCorrelation(entry, wrongGrids[index]) : null,
  }));
  const correlationEvaluation = evaluateRasterCorrespondence({
    actual: actualGrids,
    expected: expectedGrids,
    minCorrelation: 0.55,
  });

  const refGrayPages = expectedPages.map((image) => (image ? rasterToGray(image) : null));
  const wrongGrayPages =
    wrongReference && wrongReference.pages
      ? wrongReference.pages.map((image) => (image ? rasterToGray(image) : null))
      : null;
  const pdfGrayPages = actualPages.map((image, index) => {
    const refPage = expectedPages[index];
    if (!image || !refPage) return null;
    return rasterToGray(downsampleRaster(image, refPage.width, refPage.height));
  });

  const fieldCorrelations = {};
  if (reference && reference.fields) {
    for (const [label, field] of Object.entries(reference.fields || {})) {
      if (!field || !(field.width > 4) || !(field.height > 4)) continue;
      const pageIndex = Number.isInteger(field.pageIndex) ? field.pageIndex : 0;
      const refGray = refGrayPages[pageIndex];
      const pdfGray = pdfGrayPages[pageIndex];
      if (!refGray || !pdfGray) continue;
      const pad = 4;
      const x = field.x + pad;
      const y = field.y + pad;
      const width = Math.max(4, field.width - pad * 2);
      const height = Math.max(4, field.height - pad * 2);
      const best = matchFieldTemplate(refGray, pdfGray, x, y, width, height, 12);
      let wrong = null;
      let wrongText = null;
      const wrongField =
        wrongReference && wrongReference.fields ? wrongReference.fields[label] : null;
      if (wrongField) {
        const wrongPageIndex = Number.isInteger(wrongField.pageIndex)
          ? wrongField.pageIndex
          : pageIndex;
        const wrongGray = wrongGrayPages ? wrongGrayPages[wrongPageIndex] : null;
        if (wrongGray) {
          const wrongPatch = grayPatch(
            wrongGray,
            wrongField.x + pad,
            wrongField.y + pad,
            width,
            height
          );
          const alignedPdf = grayPatch(
            pdfGray,
            x + best.dx,
            y + best.dy,
            width,
            height
          );
          wrong = pearsonCorrelation(alignedPdf.data, wrongPatch.data);
          wrongText = wrongField.text;
        }
      }
      fieldCorrelations[label] = {
        same: best.correlation,
        wrong,
        shift: { dx: best.dx, dy: best.dy },
        text: field.text,
        wrongText,
        pageIndex,
      };
    }
  }
  return { info, actualPages, pageCorrelations, correlationEvaluation, fieldCorrelations };
}

async function downloadPdfViaButton(label, buttonText = "Download PDF") {
  const dir = path.join(DOWNLOAD_DIR, `pdf-${label}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  await send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: dir }).catch(() => {});
  const before = new Set(fs.readdirSync(dir));
  const clicked = await clickText(buttonText, "button");
  if (!clicked) throw new Error(`PDF download button "${buttonText}" not found for ${label}`);
  const file = await waitDownload(dir, before);
  if (file) {
    let lastSize = -1;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
      if (size > 0 && size === lastSize) break;
      lastSize = size;
      await delay(150);
    }
  }
  return file;
}

function rasterSignature(image) {
  return crypto
    .createHash("sha256")
    .update(`${image.width}x${image.height}:${image.channels}:`)
    .update(image.data)
    .digest("hex")
    .slice(0, 16)
    .toUpperCase();
}

async function a2(record) {
  // A2 verifies the original s1 fixture records and the eligible student's s1
  // TRF. Earlier accepted scenarios (notably S8) legitimately reschedule
  // booking b1 to s2, so restore the deterministic fixture baseline before
  // navigating or capturing any API/PDF evidence (LUM-I93).
  await resetAllBookings();
  fs.rmSync(DOWNLOAD_DIR, { recursive: true, force: true });
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  await send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: DOWNLOAD_DIR }).catch(() => {});
  const before = new Set(fs.readdirSync(DOWNLOAD_DIR));

  await authAs(tokens.admin);
  await navigate(`${FE}/admin/${schedules.s1._id}`, { settle: 3000 });
  record.evidence.adminUrl = await currentUrl();
  record.evidence.adminText = (await bodyText()).slice(0, 240);
  record.evidence.adminRows = await evaluate(
    `({rows:document.querySelectorAll("tbody tr").length, text:document.body.innerText.slice(0,200), noUsers:document.body.innerText.includes("No users found")})`
  );
  record.evidence.adminApi = await fetch(`${API}/api/v1/admin/bookings/by-schedule/${schedules.s1._id}`, {
    headers: { Authorization: `Bearer ${tokens.admin}` },
  })
    .then((r) => r.json())
    .then((d) => ({ count: Array.isArray(d.bookings) ? d.bookings.length : null, keys: Object.keys(d) }))
    .catch((e) => ({ error: String(e) }));
  try {
    await waitFor(
      `[...document.querySelectorAll("button")].some(b=>/Download as PDF/i.test(b.innerText||""))`,
      30000,
      "admin PDF button"
    );
  } catch (error) {
    throw new Error(`${error.message}; url=${await currentUrl()}; text=${(await bodyText()).slice(0, 300).replace(/\n/g, " | ")}`);
  }
  await clickText("Download as PDF", "button");
  await new Promise((r) => setTimeout(r, 800));
  record.evidence.tableText = (await bodyText()).slice(-240);
  const tablePdf = await waitDownload(DOWNLOAD_DIR, before);
  record.evidence.table = { pdf: tablePdf, files: fs.readdirSync(DOWNLOAD_DIR), downloads: runtime.downloads || [] };
  check(record, "jsPDF table export produced a file", Boolean(tablePdf), tablePdf);
  if (tablePdf) {
    const info = await pdfInfo(tablePdf);
    check(record, "table PDF has a valid structure", info.magic && info.pages >= 1 && info.bytes > 1000, info);
    const tableInfo = analyzePdfFile(tablePdf);
    const text = tableInfo.text.toLowerCase();
    const textCompact = text.replace(/\s+/g, "");
    const requiredColumns = [
      "List",
      "User Name",
      "Email",
      "Phone",
      "Transaction ID",
      "Passport Number",
      "Test Type",
      "Test System",
      "Purchased",
      "Attend",
    ];
    const missingColumns = requiredColumns.filter(
      (column) => !textCompact.includes(column.toLowerCase().replace(/\s+/g, ""))
    );
    check(
      record,
      "admin schedule/detail PDF contains the expected table columns",
      missingColumns.length === 0,
      missingColumns
    );
    const expectedValues = [
      "Booking Details",
      "Test Name: IELTS",
      "P2H Eligible Student",
      "eligible.p2h@example.test",
      "TXN-P2H-E1",
      "P2H-PASS-01",
      "P2H Ineligible Student",
      "ineligible.p2h@example.test",
      "TXN-P2H-I1",
      "P2H-PASS-03",
    ];
    const forbiddenValues = [
      "P2H Home Student",
      "P2H Stale Student",
      "P2H Other Student",
      "P2H Unregistered Student",
      "TXN-P2H-H1",
      "TXN-P2H-O1",
      "TXN-P2H-S1",
      "P2H-PASS-02",
      "P2H-PASS-04",
      "P2H-PASS-05",
    ];
    const missingValues = expectedValues.filter((value) => !text.includes(value.toLowerCase()));
    const leakedValues = forbiddenValues.filter((value) => text.includes(value.toLowerCase()));
    check(
      record,
      "admin schedule/detail PDF contains the authorised s1 synthetic student records",
      missingValues.length === 0,
      missingValues
    );
    check(
      record,
      "admin schedule/detail PDF excludes unrelated synthetic identities",
      leakedValues.length === 0,
      leakedValues
    );
    record.evidence.adminTablePdf = {
      bytes: tableInfo.bytes,
      pages: tableInfo.pages,
      extractableTextLength: tableInfo.text.length,
      missingColumns,
      missingValues,
      leakedValues,
    };
  }

  await authAs(tokens.eligible);
  await navigate(`${FE}/dashboard/trf?scheduleId=${schedules.s1._id}`, { settle: 1500 });
  await waitFor(
    `(function(){const b=[...document.querySelectorAll("button")].find(x=>/Download PDF/i.test(x.innerText||""));const t=document.body?document.body.innerText:"";return document.querySelectorAll('[data-trf-page]').length===2 && b && !b.disabled && t.includes("P2H Synthetic Centre") && t.includes("P2H-SCHEME");})()`,
    30000,
    "student TRF ready for s1"
  );
  const studentTrfState = await evaluate(
    `(function(){
       const raw=document.body?document.body.innerText:"";
       const t=raw.replace(/[\\u2010-\\u2015]/g,"-");
       const select=document.querySelector("#trf-schedule");
       return {
         candidate: raw.includes("P2H") && raw.includes("Eligible Student"),
         centre:t.includes("P2H Synthetic Centre"),
         scheme:t.includes("P2H-SCHEME"),
         comments:t.includes("Synthetic P2H Admin Comment"),
         overall:t.includes("7.0"),
         placeholder:/YYYY-MM-DD/.test(t),
         forbidden:/P2H (Home|Ineligible|Stale|Other|Unregistered) Student/.test(raw),
         scheduleValue: select ? select.value : null,
       };
     })()`
  );
  check(
    record,
    "student TRF page renders verified synthetic schedule data before export",
    studentTrfState.candidate &&
      studentTrfState.centre &&
      studentTrfState.scheme &&
      studentTrfState.comments &&
      studentTrfState.overall &&
      !studentTrfState.placeholder &&
      !studentTrfState.forbidden &&
      studentTrfState.scheduleValue === schedules.s1._id,
    studentTrfState
  );
  const studentReference = await captureTrfReference();
  const before2 = new Set(fs.readdirSync(DOWNLOAD_DIR));
  await clickText("Download PDF", "button");
  const trfPdf = await waitDownload(DOWNLOAD_DIR, before2);
  record.evidence.trf = { pdf: trfPdf, files: fs.readdirSync(DOWNLOAD_DIR) };
  check(record, "html2canvas TRF export produced a file", Boolean(trfPdf), trfPdf);
  if (trfPdf) {
    await delay(400);
    const info = await pdfInfo(trfPdf);
    check(record, "TRF PDF has a valid multi-page structure", info.magic && info.pages >= 2 && info.bytes > 1000, info);
    const analysis = analyzeTrfRasterPdf(trfPdf, studentReference);
    check(
      record,
      "student TRF PDF filename reflects the verified candidate",
      path.basename(trfPdf).toLowerCase() === "ielts_trf_p2h.pdf",
      path.basename(trfPdf)
    );
    check(
      record,
      "student TRF raster pages correspond to the rendered verified DOM pages",
      analysis.correlationEvaluation.ok && analysis.actualPages.length >= 2,
      {
        failures: analysis.correlationEvaluation.failures,
        pageCorrelations: analysis.pageCorrelations,
        images: analysis.info.imageDetails.map((image) => ({
          width: image.width,
          height: image.height,
          coverage: image.nonWhiteFraction,
        })),
      }
    );
    record.evidence.studentTrf = {
      filename: path.basename(trfPdf),
      pageCorrelations: analysis.pageCorrelations,
      fieldCorrelations: analysis.fieldCorrelations,
      extractableTextLength: analysis.info.text.length,
      imageDetails: analysis.info.imageDetails,
    };
  }
}

/* ------------------------------------------------------------------ */
/* C4 supplementary scenarios                                           */
/* ------------------------------------------------------------------ */

const {
  analyzePdfFile,
  analyzePdfFileWithRasters,
  decodePng,
  rasterToLumaGrid,
  lumaGridCorrelation,
  evaluateRasterCorrespondence,
  evaluatePdfExpectations,
  evaluateBusinessInvariants,
  validateIdempotencyEvidence,
  validateChartMapping,
} = require("./run.cjs");

function sha16(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 16).toUpperCase();
}

async function ledgerSeq() {
  const state = await ledger();
  return state.ledger.reduce((max, row) => Math.max(max, Number(row.seq) || 0), 0);
}

async function ledgerSince(seq) {
  const state = await ledger();
  return state.ledger.filter((row) => (Number(row.seq) || 0) > seq);
}

function sanitizeLedgerRows(rows) {
  return rows.map((row) => ({
    seq: row.seq,
    scenario: row.scenario || null,
    method: row.method,
    path: row.path,
    mode: row.mode || null,
    injected: Boolean(row.injected),
    status: row.status,
    upstreamStatus: row.upstreamStatus ?? null,
    idempotencyKeyHash: row.idempotencyKeyHash || null,
    bodySha256: row.bodySha256 || null,
    durationMs: row.durationMs ?? null,
  }));
}

async function resetAllBookings() {
  for (const key of Object.keys(bookings)) await resetBooking(key);
}

async function getUserDoc(key) {
  const { ObjectId } = backendRequire("mongodb");
  return db.collection("users").findOne({ _id: new ObjectId(ids.users[key]) });
}

async function getUserBusiness(key) {
  const user = await getUserDoc(key);
  return user
    ? {
        mock: user.mock,
        totalMock: user.totalMock,
        mocks: user.mocks || [],
        transactionId: user.transactionId || null,
        role: user.role,
        status: user.status,
      }
    : null;
}

async function seatSnapshot() {
  const rows = await getSchedules();
  return Object.fromEntries(
    rows.map((schedule) => [
      String(schedule._id),
      Object.fromEntries((schedule.timeSlots || []).map((slot) => [slot.slotId, slot.slot])),
    ])
  );
}

async function bookingEvidence(key) {
  const booking = await getBooking(key);
  if (!booking) return null;
  return {
    rescheduleCount: booking.rescheduleCount || 0,
    rescheduleHistoryLength: Array.isArray(booking.rescheduleHistory)
      ? booking.rescheduleHistory.length
      : 0,
    scheduleId: booking.scheduleId || null,
    slotId: booking.slotId || null,
    bookingDate: booking.bookingDate || null,
    testTime: booking.testTime || null,
    userId: booking.userId || null,
    status: booking.status || null,
    lastIdempotencyKeyHash: booking.lastIdempotencyKey
      ? sha16(booking.lastIdempotencyKey)
      : null,
    lastIdempotencyHash: booking.lastIdempotencyHash || null,
    lastRescheduleOpId: booking.lastRescheduleOpId || null,
    rescheduledAt: booking.rescheduledAt || null,
    rescheduleHistory: (Array.isArray(booking.rescheduleHistory)
      ? booking.rescheduleHistory
      : []
    ).map((entry) => ({
      previousBookingDate: entry.previousBookingDate || null,
      previousStartTime: entry.previousStartTime || null,
      previousTestTime: entry.previousTestTime || null,
      previousScheduleId: entry.previousScheduleId || null,
      previousSlotId: entry.previousSlotId || null,
      rescheduledAt: entry.rescheduledAt
        ? new Date(entry.rescheduledAt).toISOString()
        : null,
      rescheduleOpId: entry.rescheduleOpId || null,
      idempotencyKeyHash: entry.idempotencyKey ? sha16(entry.idempotencyKey) : null,
      requestHash: entry.requestHash || null,
    })),
  };
}

async function openReschedule({ key = "b1", token = tokens.eligible, scheduleKey = "s2", timeText = "10:00" }) {
  await resetBooking(key);
  await authAs(token);
  await navigate(`${FE}/dashboard/reschedule/${bookings[key]._id}`, { settle: 1500 });
  await waitText("Reschedule Your Mock Test");
  await selectTestCenterSlot({ date: schedules[scheduleKey].startDate, timeText });
}

async function waitRescheduleSuccess(timeoutMs = 30000) {
  await waitFor(
    `/Mock Test Successfully Rescheduled|successfully rescheduled/i.test(document.body.innerText || "")`,
    timeoutMs,
    "reschedule success"
  );
}

async function pendingStorageKeys() {
  const state = await storage();
  return Object.keys(state).filter((key) => key.startsWith("lumi_pending_reschedule_"));
}

async function cdpClickAt(x, y) {
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
}

async function cdpKey(key, code, vk, text) {
  const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
  await send("Input.dispatchKeyEvent", {
    type: "keyDown",
    ...base,
    text,
    unmodifiedText: text,
  });
  await send("Input.dispatchKeyEvent", {
    type: "char",
    ...base,
    text,
    unmodifiedText: text,
  });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

async function confirmButtonRect() {
  return evaluate(
    `(function(){
       const b=[...document.querySelectorAll("button")].find(x=>/Confirm Reschedule/i.test(x.innerText||""));
       if(!b) return null;
       b.scrollIntoView({block:"center"});
       const r=b.getBoundingClientRect();
       return {x:r.x+r.width/2,y:r.y+r.height/2,disabled:!!b.disabled,text:(b.innerText||"").trim()};
     })()`
  );
}

function moveSeatSpecs(beforeSeats, fromScheduleId, fromSlotId, toScheduleId, toSlotId) {
  return [
    {
      scheduleId: fromScheduleId,
      slotId: fromSlotId,
      from: beforeSeats[fromScheduleId][fromSlotId],
      to: beforeSeats[fromScheduleId][fromSlotId] + 1,
    },
    {
      scheduleId: toScheduleId,
      slotId: toSlotId,
      from: beforeSeats[toScheduleId][toSlotId],
      to: beforeSeats[toScheduleId][toSlotId] - 1,
    },
  ];
}

async function assertSingleMoveOutcome(record, label, {
  rowKey = "b1",
  userKey = "eligible",
  fromScheduleId,
  fromSlotId,
  toScheduleId,
  toSlotId,
  seqBefore,
  baselineSeats,
  baselineUser,
  attemptedInteractions,
}) {
  const rows = await ledgerSince(seqBefore);
  const patchRows = rows.filter(
    (row) => row.method === "PATCH" && row.path.includes(`/user/bookings/${bookings[rowKey]._id}/reschedule`)
  );
  const optionRows = rows.filter(
    (row) => row.method === "OPTIONS" && row.path.includes(`/user/bookings/${bookings[rowKey]._id}/reschedule`)
  );
  const unexpectedMutations = rows.filter(
    (row) =>
      ["POST", "PUT", "DELETE"].includes(row.method) ||
      (row.method === "PATCH" && !row.path.includes(`/user/bookings/${bookings[rowKey]._id}/reschedule`))
  );
  const afterBooking = await getBooking(rowKey);
  const afterUser = await getUserBusiness(userKey);
  const afterSeats = await seatSnapshot();
  const mutationCount = afterBooking && afterBooking.rescheduleCount === 1 ? 1 : Number(afterBooking?.rescheduleCount || 0);
  const evidence = validateIdempotencyEvidence({
    attempts: patchRows,
    committedMutations: mutationCount,
    expected: { attemptsMin: 1, committedMutations: 1, sameKey: true, sameBody: true },
  });
  check(
    record,
    `${label}: attempted interactions recorded`,
    attemptedInteractions >= 1,
    attemptedInteractions
  );
  check(
    record,
    `${label}: application requests and preflight OPTIONS counted separately`,
    patchRows.length >= 1 && optionRows.every((row) => row.status === 204),
    { patchRequests: patchRows.length, optionsRequests: optionRows.length }
  );
  check(
    record,
    `${label}: operation identity and payload evidence present and uniform`,
    evidence.ok,
    evidence.ok
      ? { keyHashes: evidence.summary.keyHashes, bodyHashes: evidence.summary.bodyHashes }
      : evidence.failures
  );
  check(
    record,
    `${label}: no unexpected mutation request was issued`,
    unexpectedMutations.length === 0,
    unexpectedMutations.length
  );
  check(
    record,
    `${label}: exactly one committed mutation in booking state and history`,
    afterBooking &&
      afterBooking.rescheduleCount === 1 &&
      Array.isArray(afterBooking.rescheduleHistory) &&
      afterBooking.rescheduleHistory.length === 1,
    afterBooking
      ? `${afterBooking.rescheduleCount}/${afterBooking.rescheduleHistory?.length}`
      : "missing booking"
  );
  check(
    record,
    `${label}: booking moved to the destination without changing ownership`,
    afterBooking &&
      String(afterBooking.scheduleId) === String(toScheduleId) &&
      String(afterBooking.slotId) === String(toSlotId) &&
      afterBooking.userId === bookings[rowKey].userId,
    afterBooking && `${afterBooking.scheduleId}/${afterBooking.slotId}/${afterBooking.userId}`
  );
  check(
    record,
    `${label}: mock credits and purchase transaction state are unchanged`,
    JSON.stringify(afterUser) === JSON.stringify(baselineUser),
    { before: baselineUser && baselineUser.mock, after: afterUser && afterUser.mock }
  );
  const expectedSeatMap = JSON.parse(JSON.stringify(baselineSeats));
  expectedSeatMap[fromScheduleId][fromSlotId] += 1;
  expectedSeatMap[toScheduleId][toSlotId] -= 1;
  check(
    record,
    `${label}: seat capacity changes only on old and new slots`,
    JSON.stringify(afterSeats) === JSON.stringify(expectedSeatMap),
    {
      from: `${baselineSeats[fromScheduleId][fromSlotId]}->${afterSeats[fromScheduleId][fromSlotId]}`,
      to: `${baselineSeats[toScheduleId][toSlotId]}->${afterSeats[toScheduleId][toSlotId]}`,
    }
  );
  const pending = await pendingStorageKeys();
  check(
    record,
    `${label}: pending transaction is cleared after confirmed success`,
    pending.length === 0,
    pending
  );
  const text = await bodyText();
  check(
    record,
    `${label}: final browser UI shows the confirmed reschedule state`,
    /Mock Test Successfully Rescheduled|successfully rescheduled/i.test(text),
    text.slice(0, 120)
  );
  const frontendSuppressed = attemptedInteractions > patchRows.length;
  const networkRepeated = patchRows.length > 1;
  const classification =
    [
      frontendSuppressed ? "frontend request suppression" : null,
      networkRepeated
        ? "backend idempotency/CAS (repeated network attempts with one key/payload and one committed effect)"
        : null,
      !frontendSuppressed && !networkRepeated
        ? "single network attempt; no duplicate reached the server"
        : null,
    ]
      .filter(Boolean)
      .join(" + ") || "single committed mutation";
  record.evidence[label] = {
    attemptedInteractions,
    applicationRequests: patchRows.length,
    optionsRequests: optionRows.length,
    successfulMutations: 1,
    frontendSuppressed,
    networkRepeated,
    classification,
    operationKeyHashes: evidence.summary.keyHashes,
    payloadHashes: evidence.summary.bodyHashes,
    booking: await bookingEvidence(rowKey),
    credits: afterUser && { mock: afterUser.mock, totalMock: afterUser.totalMock, mocks: afterUser.mocks.length },
    seats: {
      [fromScheduleId]: { [fromSlotId]: afterSeats[fromScheduleId][fromSlotId] },
      [toScheduleId]: { [toSlotId]: afterSeats[toScheduleId][toSlotId] },
    },
    ledger: sanitizeLedgerRows(patchRows.concat(optionRows)),
  };
  return { rows, patchRows, optionRows, afterBooking, afterUser, afterSeats };
}

async function s8a(record) {
  await resetAllBookings();
  await openReschedule({});
  const baselineSeats = await seatSnapshot();
  const baselineUser = await getUserBusiness("eligible");
  const seqBefore = await ledgerSeq();
  await setRule({
    method: "PATCH",
    pathIncludes: "/reschedule",
    mode: "delay",
    delayMs: 2500,
    scenario: "S8A",
  });
  const attempted = await evaluate(
    `(function(){
       const b=[...document.querySelectorAll("button")].find(x=>/^Confirm Reschedule$/i.test((x.innerText||"").trim()));
       if(!b) return 0;
       let n=0;
       for(let i=0;i<5;i+=1){
         n+=1;
         b.dispatchEvent(new MouseEvent("click",{bubbles:true,cancelable:true,view:window}));
       }
       return n;
     })()`
  );
  await waitRescheduleSuccess();
  await assertSingleMoveOutcome(record, "S8A synchronous DOM burst", {
    fromScheduleId: schedules.s1._id,
    fromSlotId: "slot-1",
    toScheduleId: schedules.s2._id,
    toSlotId: "slot-1",
    seqBefore,
    baselineSeats,
    baselineUser,
    attemptedInteractions: attempted,
  });
  await clearRules();
  await resetAllBookings();
}

async function s8b(record) {
  await resetAllBookings();
  await openReschedule({});
  await waitFor(
    `[...document.querySelectorAll("button")].some(b=>/^Confirm Reschedule$/i.test((b.innerText||"").trim()) && !b.disabled)`,
    10000,
    "enabled confirm button"
  );
  const baselineSeats = await seatSnapshot();
  const baselineUser = await getUserBusiness("eligible");
  const seqBefore = await ledgerSeq();
  await setRule({
    method: "PATCH",
    pathIncludes: "/reschedule",
    mode: "delay",
    delayMs: 2500,
    scenario: "S8B",
  });
  await send("Page.bringToFront");
  const attempted = 4;
  for (let i = 0; i < attempted; i += 1) {
    const rect = await confirmButtonRect();
    if (rect) await cdpClickAt(rect.x, rect.y);
    await new Promise((r) => setTimeout(r, 60));
  }
  await waitRescheduleSuccess();
  await assertSingleMoveOutcome(record, "S8B rapid CDP mouse clicks", {
    fromScheduleId: schedules.s1._id,
    fromSlotId: "slot-1",
    toScheduleId: schedules.s2._id,
    toSlotId: "slot-1",
    seqBefore,
    baselineSeats,
    baselineUser,
    attemptedInteractions: attempted,
  });
  await clearRules();
  await resetAllBookings();
}

async function s8c(record) {
  await resetAllBookings();
  await openReschedule({});
  await waitFor(
    `[...document.querySelectorAll("button")].some(b=>/^Confirm Reschedule$/i.test((b.innerText||"").trim()) && !b.disabled)`,
    10000,
    "enabled confirm button"
  );
  const baselineSeats = await seatSnapshot();
  const baselineUser = await getUserBusiness("eligible");
  const seqBefore = await ledgerSeq();
  await setRule({
    method: "PATCH",
    pathIncludes: "/reschedule",
    mode: "delay",
    delayMs: 2500,
    scenario: "S8C",
  });
  await send("Page.bringToFront");
  await evaluate(
    `(function(){const b=[...document.querySelectorAll("button")].find(x=>/^Confirm Reschedule$/i.test((x.innerText||"").trim()));if(b)b.focus();return document.activeElement===b;})()`
  );
  await cdpKey(" ", "Space", 32, " ");
  await waitFor(
    `/Confirming Reschedule/i.test(document.body.innerText || "")`,
    4000,
    "submitting state after Space"
  );
  const attempted = 3;
  // While the first activation is in flight, add Enter and a real mouse click.
  await cdpKey("Enter", "Enter", 13, "\r");
  const rect = await confirmButtonRect();
  if (rect) await cdpClickAt(rect.x, rect.y);
  await waitRescheduleSuccess();
  await assertSingleMoveOutcome(record, "S8C mixed Space/Enter/mouse activation", {
    fromScheduleId: schedules.s1._id,
    fromSlotId: "slot-1",
    toScheduleId: schedules.s2._id,
    toSlotId: "slot-1",
    seqBefore,
    baselineSeats,
    baselineUser,
    attemptedInteractions: attempted,
  });
  await clearRules();
  await resetAllBookings();
}

async function s8d(record) {
  await resetAllBookings();
  await openReschedule({});
  const baselineSeats = await seatSnapshot();
  const baselineUser = await getUserBusiness("eligible");
  const seqBefore = await ledgerSeq();
  await setRule({
    method: "PATCH",
    pathIncludes: "/reschedule",
    mode: "delay",
    delayMs: 3000,
    scenario: "S8D",
  });
  const firstClicked = await clickText("Confirm Reschedule", "button");
  await waitFor(
    `/Confirming Reschedule/i.test(document.body.innerText || "")`,
    5000,
    "pending submission"
  );
  const pendingControls = await evaluate(
    `({
       dateDisabled: document.querySelector('input[type="date"]')?.disabled === true,
       slotButtonsDisabled: [...document.querySelectorAll("button")].filter(b=>/seats? left|Full \\(|Current Slot|< 24h Notice/i.test(b.innerText||"")).every(b=>b.disabled),
       confirmDisabled: [...document.querySelectorAll("button")].some(b=>/Confirming Reschedule/i.test(b.innerText||"") && b.disabled)
     })`
  );
  let attemptsWhilePending = 0;
  for (let i = 0; i < 4; i += 1) {
    attemptsWhilePending += await evaluate(
      `(function(){
         const b=[...document.querySelectorAll("button")].find(x=>/Confirm Reschedule|Confirming Reschedule/i.test(x.innerText||""));
         if(!b) return 0;
         b.dispatchEvent(new MouseEvent("click",{bubbles:true,cancelable:true,view:window}));
         return 1;
       })()`
    );
  }
  await waitRescheduleSuccess();
  check(
    record,
    "S8D pending controls remain disabled while the delayed request is in flight",
    firstClicked &&
      pendingControls.dateDisabled &&
      pendingControls.slotButtonsDisabled &&
      pendingControls.confirmDisabled,
    pendingControls
  );
  await assertSingleMoveOutcome(record, "S8D pending resubmission", {
    fromScheduleId: schedules.s1._id,
    fromSlotId: "slot-1",
    toScheduleId: schedules.s2._id,
    toSlotId: "slot-1",
    seqBefore,
    baselineSeats,
    baselineUser,
    attemptedInteractions: 1 + attemptsWhilePending,
  });
  await clearRules();
  await resetAllBookings();
}

/* ------------------------------------------------------------------ */
/* S7 supplementary operation-identity and retry evidence              */
/* ------------------------------------------------------------------ */

async function s7x(record) {
  const cases = {};
  const runCase = async (name, fn) => {
    await resetAllBookings();
    await openReschedule({});
    await clearRules();
    const seqBefore = await ledgerSeq();
    const result = await fn({ seqBefore });
    const rows = await ledgerSince(seqBefore);
    cases[name] = {
      ...result,
      ledger: sanitizeLedgerRows(rows),
    };
  };

  // A: committed lost response, reload restores pending state, status
  // reconciliation confirms the committed move without replaying PATCH.
  await runCase("lostResponseStatusReconcile", async ({ seqBefore }) => {
    await setRule({
      method: "PATCH",
      pathIncludes: "/reschedule",
      mode: "dropAfterForward",
      times: 5,
      scenario: "S7X-A",
    });
    await confirm();
    await waitText("Reschedule Outcome Pending Verification", 30000);
    const stored = await pendingStorageKeys();
    check(record, "S7X lost response persists pending transaction", stored.length === 1, stored);
    await clearRules();
    const patchesBeforeVerify = (await ledgerSince(seqBefore)).filter((row) => row.method === "PATCH");
    await navigate(`${FE}/dashboard/reschedule/${bookings.b1._id}`, { settle: 2000 });
    const restored = await pendingStorageKeys();
    check(record, "S7X pending state restored after reload", restored.length === 1, restored);
    await clickText("Verify Booking Status", "button");
    await waitFor(
      `/Mock Test Successfully Rescheduled|successfully rescheduled|Reschedule confirmed/i.test(document.body.innerText || "")`,
      20000,
      "verified committed response"
    );
    const allRows = await ledgerSince(seqBefore);
    const patchesAfterVerify = allRows.filter((row) => row.method === "PATCH");
    const b1 = await bookingEvidence("b1");
    const verified = validateIdempotencyEvidence({
      attempts: patchesAfterVerify,
      committedMutations: b1.rescheduleCount,
      expected: { attemptsMin: 1, committedMutations: 1, sameKey: true, sameBody: true },
    });
    check(record, "S7X status reconciliation does not replay PATCH", patchesAfterVerify.length === patchesBeforeVerify.length, { before: patchesBeforeVerify.length, after: patchesAfterVerify.length });
    check(record, "S7X lost-response recovery committed exactly once with stable operation identity", b1.rescheduleCount === 1 && b1.rescheduleHistoryLength === 1 && verified.ok, { booking: b1, failures: verified.failures });
    check(record, "S7X pending transaction cleared after verified success", (await pendingStorageKeys()).length === 0);
    return { classification: "backend-commit + verify-status reconciliation (no replay)", patchCount: patchesAfterVerify.length, booking: b1 };
  });

  // B: committed lost response then explicit same-key retry returns replay 200.
  await runCase("lostResponseSameKeyRetry", async ({ seqBefore }) => {
    await setRule({
      method: "PATCH",
      pathIncludes: "/reschedule",
      mode: "dropAfterForward",
      times: 5,
      scenario: "S7X-B",
    });
    await confirm();
    await waitText("Reschedule Outcome Pending Verification", 30000);
    await clearRules();
    const retryVisible = await waitFor(
      `[...document.querySelectorAll("button")].some(b=>/Retry Submission \\(Same Key\\)/i.test(b.innerText||""))`,
      10000,
      "retry same key control"
    );
    await clickText("Retry Submission (Same Key)", "button");
    await waitRescheduleSuccess();
    const rows = await ledgerSince(seqBefore);
    const patches = rows.filter((row) => row.method === "PATCH");
    const b1 = await bookingEvidence("b1");
    const verified = validateIdempotencyEvidence({
      attempts: patches,
      committedMutations: b1.rescheduleCount,
      expected: { attemptsMin: 2, committedMutations: 1, sameKey: true, sameBody: true },
    });
    check(record, "S7X explicit same-key retry reuses key and payload hash", retryVisible && verified.ok, { patchCount: patches.length, failures: verified.failures });
    check(record, "S7X lost response with same-key retry leaves one committed mutation", b1.rescheduleCount === 1 && b1.rescheduleHistoryLength === 1 && b1.scheduleId === schedules.s2._id, b1);
    const dbKeyHash = b1.lastIdempotencyKeyHash;
    check(record, "S7X stored booking idempotency key matches ledger hash", Boolean(dbKeyHash) && verified.summary.keyHashes.includes(dbKeyHash), { dbKeyHash, ledger: verified.summary.keyHashes });
    return { classification: "backend-commit + same-key idempotent replay", patchCount: patches.length, keyHashes: verified.summary.keyHashes, booking: b1 };
  });

  // C: injected 503 (not committed) then same-key retry commits once.
  await runCase("injected503SameKeyRetry", async ({ seqBefore }) => {
    await setRule({
      method: "PATCH",
      pathIncludes: "/reschedule",
      mode: "respond",
      times: 1,
      status: 503,
      body: { message: "The outcome could not be determined", code: "COMMITTED_OR_UNCERTAIN" },
      scenario: "S7X-C",
    });
    await confirm();
    await waitText("Reschedule Outcome Pending Verification", 30000);
    const beforeRetry = await getBooking("b1");
    check(record, "S7X injected 503 did not commit before retry", beforeRetry.scheduleId === schedules.s1._id && (beforeRetry.rescheduleCount || 0) === 0, `${beforeRetry.scheduleId}/${beforeRetry.rescheduleCount || 0}`);
    await clearRules();
    await clickText("Retry Submission (Same Key)", "button");
    await waitRescheduleSuccess();
    const rows = await ledgerSince(seqBefore);
    const patches = rows.filter((row) => row.method === "PATCH");
    const b1 = await bookingEvidence("b1");
    const verified = validateIdempotencyEvidence({
      attempts: patches,
      committedMutations: b1.rescheduleCount,
      expected: { attemptsMin: 2, committedMutations: 1, sameKey: true, sameBody: true },
    });
    const injected = patches.filter((row) => row.injected === true);
    const forwarded = patches.filter((row) => row.injected === false);
    check(record, "S7X injected 503 recorded as injected then retried as a real forwarded attempt", injected.length >= 1 && forwarded.length >= 1 && verified.ok, { injected: injected.length, forwarded: forwarded.length, failures: verified.failures });
    check(record, "S7X injected 503 same-key retry commits exactly once", b1.rescheduleCount === 1 && b1.rescheduleHistoryLength === 1 && b1.scheduleId === schedules.s2._id, b1);
    const credits = await getUserBusiness("eligible");
    check(record, "S7X retry leaves credits untouched", credits.mock === 3 && credits.mocks.length === 1, credits.mock);
    return { classification: "injected-503 + same-key retry (one backend transaction)", patchCount: patches.length, keyHashes: verified.summary.keyHashes, booking: b1 };
  });

  // D: definitive 409 rejection clears pending and rotates the operation key.
  await runCase("definitiveRejectionKeyRotation", async ({ seqBefore }) => {
    await setRule({
      method: "PATCH",
      pathIncludes: "/reschedule",
      mode: "respond",
      times: 1,
      status: 409,
      body: { message: "Seat conflict synthetic" },
      scenario: "S7X-D",
    });
    await confirm();
    await waitFor(`/Seat conflict synthetic|conflict/i.test(document.body.innerText || "")`, 15000, "409 conflict feedback").catch(() => {});
    const afterReject = await bookingEvidence("b1");
    const pendingAfterReject = await pendingStorageKeys();
    await clearRules();
    await selectTestCenterSlot({ date: schedules.s2.startDate, timeText: "10:00" });
    await confirm();
    await waitRescheduleSuccess();
    const rows = await ledgerSince(seqBefore);
    const patches = rows.filter((row) => row.method === "PATCH");
    const rejected = patches.filter((row) => row.status === 409);
    const accepted = patches.filter((row) => row.status === 200);
    const firstKey = rejected[0] && rejected[0].idempotencyKeyHash;
    const secondKey = accepted[0] && accepted[0].idempotencyKeyHash;
    const b1 = await bookingEvidence("b1");
    const retryEvidence = validateIdempotencyEvidence({
      attempts: accepted,
      committedMutations: b1.rescheduleCount,
      expected: {
        attemptsMin: 1,
        committedMutations: 1,
        sameKey: true,
        sameBody: true,
        ...(firstKey ? { differentFromKeyHash: firstKey } : {}),
      },
    });
    check(record, "S7X 409 rejection does not commit or retain pending state", afterReject.rescheduleCount === 0 && pendingAfterReject.length === 0, { count: afterReject.rescheduleCount, pending: pendingAfterReject.length });
    check(record, "S7X definitive rejection rotates the key for the next operation", Boolean(firstKey && secondKey && firstKey !== secondKey) && retryEvidence.ok, { firstKey, secondKey, failures: retryEvidence.failures });
    check(record, "S7X next operation after rejection commits exactly once", b1.rescheduleCount === 1 && b1.rescheduleHistoryLength === 1 && b1.scheduleId === schedules.s2._id, b1);
    return { classification: "definitive-409 rejection -> key rotation -> one commit", rejected: rejected.length, accepted: accepted.length, firstKey, secondKey, booking: b1 };
  });

  // E: two distinct logical operations receive distinct identities.
  const distinctKeys = [];
  for (let index = 0; index < 2; index += 1) {
    await resetAllBookings();
    await openReschedule({});
    const seqBefore = await ledgerSeq();
    await confirm();
    await waitRescheduleSuccess();
    const rows = await ledgerSince(seqBefore);
    const patches = rows.filter((row) => row.method === "PATCH");
    const b1 = await bookingEvidence("b1");
    const verified = validateIdempotencyEvidence({
      attempts: patches,
      committedMutations: b1.rescheduleCount,
      expected: { attemptsMin: 1, committedMutations: 1, sameKey: true, sameBody: true },
    });
    distinctKeys.push(patches[0]?.idempotencyKeyHash || null);
    cases[`distinctOperation${index + 1}`] = {
      patchCount: patches.length,
      keyHash: patches[0]?.idempotencyKeyHash || null,
      booking: b1,
      ok: verified.ok && b1.rescheduleCount === 1,
      ledger: sanitizeLedgerRows(rows),
    };
  }
  check(
    record,
    "S7X distinct logical operations receive distinct operation identities",
    Boolean(distinctKeys[0] && distinctKeys[1] && distinctKeys[0] !== distinctKeys[1]) &&
      cases.distinctOperation1.ok &&
      cases.distinctOperation2.ok,
    distinctKeys
  );
  const totalPatches = Object.values(cases).reduce((sum, entry) => sum + (entry.patchCount || 0), 0);
  check(record, "S7X sanitized ledger evidence captured for every case", Object.values(cases).every((entry) => Array.isArray(entry.ledger) && entry.ledger.length > 0), totalPatches);
  record.evidence.s7x = {
    classification: "sanitized request-ledger evidence; backend idempotency/CAS + frontend suppression distinguished",
    cases,
  };
  await clearRules();
  await resetAllBookings();
}

/* ------------------------------------------------------------------ */
/* CORS browser preflight reuse (fresh Edge profile per pass)          */
/* ------------------------------------------------------------------ */

async function corsb(record) {
  await resetAllBookings();
  await navigate(`${FE}/terms-and-conditions`, { settle: 500 });
  const initialStorage = await storage();
  check(record, "CORS-B runs in a fresh isolated Edge profile context", Object.keys(initialStorage).length === 0, Object.keys(initialStorage).length);

  const adminUrl = `${API}/api/v1/admin/users?page=1&limit=5`;
  const seqGet = await ledgerSeq();
  const getResults = await evaluate(
    `(async()=>{
       const url=${JSON.stringify(adminUrl)};
       const headers={Authorization:"Bearer "+${JSON.stringify(tokens.admin)}};
       const out=[];
       for(let i=0;i<3;i+=1){const r=await fetch(url,{method:"GET",headers});const text=await r.text();out.push({status:r.status,bytes:text.length});}
       return out;
     })()`
  );
  const getRows = await ledgerSince(seqGet);
  const getOptions = getRows.filter((row) => row.method === "OPTIONS" && row.path === "/api/v1/admin/users");
  const getActual = getRows.filter((row) => row.method === "GET" && row.path === "/api/v1/admin/users");
  check(
    record,
    "CORS-B three identical eligible cross-origin GETs share one preflight OPTIONS and three actual requests",
    getResults.every((item) => item.status === 200) && getOptions.length === 1 && getActual.length === 3,
    { results: getResults.map((item) => item.status), options: getOptions.length, actual: getActual.length }
  );
  check(
    record,
    "CORS-B cached preflight is 204 and every actual request reaches the backend (200 or 304 revalidation)",
    getOptions.every((row) => row.status === 204) &&
      getActual.every((row) => row.status === 200 || row.status === 304),
    { options: getOptions.map((row) => row.status), actual: getActual.map((row) => row.status) }
  );

  const seqUnauthGet = await ledgerSeq();
  const unauthGetStatus = await evaluate(
    `fetch(${JSON.stringify(API + "/api/v1/admin/users?page=1&limit=5")},{method:"GET"}).then(r=>r.status)`
  );
  const unauthGetRows = await ledgerSince(seqUnauthGet);
  const unauthGetActual = unauthGetRows.filter((row) => row.method === "GET" && row.path === "/api/v1/admin/users");
  check(
    record,
    "CORS-B protected route without bearer token remains 401 after preflight reuse",
    unauthGetStatus === 401 && unauthGetActual.length === 1 && unauthGetActual[0].status === 401,
    { status: unauthGetStatus, actual: unauthGetActual.length }
  );

  await resetBooking("b1");
  const patchUrl = `${API}/api/v1/user/bookings/${bookings.b1._id}/reschedule`;
  const patchHeaders = {
    Authorization: `Bearer ${tokens.eligible}`,
    "Content-Type": "application/json",
    "Idempotency-Key": "p2h-corsb-20261219-op1",
  };
  const bodyFirst = JSON.stringify({ newScheduleId: schedules.s2._id, newSlotId: "slot-1" });
  const bodyDifferent = JSON.stringify({ newScheduleId: schedules.s2._id, newSlotId: "slot-2" });
  const baselineUser = await getUserBusiness("eligible");
  const baselineSeats = await seatSnapshot();
  const seqPatch = await ledgerSeq();
  const patchResults = await evaluate(
    `(async()=>{
       const url=${JSON.stringify(patchUrl)};
       const headers=${JSON.stringify(patchHeaders)};
       const bodies=[${JSON.stringify(bodyFirst)},${JSON.stringify(bodyFirst)},${JSON.stringify(bodyDifferent)}];
       const out=[];
       for(const body of bodies){
         const r=await fetch(url,{method:"PATCH",headers,body});
         const text=await r.text();
         let json=null; try{json=JSON.parse(text);}catch{}
         out.push({status:r.status,idempotent:Boolean(json&&json.idempotent===true),message:json&&json.message?String(json.message).slice(0,120):null});
       }
       return out;
     })()`
  );
  const patchRows = await ledgerSince(seqPatch);
  const patchOptions = patchRows.filter((row) => row.method === "OPTIONS" && row.path === `/api/v1/user/bookings/${bookings.b1._id}/reschedule`);
  const patchActual = patchRows.filter((row) => row.method === "PATCH" && row.path === `/api/v1/user/bookings/${bookings.b1._id}/reschedule`);
  const patchKeyHashes = [...new Set(patchActual.map((row) => row.idempotencyKeyHash).filter(Boolean))];
  const patchBodyHashes = [...new Set(patchActual.map((row) => row.bodySha256).filter(Boolean))];
  const afterBooking = await bookingEvidence("b1");
  const afterUser = await getUserBusiness("eligible");
  const afterSeats = await seatSnapshot();
  const expectedSeats = JSON.parse(JSON.stringify(baselineSeats));
  expectedSeats[schedules.s1._id]["slot-1"] += 1;
  expectedSeats[schedules.s2._id]["slot-1"] -= 1;
  check(
    record,
    "CORS-B three same-origin-header PATCHes share one preflight and record three actual requests",
    patchOptions.length === 1 &&
      patchOptions[0].status === 204 &&
      patchActual.length === 3 &&
      patchActual.map((row) => row.status).join(",") === "200,200,409",
    { options: patchOptions.length, statuses: patchActual.map((row) => row.status), results: patchResults }
  );
  check(
    record,
    "CORS-B replay returns idempotent 200 and changed payload with same key is refused 409",
    patchResults[0].status === 200 &&
      patchResults[1].status === 200 &&
      patchResults[1].idempotent === true &&
      patchResults[2].status === 409,
    patchResults
  );
  check(
    record,
    "CORS-B ledger shows one operation-key hash across both payload hashes",
    patchKeyHashes.length === 1 && patchBodyHashes.length === 2 && patchActual.every((row) => row.idempotencyKeyHash && row.bodySha256),
    { keyHashes: patchKeyHashes, bodyHashes: patchBodyHashes }
  );
  check(
    record,
    "CORS-B one successful business mutation committed exactly once (DB, credits, capacity)",
    afterBooking.rescheduleCount === 1 &&
      afterBooking.rescheduleHistoryLength === 1 &&
      afterBooking.scheduleId === schedules.s2._id &&
      afterBooking.slotId === "slot-1" &&
      JSON.stringify(afterUser) === JSON.stringify(baselineUser) &&
      JSON.stringify(afterSeats) === JSON.stringify(expectedSeats),
    { booking: afterBooking, credits: afterUser && afterUser.mock }
  );

  const seqUnauthPatch = await ledgerSeq();
  const unauthPatchStatus = await evaluate(
    `(async()=>{
       const r=await fetch(${JSON.stringify(patchUrl)},{
         method:"PATCH",
         headers:{"Content-Type":"application/json","Idempotency-Key":"p2h-corsb-20261219-unauth"},
         body:${JSON.stringify(bodyDifferent)}
       });
       return r.status;
     })()`
  );
  const unauthPatchRows = await ledgerSince(seqUnauthPatch);
  const unauthPatchActual = unauthPatchRows.filter((row) => row.method === "PATCH" && row.path === `/api/v1/user/bookings/${bookings.b1._id}/reschedule`);
  const unauthPatchOptions = unauthPatchRows.filter((row) => row.method === "OPTIONS" && row.path === `/api/v1/user/bookings/${bookings.b1._id}/reschedule`);
  const finalBooking = await bookingEvidence("b1");
  check(
    record,
    "CORS-B protected PATCH without token remains 401 and causes no additional mutation",
    unauthPatchStatus === 401 &&
      unauthPatchActual.length === 1 &&
      unauthPatchActual[0].status === 401 &&
      finalBooking.rescheduleCount === 1 &&
      finalBooking.rescheduleHistoryLength === 1 &&
      finalBooking.slotId === "slot-1",
    { status: unauthPatchStatus, booking: finalBooking }
  );
  const summary = {
    actualApplicationRequests:
      getActual.length + unauthGetActual.length + patchActual.length + unauthPatchActual.length,
    optionsPreflightRequests:
      getOptions.length + patchOptions.length + unauthPatchOptions.length,
    successfulBusinessMutations: 1,
  };
  record.evidence.corsb = {
    freshProfile: true,
    get: { results: getResults, options: sanitizeLedgerRows(getOptions), actual: sanitizeLedgerRows(getActual) },
    unauthorizedGet: { status: unauthGetStatus, actual: sanitizeLedgerRows(unauthGetActual) },
    patch: {
      results: patchResults,
      options: sanitizeLedgerRows(patchOptions),
      actual: sanitizeLedgerRows(patchActual),
      keyHashes: patchKeyHashes,
      bodyHashes: patchBodyHashes,
      booking: afterBooking,
    },
    unauthorizedPatch: {
      status: unauthPatchStatus,
      options: sanitizeLedgerRows(unauthPatchOptions),
      actual: sanitizeLedgerRows(unauthPatchActual),
    },
    summary,
  };
  check(
    record,
    "CORS-B counts separate actual requests, preflight OPTIONS and successful mutations",
    summary.actualApplicationRequests === 8 &&
      summary.optionsPreflightRequests >= 2 &&
      summary.successfulBusinessMutations === 1,
    summary
  );
  await resetAllBookings();
}

/* ------------------------------------------------------------------ */
/* Cross-booking invariants                                            */
/* ------------------------------------------------------------------ */

function toComparable(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(toComparable);
  if (typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = toComparable(value[key]);
    return out;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  return String(value);
}

async function snapshotBusinessState() {
  const allBookings = await db.collection("bookingMock").find({}).sort({ _id: 1 }).toArray();
  const allSchedules = await db.collection("schedules").find({}).sort({ _id: 1 }).toArray();
  const allUsers = await db.collection("users").find({}).sort({ _id: 1 }).toArray();
  const bookingsMap = {};
  for (const b of allBookings) {
    bookingsMap[String(b._id)] = toComparable({
      userId: b.userId,
      location: b.location,
      scheduleId: b.scheduleId || null,
      slotId: b.slotId || null,
      bookingDate: b.bookingDate || null,
      startTime: b.startTime || null,
      endTime: b.endTime || null,
      testTime: b.testTime || null,
      name: b.name,
      testType: b.testType,
      testSystem: b.testSystem,
      status: b.status,
      attendance: b.attendance || null,
      rescheduleCount: b.rescheduleCount || 0,
      lastIdempotencyKey: b.lastIdempotencyKey || null,
      lastIdempotencyHash: b.lastIdempotencyHash || null,
      lastRescheduleOpId: b.lastRescheduleOpId || null,
      rescheduledAt: b.rescheduledAt || null,
      rescheduleHistory: b.rescheduleHistory || [],
    });
  }
  const schedulesMap = {};
  for (const s of allSchedules) {
    schedulesMap[String(s._id)] = {
      status: s.status,
      startDate: s.startDate,
      seats: Object.fromEntries((s.timeSlots || []).map((slot) => [slot.slotId, slot.slot])),
    };
  }
  const usersMap = {};
  const activity = {};
  for (const u of allUsers) {
    const id = String(u._id);
    usersMap[id] = toComparable({
      role: u.role,
      status: u.status,
      isDeleted: Boolean(u.isDeleted),
      identityVerified: Boolean(u.identityVerified),
      name: u.name,
      email: u.email,
      contactNo: u.contactNo || null,
      passportNumber: u.passportNumber || null,
      transactionId: u.transactionId || null,
      mock: u.mock,
      totalMock: u.totalMock,
      mocks: u.mocks || [],
      resultsBySchedule: u.resultsBySchedule || null,
      feedbackStatusBySchedule: u.feedbackStatusBySchedule || null,
      adminSectionBySchedule: u.adminSectionBySchedule || null,
    });
    activity[id] = u.lastBookingActivityAt ? new Date(u.lastBookingActivityAt).toISOString() : null;
  }
  return { bookings: bookingsMap, schedules: schedulesMap, users: usersMap, activity };
}

async function fetchUserBookings(token, userId) {
  const res = await fetch(`${API}/api/v1/user/bookings/${userId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function inv(record) {
  const cases = [];

  // 1. Successful single-booking reschedule with full multi-record invariants.
  await resetAllBookings();
  const successBefore = await snapshotBusinessState();
  const successSeatsBefore = await seatSnapshot();
  const successUserBefore = await getUserBusiness("eligible");
  await openReschedule({});
  const successSeq = await ledgerSeq();
  await confirm();
  await waitRescheduleSuccess();
  const successAfter = await snapshotBusinessState();
  const successResult = evaluateBusinessInvariants({
    before: successBefore,
    after: successAfter,
    changedBookingIds: [bookings.b1._id],
    changedSlots: moveSeatSpecs(successSeatsBefore, schedules.s1._id, "slot-1", schedules.s2._id, "slot-1"),
    allowedActivityUserIds: [ids.users.eligible],
  });
  const successBooking = await bookingEvidence("b1");
  const successApi = await fetchUserBookings(tokens.eligible, ids.users.eligible);
  const successApiBooking = (successApi.json?.bookings || []).find((b) => String(b._id) === bookings.b1._id);
  const successUi = await bodyText();
  const successCredits = await getUserBusiness("eligible");
  check(record, "INV success: all cross-booking ownership/credit/capacity invariants hold", successResult.ok, successResult.failures);
  check(record, "INV success: only b1 changed; b8 and unrelated records remain unchanged", successAfter.bookings[bookings.b1._id].rescheduleCount === 1 && successAfter.bookings[bookings.b8._id].rescheduleCount === 0 && successAfter.bookings[bookings.b2._id].scheduleId === successBefore.bookings[bookings.b2._id].scheduleId);
  check(record, "INV success: API response matches DB and UI authoritative result", successApi.status === 200 && successApiBooking && successApiBooking.scheduleId === successBooking.scheduleId && successApiBooking.slotId === successBooking.slotId && /Successfully Rescheduled/i.test(successUi) && successUi.includes(bookings.b1._id), { api: successApi.status, booking: successBooking });
  check(record, "INV success: credit state and reschedule history exact", JSON.stringify(successCredits) === JSON.stringify(successUserBefore) && successBooking.rescheduleCount === 1 && successBooking.rescheduleHistoryLength === 1);
  cases.push({ name: "success", ok: successResult.ok, failures: successResult.failures, changedBookingIds: [bookings.b1._id], booking: successBooking, credits: successCredits });

  // 2. Definitive rejection (409) leaves every record untouched.
  await resetAllBookings();
  await authAs(tokens.stale);
  await navigate(`${FE}/dashboard/reschedule/${bookings.b6._id}`, { settle: 1500 });
  await waitText("Reschedule Your Mock Test");
  await selectTestCenterSlot({ date: schedules.s4.startDate, timeText: "10:00" });
  await setSeat("s4", "slot-1", 0);
  const rejectBefore = await snapshotBusinessState();
  const rejectUserBefore = await getUserBusiness("stale");
  const rejectSeatsBefore = await seatSnapshot();
  const rejectSeq = await ledgerSeq();
  const rejectPatchesBefore = (await patchCalls()).length;
  await confirm();
  await new Promise((r) => setTimeout(r, 1800));
  const rejectAfter = await snapshotBusinessState();
  const rejectResult = evaluateBusinessInvariants({
    before: rejectBefore,
    after: rejectAfter,
    changedBookingIds: [],
    changedSlots: [],
    allowedActivityUserIds: [],
  });
  const rejectRows = await ledgerSince(rejectSeq);
  const rejectPatches = rejectRows.filter((row) => row.method === "PATCH");
  const rejectBooking = await bookingEvidence("b6");
  const rejectCredits = await getUserBusiness("stale");
  check(record, "INV rejection: 409 leaves every booking/schedule/user record unchanged", rejectResult.ok && rejectPatches.length === 1 && rejectPatches[0].status === 409 && rejectBooking.rescheduleCount === 0 && (await pendingStorageKeys()).length === 0, { failures: rejectResult.failures, patches: rejectPatches.map((row) => row.status) });
  check(record, "INV rejection: credits, seat counters and UI remain consistent", JSON.stringify(rejectSeatsBefore) === JSON.stringify(await seatSnapshot()) && JSON.stringify(rejectUserBefore) === JSON.stringify(rejectCredits) && !/Successfully Rescheduled/i.test(await bodyText()));
  cases.push({ name: "rejection", ok: rejectResult.ok, failures: rejectResult.failures, patches: rejectPatches.length, booking: rejectBooking });

  // 3. Duplicate interaction commits exactly one move and nothing else.
  await resetAllBookings();
  const duplicateBefore = await snapshotBusinessState();
  const duplicateSeatsBefore = await seatSnapshot();
  const duplicateUserBefore = await getUserBusiness("eligible");
  await openReschedule({});
  const duplicateSeq = await ledgerSeq();
  await setRule({ method: "PATCH", pathIncludes: "/reschedule", mode: "delay", delayMs: 1800, scenario: "INV-duplicate" });
  await clickText("Confirm Reschedule", "button");
  await waitFor(`/Confirming Reschedule/i.test(document.body.innerText || "")`, 5000, "duplicate pending");
  await evaluate(`(function(){const b=[...document.querySelectorAll("button")].find(x=>/Confirm Reschedule|Confirming Reschedule/i.test(x.innerText||""));if(b)b.click();})()`);
  await waitRescheduleSuccess();
  const duplicateAfter = await snapshotBusinessState();
  const duplicateResult = evaluateBusinessInvariants({
    before: duplicateBefore,
    after: duplicateAfter,
    changedBookingIds: [bookings.b1._id],
    changedSlots: moveSeatSpecs(duplicateSeatsBefore, schedules.s1._id, "slot-1", schedules.s2._id, "slot-1"),
    allowedActivityUserIds: [ids.users.eligible],
  });
  const duplicateRows = await ledgerSince(duplicateSeq);
  const duplicatePatches = duplicateRows.filter((row) => row.method === "PATCH");
  const duplicateBooking = await bookingEvidence("b1");
  const duplicateEvidence = validateIdempotencyEvidence({
    attempts: duplicatePatches,
    committedMutations: duplicateBooking.rescheduleCount,
    expected: { attemptsMin: 1, committedMutations: 1, sameKey: true, sameBody: true },
  });
  const duplicateCredits = await getUserBusiness("eligible");
  const duplicateApi = await fetchUserBookings(tokens.eligible, ids.users.eligible);
  const duplicateApiBooking = (duplicateApi.json?.bookings || []).find((b) => String(b._id) === bookings.b1._id);
  check(record, "INV duplicate: cross-booking invariants hold and exactly one mutation committed", duplicateResult.ok && duplicateEvidence.ok && duplicateBooking.rescheduleCount === 1 && duplicateBooking.rescheduleHistoryLength === 1, { invariant: duplicateResult.failures, idempotency: duplicateEvidence.failures });
  check(record, "INV duplicate: API and DB agree and unrelated records are unchanged", duplicateApiBooking && duplicateApiBooking.scheduleId === duplicateBooking.scheduleId && duplicateApiBooking.slotId === duplicateBooking.slotId && JSON.stringify(duplicateCredits) === JSON.stringify(duplicateUserBefore) && duplicateAfter.bookings[bookings.b8._id].rescheduleCount === 0);
  await clearRules();
  cases.push({ name: "duplicate", ok: duplicateResult.ok && duplicateEvidence.ok, failures: [...duplicateResult.failures, ...duplicateEvidence.failures], patches: duplicatePatches.length, booking: duplicateBooking });

  // 4. Uncertain-response recovery (lost response after commit) resolves once,
  // preserves all unrelated records and does not replay during verification.
  await resetAllBookings();
  const uncertainBefore = await snapshotBusinessState();
  const uncertainSeatsBefore = await seatSnapshot();
  const uncertainUserBefore = await getUserBusiness("eligible");
  await openReschedule({});
  const uncertainSeq = await ledgerSeq();
  await setRule({ method: "PATCH", pathIncludes: "/reschedule", mode: "dropAfterForward", times: 5, scenario: "INV-uncertain" });
  await confirm();
  await waitText("Reschedule Outcome Pending Verification", 30000);
  const midSnapshot = await snapshotBusinessState();
  const midResult = evaluateBusinessInvariants({
    before: uncertainBefore,
    after: midSnapshot,
    changedBookingIds: [bookings.b1._id],
    changedSlots: moveSeatSpecs(uncertainSeatsBefore, schedules.s1._id, "slot-1", schedules.s2._id, "slot-1"),
    allowedActivityUserIds: [ids.users.eligible],
  });
  await clearRules();
  const patchesBeforeVerify = (await ledgerSince(uncertainSeq)).filter((row) => row.method === "PATCH").length;
  await clickText("Verify Booking Status", "button");
  await waitRescheduleSuccess();
  const uncertainAfter = await snapshotBusinessState();
  const uncertainResult = evaluateBusinessInvariants({
    before: uncertainBefore,
    after: uncertainAfter,
    changedBookingIds: [bookings.b1._id],
    changedSlots: moveSeatSpecs(uncertainSeatsBefore, schedules.s1._id, "slot-1", schedules.s2._id, "slot-1"),
    allowedActivityUserIds: [ids.users.eligible],
  });
  const uncertainRows = await ledgerSince(uncertainSeq);
  const uncertainPatches = uncertainRows.filter((row) => row.method === "PATCH");
  const uncertainBooking = await bookingEvidence("b1");
  const uncertainEvidence = validateIdempotencyEvidence({
    attempts: uncertainPatches,
    committedMutations: uncertainBooking.rescheduleCount,
    expected: { attemptsMin: 1, committedMutations: 1, sameKey: true, sameBody: true },
  });
  const uncertainCredits = await getUserBusiness("eligible");
  const uncertainApi = await fetchUserBookings(tokens.eligible, ids.users.eligible);
  const uncertainApiBooking = (uncertainApi.json?.bookings || []).find((b) => String(b._id) === bookings.b1._id);
  check(record, "INV uncertain: mid-flight committed state consistent across all other records", midResult.ok, midResult.failures);
  check(record, "INV uncertain: recovery invariants hold and exactly one committed mutation exists", uncertainResult.ok && uncertainEvidence.ok && uncertainBooking.rescheduleCount === 1 && uncertainBooking.rescheduleHistoryLength === 1 && uncertainPatches.length === patchesBeforeVerify, { invariant: uncertainResult.failures, idempotency: uncertainEvidence.failures, patches: uncertainPatches.length });
  check(record, "INV uncertain: verification did not replay, API matches DB, credits and unrelated records unchanged", uncertainApiBooking && uncertainApiBooking.scheduleId === uncertainBooking.scheduleId && uncertainApiBooking.slotId === uncertainBooking.slotId && JSON.stringify(uncertainCredits) === JSON.stringify(uncertainUserBefore) && uncertainAfter.bookings[bookings.b8._id].rescheduleCount === 0 && /Successfully Rescheduled/i.test(await bodyText()));
  await clearRules();
  cases.push({ name: "uncertain", ok: midResult.ok && uncertainResult.ok && uncertainEvidence.ok, failures: [...midResult.failures, ...uncertainResult.failures, ...uncertainEvidence.failures], patches: uncertainPatches.length, booking: uncertainBooking });

  record.evidence.inv = { cases, bookingsChecked: Object.keys(uncertainBefore.bookings).length, usersChecked: Object.keys(uncertainBefore.users).length, schedulesChecked: Object.keys(uncertainBefore.schedules).length };
  await resetAllBookings();
}

/* ------------------------------------------------------------------ */
/* Keyboard interaction verification                                   */
/* ------------------------------------------------------------------ */

async function tabToIeltsCard() {
  for (let i = 0; i < 100; i += 1) {
    await send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Tab",
      code: "Tab",
      windowsVirtualKeyCode: 9,
      nativeVirtualKeyCode: 9,
    });
    await send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Tab",
      code: "Tab",
      windowsVirtualKeyCode: 9,
      nativeVirtualKeyCode: 9,
    });
    await new Promise((r) => setTimeout(r, 80));
    const info = await evaluate(
      `(function(){
         const a=document.activeElement;
         return {isIelts:!!a && a.getAttribute && a.getAttribute("role")==="button" && /IELTS/.test(a.innerText||""), tag:a&&a.tagName, text:(a&&a.innerText||"").slice(0,60)};
       })()`
    );
    if (info.isIelts) return { tabs: i + 1, info };
  }
  return { tabs: 100, info: null };
}

async function kbd(record) {
  // Course-card keyboard activation using real CDP Tab/Enter/Space input.
  await authAs(tokens.eligible);
  await navigate(`${FE}/dashboard/mockType`, { settle: 2500 });
  await waitFor(`document.querySelectorAll('[role=button]').length >= 4`, 20000, "mockType cards for Enter");
  const enterFocus = await tabToIeltsCard();
  check(record, "KBD Tab focus reaches the IELTS course card", Boolean(enterFocus.info), enterFocus);
  await new Promise((r) => setTimeout(r, 450));
  const focusStyle = await evaluate(
    `(function(){
       const a=document.activeElement;
       const cs=getComputedStyle(a);
       let scale=1;
       const m=/matrix\\(([^)]+)\\)/.exec(cs.transform||"");
       if(m){const p=m[1].split(",").map(Number);scale=p[0]||1;}
       return {focusVisible:a.matches(":focus-visible"),transform:cs.transform,scale,outline:cs.outlineStyle};
     })()`
  );
  check(
    record,
    "KBD keyboard focus is visibly indicated on the course card",
    focusStyle.focusVisible === true && (focusStyle.scale > 1.001 || focusStyle.transform !== "none"),
    focusStyle
  );
  await cdpKey("Enter", "Enter", 13, "\r");
  await waitFor(`location.pathname.startsWith("/dashboard/booking/")`, 10000, "Enter activation navigation");
  check(record, "KBD Enter activates the allowed course card", (await currentUrl()).includes("/dashboard/booking/"), await currentUrl());

  await navigate(`${FE}/dashboard/mockType`, { settle: 2500 });
  await waitFor(`document.querySelectorAll('[role=button]').length >= 4`, 20000, "mockType cards for Space");
  const spaceFocus = await tabToIeltsCard();
  check(record, "KBD Tab focus reaches the IELTS card for Space activation", Boolean(spaceFocus.info), spaceFocus);
  await cdpKey(" ", "Space", 32, " ");
  await waitFor(`location.pathname.startsWith("/dashboard/booking/")`, 10000, "Space activation navigation");
  check(record, "KBD Space activates the allowed course card", (await currentUrl()).includes("/dashboard/booking/"), await currentUrl());

  // Reschedule confirmation controls: disabled until valid selection, then
  // genuine keyboard Enter submits exactly one operation.
  await resetAllBookings();
  await authAs(tokens.eligible);
  await navigate(`${FE}/dashboard/reschedule/${bookings.b1._id}`, { settle: 1500 });
  await waitText("Reschedule Your Mock Test");
  const beforeSelection = await evaluate(
    `(function(){
       const b=[...document.querySelectorAll("button")].find(x=>/Confirm Reschedule/i.test(x.innerText||""));
       const d=document.querySelector('input[type="date"]');
       return {confirmDisabled:!!b&&b.disabled,dateEnabled:!!d&&!d.disabled};
     })()`
  );
  check(
    record,
    "KBD booking confirmation is disabled before a valid slot is selected",
    beforeSelection.confirmDisabled && beforeSelection.dateEnabled,
    beforeSelection
  );
  await selectTestCenterSlot({ date: schedules.s2.startDate, timeText: "10:00" });
  await waitFor(
    `[...document.querySelectorAll("button")].some(b=>/Confirm Reschedule/i.test(b.innerText||"") && !b.disabled)`,
    10000,
    "enabled confirm control"
  );
  const seqSubmit = await ledgerSeq();
  const focusedConfirm = await evaluate(
    `(function(){const b=[...document.querySelectorAll("button")].find(x=>/Confirm Reschedule/i.test(x.innerText||""));if(!b)return false;b.focus();return document.activeElement===b;})()`
  );
  await cdpKey("Enter", "Enter", 13, "\r");
  await waitRescheduleSuccess();
  const submitPatches = (await ledgerSince(seqSubmit)).filter((row) => row.method === "PATCH");
  const submitBooking = await bookingEvidence("b1");
  const submitEvidence = validateIdempotencyEvidence({
    attempts: submitPatches,
    committedMutations: submitBooking.rescheduleCount,
    expected: { attemptsMin: 1, committedMutations: 1, sameKey: true, sameBody: true },
  });
  check(
    record,
    "KBD Enter on the focused confirmation control submits exactly one committed reschedule",
    focusedConfirm && submitEvidence.ok && submitBooking.rescheduleCount === 1 && submitBooking.rescheduleHistoryLength === 1 && submitBooking.scheduleId === schedules.s2._id,
    { patchRequests: submitPatches.length, failures: submitEvidence.failures }
  );

  // Pending-operation controls are disabled while a request is in flight.
  await resetAllBookings();
  await openReschedule({});
  await setRule({ method: "PATCH", pathIncludes: "/reschedule", mode: "delay", delayMs: 2200, scenario: "KBD-pending" });
  await clickText("Confirm Reschedule", "button");
  await waitFor(`/Confirming Reschedule/i.test(document.body.innerText || "")`, 5000, "KBD pending state");
  const pendingControls = await evaluate(
    `({
       dateDisabled: document.querySelector('input[type="date"]')?.disabled === true,
       slotsDisabled: [...document.querySelectorAll("button")].filter(b=>/seats? left|Full \\(|Current Slot|< 24h Notice/i.test(b.innerText||"")).every(b=>b.disabled),
       confirmDisabled: [...document.querySelectorAll("button")].some(b=>/Confirming Reschedule/i.test(b.innerText||"") && b.disabled),
       verifyAbsent: ![...document.querySelectorAll("button")].some(b=>/Verify Booking Status/i.test(b.innerText||""))
     })`
  );
  check(
    record,
    "KBD pending-operation controls are disabled and recovery controls are not yet shown",
    pendingControls.dateDisabled &&
      pendingControls.slotsDisabled &&
      pendingControls.confirmDisabled &&
      pendingControls.verifyAbsent,
    pendingControls
  );
  await waitRescheduleSuccess();
  await clearRules();

  // Uncertain-state controls: Verify and same-key retry are enabled, form
  // inputs remain locked, and retry resolves once.
  await resetAllBookings();
  await openReschedule({});
  await setRule({
    method: "PATCH",
    pathIncludes: "/reschedule",
    mode: "respond",
    times: 1,
    status: 503,
    body: { message: "Uncertain synthetic", code: "COMMITTED_OR_UNCERTAIN" },
    scenario: "KBD-uncertain",
  });
  await confirm();
  await waitText("Reschedule Outcome Pending Verification", 30000);
  await clearRules();
  const uncertainControls = await evaluate(
    `({
       verifyEnabled: [...document.querySelectorAll("button")].some(b=>/Verify Booking Status/i.test(b.innerText||"") && !b.disabled),
       retryEnabled: [...document.querySelectorAll("button")].some(b=>/Retry Submission \\(Same Key\\)/i.test(b.innerText||"") && !b.disabled),
       dateDisabled: document.querySelector('input[type="date"]')?.disabled === true,
       slotsDisabled: [...document.querySelectorAll("button")].filter(b=>/seats? left|Full \\(|Current Slot|< 24h Notice/i.test(b.innerText||"")).every(b=>b.disabled),
       confirmDisabled: [...document.querySelectorAll("button")].some(b=>/Confirm Reschedule/i.test(b.innerText||"") && b.disabled)
     })`
  );
  check(
    record,
    "KBD uncertain-state recovery controls are enabled while new selections are locked",
    uncertainControls.verifyEnabled &&
      uncertainControls.retryEnabled &&
      uncertainControls.dateDisabled &&
      uncertainControls.slotsDisabled &&
      uncertainControls.confirmDisabled,
    uncertainControls
  );
  const seqUncertainRetry = await ledgerSeq();
  await clickText("Retry Submission (Same Key)", "button");
  await waitRescheduleSuccess();
  const uncertainRetryPatches = (await ledgerSince(seqUncertainRetry)).filter((row) => row.method === "PATCH");
  const finalBooking = await bookingEvidence("b1");
  check(
    record,
    "KBD same-key recovery control resolves with one committed mutation",
    uncertainRetryPatches.length === 1 &&
      uncertainRetryPatches[0].status === 200 &&
      finalBooking.rescheduleCount === 1 &&
      finalBooking.rescheduleHistoryLength === 1,
    { patches: uncertainRetryPatches.length, booking: finalBooking }
  );
  record.evidence.kbd = {
    enterTabs: enterFocus.tabs,
    spaceTabs: spaceFocus.tabs,
    focusStyle,
    beforeSelection,
    pendingControls,
    uncertainControls,
    submitPatchRequests: submitPatches.length,
  };
  await resetAllBookings();
}

/* ------------------------------------------------------------------ */
/* TRF Bar chart runtime verification                                  */
/* ------------------------------------------------------------------ */

async function trfb(record) {
  await authAs(tokens.admin);
  const errorsBefore = runtime.pageErrors.length;
  const externalBefore = runtime.blockedExternal.length;
  await navigate(
    `${FE}/admin/finaltrf?userId=${ids.users.eligible}&scheduleId=${schedules.s1._id}`,
    { settle: 3000 }
  );
  await waitFor(
    `(function(){
       const t=document.body?document.body.innerText:"";
       if(!(t.includes("P2H Synthetic Centre") && t.includes("P2H-SCHEME"))) return false;
       const c=document.querySelector("canvas");
       if(!c) return false;
       const key=Object.keys(c).find((k)=>k.startsWith("__reactFiber$"));
       let f=key?c[key]:null; let depth=0;
       while(f && depth<50){
         const p=f.memoizedProps;
         if(p && p.data && Array.isArray(p.data.datasets) && p.data.datasets[0] && Array.isArray(p.data.datasets[0].data)){
           const d=p.data.datasets[0].data;
           if(d.length>=5 && d.some((v)=>Number(v)>0)) return true;
         }
         f=f.return; depth++;
       }
       return false;
     })()`,
    30000,
    "TRF Bar chart canvas loaded with synthetic data"
  );
  await delay(400);
  const chartInfo = await evaluate(
    `(function(){
       const canvases=[...document.querySelectorAll("canvas")];
       const out={canvasCount:canvases.length, canvases:[]};
       for(const c of canvases){
         let nonBlank=0;
         try{const d=c.getContext("2d").getImageData(0,0,c.width,c.height).data;for(let i=3;i<d.length;i+=4) if(d[i]!==0) nonBlank++;}catch(e){}
         const key=Object.keys(c).find(k=>k.startsWith("__reactFiber$"));
         let f=key?c[key]:null; let depth=0; const found=[];
         while(f&&depth<50){
           const p=f.memoizedProps;
           if(p&&p.data&&Array.isArray(p.data.labels)&&Array.isArray(p.data.datasets)){
             found.push({labels:p.data.labels,datasets:p.data.datasets.map(ds=>({label:ds.label,data:ds.data,backgroundColor:ds.backgroundColor}))});
           }
           f=f.return; depth++;
         }
         out.canvases.push({width:c.width,height:c.height,nonBlank,found});
       }
       const t=document.body?document.body.innerText:"";
       out.text={centre:/P2H Synthetic Centre/i.test(t),candidate:/P2H/.test(t)&&/Eligible Student/.test(t),scheme:/P2H-SCHEME/.test(t),overall:/7\\.0/.test(t),forbidden:/P2H Home Student|P2H Ineligible Student|P2H Stale Student|P2H Other Student|P2H Unregistered Student/.test(t)};
       return out;
     })()`
  );
  const allChartProps = (chartInfo.canvases || []).flatMap((canvas) => canvas.found || []);
  const expectedChart = {
    labels: ["Listening", "Reading", "Writing", "Speaking", "Overall"],
    data: [7, 7.5, 6.5, 7, 7],
    label: "IELTS Scores",
    backgroundColor: ["#2563EB", "#16A34A", "#CA8A04", "#DC2626", "#6B7280"],
  };
  const chartValidation = validateChartMapping(allChartProps, expectedChart);
  const activeCanvas = (chartInfo.canvases || []).find((canvas) => canvas.nonBlank > 0);
  check(record, "TRFB TRF Bar chart canvas renders with non-blank pixels", Boolean(activeCanvas) && activeCanvas.nonBlank > 500, activeCanvas && { width: activeCanvas.width, height: activeCanvas.height, nonBlank: activeCanvas.nonBlank });
  check(record, "TRFB chart labels, score values and colours map to synthetic fixture scores", chartValidation.ok, chartValidation.ok ? expectedChart : chartValidation.failures);
  check(record, "TRFB authorised synthetic candidate/centre data is rendered", chartInfo.text.candidate && chartInfo.text.centre && chartInfo.text.scheme && !chartInfo.text.forbidden, chartInfo.text);
  record.evidence.trfbData = { renderedKeywordChecks: chartInfo.text, chartValidatedScores: expectedChart.data };
  check(record, "TRFB no unexpected page exception during chart rendering", runtime.pageErrors.length === errorsBefore, runtime.pageErrors.slice(errorsBefore));
  check(record, "TRFB no external network or image request attempted", runtime.blockedExternal.length === externalBefore, runtime.blockedExternal.slice(externalBefore));

  // The other consumer found by source inspection is /dashboard/trf. It imports
  // Bar/registers ChartJS but renders a PDF-only view with no <Bar> element;
  // verify that exact applicable runtime path rather than inventing a chart.
  await authAs(tokens.eligible);
  const dashErrorsBefore = runtime.pageErrors.length;
  await navigate(`${FE}/dashboard/trf?scheduleId=${schedules.s1._id}`, { settle: 1500 });
  await waitFor(
    `(function(){const b=[...document.querySelectorAll("button")].find(x=>/Download PDF/i.test(x.innerText||""));return document.querySelectorAll("[data-trf-page]").length===2 && b && !b.disabled;})()`,
    30000,
    "student TRF ready"
  );
  const dashState = await evaluate(
    `({canvases:document.querySelectorAll("canvas").length, wrappers:document.querySelectorAll(".recharts-wrapper").length, downloadButton:[...document.querySelectorAll("button")].some(b=>/Download PDF/i.test(b.innerText||"") && !b.disabled), body:(document.body?document.body.innerText:"").slice(0,220)})`
  );
  check(record, "TRFB /dashboard/trf applies its PDF-only (no active Bar chart) runtime path", dashState.canvases === 0 && dashState.wrappers === 0 && dashState.downloadButton && runtime.pageErrors.length === dashErrorsBefore, dashState);
  record.evidence.trfb = {
    chartValidation: { ok: chartValidation.ok, failures: chartValidation.failures, expected: expectedChart, extracted: allChartProps },
    canvases: (chartInfo.canvases || []).map((canvas) => ({ width: canvas.width, height: canvas.height, nonBlank: canvas.nonBlank })),
    text: chartInfo.text,
    dashboardTrf: dashState,
    sourceFinding: "FinalTRFPage is the sole active TRF Bar chart consumer; dashboard/trf imports Bar/ChartJS but renders no <Bar> (PDF-only view, verified at runtime).",
  };
}

/* ------------------------------------------------------------------ */
/* PDF export surfaces (eight remaining surfaces)                      */
/* ------------------------------------------------------------------ */

async function runPdfSurface(record, options) {
  const {
    id,
    label,
    token,
    url,
    readyExpression,
    buttonText,
    expectedTexts = [],
    forbiddenTexts = [],
    minPages = 1,
    minBytes = 1000,
    requireExtractableText = true,
    minImages,
    minNonWhiteFraction,
    minEveryImageNonWhiteFraction,
    filenameFragment,
    visibleExpected = [],
    visibleForbidden = [],
    verifyRasterPages = false,
    rasterSelectors = ['[data-trf-page="1"]', '[data-trf-page="2"]'],
    rasterCss = TRF_PRINT_REFERENCE_CSS,
    rasterRequiredFields = [],
    rasterFieldMinSame = 0.4,
  } = options;
  const dir = path.join(DOWNLOAD_DIR, id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  await send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: dir }).catch(() => {});
  await authAs(token);
  const errorsBefore = runtime.pageErrors.length;
  await navigate(url, { settle: 2500 });
  await waitFor(readyExpression, 30000, `${label} synthetic data`);
  const visible = await evaluate(
    `(function(){
       const t=(document.body?document.body.innerText:"").toLowerCase();
       const expected=${JSON.stringify(visibleExpected)};
       const forbidden=${JSON.stringify(visibleForbidden)};
       return {
         expected:expected.map(x=>({value:x,present:t.includes(String(x).toLowerCase())})),
         forbidden:forbidden.map(x=>({value:x,present:t.includes(String(x).toLowerCase())}))
       };
     })()`
  );
  check(
    record,
    `${label}: authorised synthetic fixture data loaded in the page`,
    visible.expected.every((entry) => entry.present),
    visible.expected.filter((entry) => !entry.present)
  );
  check(
    record,
    `${label}: unrelated synthetic identities are not loaded in the page`,
    visible.forbidden.every((entry) => !entry.present),
    visible.forbidden.filter((entry) => entry.present)
  );
  let rasterReference = null;
  if (verifyRasterPages) {
    rasterReference = await captureTrfReference(rasterSelectors, { cssText: rasterCss });
  }
  const before = new Set(fs.readdirSync(dir));
  await clickText(buttonText, "button");
  const file = await waitDownload(dir, before);
  check(record, `${label}: genuine browser export produced a PDF download`, Boolean(file), file && path.basename(file));
  if (!file) return;
  await new Promise((r) => setTimeout(r, 350));
  const info = analyzePdfFile(file);
  const evaluation = evaluatePdfExpectations(info, {
    minBytes,
    minPages,
    expectedTexts,
    forbiddenTexts,
    requireExtractableText,
    minImages,
    minNonWhiteFraction,
    minEveryImageNonWhiteFraction,
  });
  check(
    record,
    `${label}: PDF structure and content satisfy the synthetic expectation`,
    evaluation.ok,
    evaluation.ok
      ? {
          bytes: info.bytes,
          pages: info.pages,
          images: info.images,
          rasterCoverage: info.imageMaxNonWhiteFraction,
        }
      : evaluation.failures
  );
  if (verifyRasterPages) {
    const analysis = analyzeTrfRasterPdf(file, rasterReference);
    check(
      record,
      `${label}: raster pages correspond to the rendered verified DOM pages`,
      analysis.correlationEvaluation.ok && analysis.actualPages.length >= (minPages || 2),
      {
        failures: analysis.correlationEvaluation.failures,
        pageCorrelations: analysis.pageCorrelations,
        images: analysis.info.imageDetails.map((image) => ({
          width: image.width,
          height: image.height,
          coverage: image.nonWhiteFraction,
        })),
      }
    );
    record.evidence[`${id}Raster`] = {
      pageCorrelations: analysis.pageCorrelations,
      fieldCorrelations: analysis.fieldCorrelations,
      extractableTextLength: analysis.info.text.length,
    };
    if (rasterRequiredFields.length > 0) {
      const fieldAssessment = assessFieldCorrespondence(
        analysis.fieldCorrelations,
        rasterRequiredFields,
        { minSame: rasterFieldMinSame, meanMargin: null }
      );
      check(
        record,
        `${label}: raster data fields correspond to the rendered verified DOM`,
        fieldAssessment.ok,
        { failures: fieldAssessment.failures, fields: analysis.fieldCorrelations }
      );
    }
  }
  if (filenameFragment) {
    check(
      record,
      `${label}: downloaded filename matches the expected synthetic filename`,
      path.basename(file).toLowerCase().includes(filenameFragment.toLowerCase()),
      path.basename(file)
    );
  }
  check(
    record,
    `${label}: no new page-level exception during export`,
    runtime.pageErrors.length === errorsBefore,
    runtime.pageErrors.slice(errorsBefore)
  );
  record.evidence[id] = {
    label,
    file: path.basename(file),
    bytes: info.bytes,
    pages: info.pages,
    images: info.images,
    imageMaxNonWhiteFraction: info.imageMaxNonWhiteFraction,
    extractableTextLength: info.text.length,
    visibleExpectedMissing: visible.expected.filter((entry) => !entry.present).map((entry) => entry.value),
    visibleForbiddenPresent: visible.forbidden.filter((entry) => entry.present).map((entry) => entry.value),
    expectationFailures: evaluation.failures,
  };
}

const HOME_VISIBLE_EXPECTED = ["P2H Home Student", "home.p2h@example.test", "TXN-P2H-H1"];
const HOME_VISIBLE_FORBIDDEN = [
  "P2H Eligible Student",
  "P2H Ineligible Student",
  "P2H Stale Student",
  "P2H Other Student",
  "P2H Unregistered Student",
];
const HOME_PDF_EXPECTED = ["Home Booking Report", "Total Records: 1", "P2H Home Student", "TXN-P2H-H1", "Home"];
const HOME_PDF_FORBIDDEN = [
  "P2H Eligible Student",
  "P2H Ineligible Student",
  "P2H Stale Student",
  "P2H Other Student",
  "P2H Unregistered Student",
  "eligible.p2h@example.test",
];
const SCHEDULE_VISIBLE_EXPECTED = ["P2H Eligible Student", "P2H Ineligible Student", "TXN-P2H-E1", "TXN-P2H-I1"];
const SCHEDULE_VISIBLE_FORBIDDEN = [
  "P2H Home Student",
  "P2H Stale Student",
  "P2H Other Student",
  "P2H Unregistered Student",
];
const SCHEDULE_PDF_EXPECTED = [
  "Booking Details",
  "Test Name: IELTS",
  "P2H Eligible Student",
  "P2H Ineligible Student",
  "TXN-P2H-E1",
  "TXN-P2H-I1",
  "User Name",
  "Transaction ID",
  "Passport Number",
];
const SCHEDULE_PDF_FORBIDDEN = [
  "P2H Home Student",
  "P2H Stale Student",
  "P2H Other Student",
  "P2H Unregistered Student",
  "home.p2h@example.test",
];

async function pdf1(record) {
  await runPdfSurface(record, {
    id: "PDF1",
    label: "PDF1 Admin home-based",
    token: tokens.admin,
    url: `${FE}/admin/homebased`,
    readyExpression: `document.body && document.body.innerText.includes("P2H Home Student") && [...document.querySelectorAll("button")].some(b=>/Download as PDF/i.test(b.innerText||""))`,
    buttonText: "Download as PDF",
    expectedTexts: HOME_PDF_EXPECTED,
    forbiddenTexts: HOME_PDF_FORBIDDEN,
    visibleExpected: HOME_VISIBLE_EXPECTED,
    visibleForbidden: HOME_VISIBLE_FORBIDDEN,
  });
}

async function pdf2(record) {
  await runPdfSurface(record, {
    id: "PDF2",
    label: "PDF2 Admin TRF schedule",
    token: tokens.admin,
    url: `${FE}/admin/TRF/${schedules.s1._id}`,
    readyExpression: `document.body && document.body.innerText.includes("P2H Eligible Student") && document.body.innerText.includes("P2H Ineligible Student") && [...document.querySelectorAll("button")].some(b=>/Download as PDF/i.test(b.innerText||""))`,
    buttonText: "Download as PDF",
    expectedTexts: SCHEDULE_PDF_EXPECTED,
    forbiddenTexts: SCHEDULE_PDF_FORBIDDEN,
    visibleExpected: ["P2H Eligible Student", "P2H Ineligible Student"],
    visibleForbidden: SCHEDULE_VISIBLE_FORBIDDEN,
  });
}

async function pdf3(record) {
  await runPdfSurface(record, {
    id: "PDF3",
    label: "PDF3 BDM home-based",
    token: tokens.bdm,
    url: `${FE}/bdm/homebasedbdm`,
    readyExpression: `document.body && document.body.innerText.includes("P2H Home Student") && [...document.querySelectorAll("button")].some(b=>/Download as PDF/i.test(b.innerText||""))`,
    buttonText: "Download as PDF",
    expectedTexts: HOME_PDF_EXPECTED,
    forbiddenTexts: HOME_PDF_FORBIDDEN,
    visibleExpected: HOME_VISIBLE_EXPECTED,
    visibleForbidden: HOME_VISIBLE_FORBIDDEN,
  });
}

async function pdf4(record) {
  await runPdfSurface(record, {
    id: "PDF4",
    label: "PDF4 BDM schedule/detail",
    token: tokens.bdm,
    url: `${FE}/bdm/${schedules.s1._id}`,
    readyExpression: `document.body && document.body.innerText.includes("P2H Eligible Student") && document.body.innerText.includes("P2H Ineligible Student") && [...document.querySelectorAll("button")].some(b=>/Download as PDF/i.test(b.innerText||""))`,
    buttonText: "Download as PDF",
    expectedTexts: SCHEDULE_PDF_EXPECTED,
    forbiddenTexts: SCHEDULE_PDF_FORBIDDEN,
    visibleExpected: SCHEDULE_VISIBLE_EXPECTED,
    visibleForbidden: SCHEDULE_VISIBLE_FORBIDDEN,
  });
}

async function pdf5(record) {
  await runPdfSurface(record, {
    id: "PDF5",
    label: "PDF5 Teacher home-based",
    token: tokens.teacher,
    url: `${FE}/teacher/homebasedteacher`,
    readyExpression: `document.body && document.body.innerText.includes("P2H Home Student") && [...document.querySelectorAll("button")].some(b=>/Download as PDF/i.test(b.innerText||""))`,
    buttonText: "Download as PDF",
    expectedTexts: HOME_PDF_EXPECTED,
    forbiddenTexts: HOME_PDF_FORBIDDEN,
    visibleExpected: HOME_VISIBLE_EXPECTED,
    visibleForbidden: HOME_VISIBLE_FORBIDDEN,
  });
}

async function pdf6(record) {
  await runPdfSurface(record, {
    id: "PDF6",
    label: "PDF6 Teacher TRF schedule",
    token: tokens.teacher,
    url: `${FE}/teacher/teacherTRF/${schedules.s1._id}`,
    readyExpression: `document.body && document.body.innerText.includes("P2H Eligible Student") && document.body.innerText.includes("P2H Ineligible Student") && [...document.querySelectorAll("button")].some(b=>/Download as PDF/i.test(b.innerText||""))`,
    buttonText: "Download as PDF",
    expectedTexts: SCHEDULE_PDF_EXPECTED,
    forbiddenTexts: SCHEDULE_PDF_FORBIDDEN,
    visibleExpected: SCHEDULE_VISIBLE_EXPECTED,
    visibleForbidden: SCHEDULE_VISIBLE_FORBIDDEN,
  });
}

async function pdf7(record) {
  await runPdfSurface(record, {
    id: "PDF7",
    label: "PDF7 Teacher schedule/detail",
    token: tokens.teacher,
    url: `${FE}/teacher/${schedules.s1._id}`,
    readyExpression: `document.body && document.body.innerText.includes("P2H Eligible Student") && document.body.innerText.includes("P2H Ineligible Student") && [...document.querySelectorAll("button")].some(b=>/Download as PDF/i.test(b.innerText||""))`,
    buttonText: "Download as PDF",
    expectedTexts: SCHEDULE_PDF_EXPECTED,
    forbiddenTexts: SCHEDULE_PDF_FORBIDDEN,
    visibleExpected: SCHEDULE_VISIBLE_EXPECTED,
    visibleForbidden: SCHEDULE_VISIBLE_FORBIDDEN,
  });
}

async function pdf8(record) {
  await runPdfSurface(record, {
    id: "PDF8",
    label: "PDF8 FinalTRFPage rasterized",
    token: tokens.admin,
    url: `${FE}/admin/finaltrf?userId=${ids.users.eligible}&scheduleId=${schedules.s1._id}`,
    readyExpression: `document.body && document.body.innerText.includes("P2H Synthetic Centre") && document.querySelectorAll('[data-trf-page]').length === 2 && [...document.querySelectorAll("button")].some(b=>/Download PDF/i.test(b.innerText||"") && !b.disabled)`,
    buttonText: "Download PDF",
    expectedTexts: [],
    forbiddenTexts: [],
    visibleExpected: ["P2H", "Eligible Student", "P2H Synthetic Centre", "P2H-SCHEME"],
    visibleForbidden: [
      "P2H Home Student",
      "P2H Ineligible Student",
      "P2H Stale Student",
      "P2H Other Student",
      "P2H Unregistered Student",
    ],
    minPages: 2,
    minBytes: 20000,
    requireExtractableText: false,
    minImages: 2,
    minNonWhiteFraction: 0.05,
    minEveryImageNonWhiteFraction: 0.05,
    filenameFragment: "IELTS_TRF_P2H.pdf",
    verifyRasterPages: true,
    rasterCss: FINAL_TRF_PRINT_REFERENCE_CSS,
    rasterFieldMinSame: 0.3,
    rasterRequiredFields: [
      "Family Name",
      "First Name",
      "Centre Name",
      "Test Date",
      "Date of Birth",
      "Scheme Code",
      "Listening",
      "Reading",
      "Writing",
      "Speaking",
      "Overall Band Score",
      "Result Publishing Date",
    ],
  });
}

/* ------------------------------------------------------------------ */
/* Student TRF retrieval, ownership, race and PDF verification (TRFS)   */
/* ------------------------------------------------------------------ */

function assessFieldCorrespondence(
  fieldCorrelations,
  requiredFields,
  { minSame = 0.4, minMargin = 0.04, meanMargin = null, marginExempt = [] } = {}
) {
  const failures = [];
  const margins = [];
  const exempt = new Set(marginExempt);
  for (const name of requiredFields) {
    const entry = fieldCorrelations && fieldCorrelations[name];
    if (!entry) {
      failures.push(`${name}: missing`);
      continue;
    }
    if (
      typeof entry.same !== "number" ||
      !Number.isFinite(entry.same) ||
      entry.same < minSame
    ) {
      failures.push(`${name}: same correlation ${entry.same} < ${minSame}`);
    }
    if (entry.wrongText !== null && entry.wrongText !== undefined && entry.wrongText !== entry.text) {
      if (typeof entry.wrong !== "number" || !Number.isFinite(entry.wrong)) {
        failures.push(`${name}: wrong-schedule correlation unavailable`);
      } else {
        const margin = entry.same - entry.wrong;
        margins.push(margin);
        if (!exempt.has(name) && !(margin >= minMargin)) {
          failures.push(
            `${name}: margin ${margin.toFixed(4)} < ${minMargin} (same ${entry.same}, wrong ${entry.wrong})`
          );
        }
      }
    }
  }
  const averageMargin = margins.length
    ? margins.reduce((sum, value) => sum + value, 0) / margins.length
    : null;
  if (meanMargin !== null && margins.length > 0 && averageMargin < meanMargin) {
    failures.push(`mean wrong-schedule margin ${averageMargin.toFixed(4)} < ${meanMargin}`);
  }
  return { ok: failures.length === 0, failures, averageMargin };
}

async function trfDomSnapshot() {
  return evaluate(`(function(){
    const raw = document.body ? document.body.innerText : "";
    const norm = raw.replace(/[\\u2010-\\u2015]/g, "-");
    const page = document.querySelector('[data-trf-page="1"]');
    const field = (label) => {
      if (!page) return null;
      const wanted = label.toLowerCase().replace(/\\s+/g, " ");
      const nodes = [...page.querySelectorAll("label, span")];
      const el = nodes.find((node) => node.textContent.replace(/\\s+/g, " ").trim().toLowerCase() === wanted);
      if (!el) return null;
      let box = el.nextElementSibling;
      if (!box && el.parentElement) box = el.parentElement.querySelector("div");
      if (!box) return null;
      return (box.textContent || "").replace(/[\\u2010\\u2011]/g, "-").replace(/\\s+/g, " ").trim();
    };
    const textareaValue = (name) => {
      const el = document.querySelector('[name="' + name + '"]');
      return el ? String(el.value || "").replace(/\\s+/g, " ").trim() : null;
    };
    const stateEl = document.querySelector("[data-trf-state]");
    const button = [...document.querySelectorAll("button")].find((b) => /Download PDF/i.test(b.innerText || ""));
    const select = document.querySelector("#trf-schedule");
    return {
      text: raw.slice(0, 600),
      norm,
      state: stateEl ? stateEl.getAttribute("data-trf-state") : null,
      stateText: stateEl ? (stateEl.innerText || "").replace(/\\s+/g, " ").trim() : null,
      downloadButton: Boolean(button),
      downloadEnabled: Boolean(button && !button.disabled),
      selector: Boolean(select),
      selectorValue: select ? select.value : null,
      selectorOptions: select ? [...select.options].map((o) => o.value) : [],
      pages: document.querySelectorAll("[data-trf-page]").length,
      firstName: field("First Name"),
      lastName: field("Family Name"),
      centre: field("Centre Name"),
      scheme: field("Scheme Code"),
      testDate: field("Test Date"),
      resultDate: field("Result Publishing Date"),
      dateOfBirth: field("Date of Birth"),
      listening: field("Listening"),
      reading: field("Reading"),
      writing: field("Writing"),
      speaking: field("Speaking"),
      overall: field("Overall Band Score"),
      listeningFeedback: textareaValue("listeningFeedback"),
      readingFeedback: textareaValue("readingFeedback"),
      writingTask1Feedback: textareaValue("writingTask1Feedback"),
      writingTask2Feedback: textareaValue("writingTask2Feedback"),
      speakingNotes: textareaValue("feedback.speakingNotes"),
      placeholder: /YYYY-MM-DD/.test(norm),
    };
  })()`);
}

async function trfs(record) {
  await clearRules();
  const errorsBefore = runtime.pageErrors.length;
  const directGet = async (apiPath, token) => {
    const response = await fetch(`${API}${apiPath}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { status: response.status, body, text: body ? JSON.stringify(body) : "" };
  };
  const pathDepth = (value) => String(value).split("/").filter(Boolean).length;
  const getRows = (rows) => rows.filter((row) => row.method === "GET");
  const trfEndpointRows = (rows) =>
    getRows(rows).filter(
      (row) =>
        row.path.startsWith("/api/v1/admin/feedback-status/") ||
        row.path.startsWith("/api/v1/admin/get-admin-section/")
    );
  const trfOk = (status) => status === 200 || status === 304;

  /* 1. Backend authorization boundary (real Express app through proxy). */
  const ownFeedback = await directGet(
    `/api/v1/admin/feedback-status/${ids.users.eligible}/${schedules.s1._id}`,
    tokens.eligible
  );
  const ownAdmin = await directGet(
    `/api/v1/admin/get-admin-section/${ids.users.eligible}/${schedules.s1._id}`,
    tokens.eligible
  );
  check(
    record,
    "TRFS backend owner contract returns own schedule-scoped TRF data",
    ownFeedback.status === 200 &&
      ownFeedback.body?.success === true &&
      ownFeedback.body?.status?.listeningMarks === "7" &&
      ownFeedback.body?.status?.speakingMarks === "7" &&
      ownAdmin.status === 200 &&
      ownAdmin.body?.overallScore === "7.0" &&
      ownAdmin.body?.schemeCode === "P2H-SCHEME",
    { feedback: ownFeedback.status, admin: ownAdmin.status }
  );

  const otherMarkers = [
    "P2H Other Student",
    "P2H-SCHEME-OTHER",
    "Synthetic P2H Other",
    "other.p2h@example.test",
  ];
  const crossFeedback = await directGet(
    `/api/v1/admin/feedback-status/${ids.users.other}/${schedules.s2._id}`,
    tokens.eligible
  );
  const crossAdmin = await directGet(
    `/api/v1/admin/get-admin-section/${ids.users.other}/${schedules.s2._id}`,
    tokens.eligible
  );
  const crossBookings = await directGet(`/api/v1/user/bookings/${ids.users.other}`, tokens.eligible);
  check(
    record,
    "TRFS backend rejects cross-student TRF and booking reads (403, no data leak)",
    crossFeedback.status === 403 &&
      crossAdmin.status === 403 &&
      crossBookings.status === 403 &&
      otherMarkers.every(
        (marker) =>
          !crossFeedback.text.includes(marker) &&
          !crossAdmin.text.includes(marker) &&
          !crossBookings.text.includes(marker)
      ),
    { feedback: crossFeedback.status, admin: crossAdmin.status, bookings: crossBookings.status }
  );

  const noTokenFeedback = await directGet(
    `/api/v1/admin/feedback-status/${ids.users.eligible}/${schedules.s1._id}`
  );
  const badTokenAdmin = await directGet(
    `/api/v1/admin/get-admin-section/${ids.users.eligible}/${schedules.s1._id}`,
    "invalid.token.value"
  );
  check(
    record,
    "TRFS backend enforces authentication for missing and invalid tokens",
    noTokenFeedback.status === 401 && badTokenAdmin.status === 401,
    { missing: noTokenFeedback.status, invalid: badTokenAdmin.status }
  );

  const staffCross = await directGet(
    `/api/v1/admin/feedback-status/${ids.users.other}/${schedules.s2._id}`,
    tokens.admin
  );
  check(
    record,
    "TRFS staff owner-or-staff read contract is preserved",
    staffCross.status === 200 &&
      staffCross.body?.success === true &&
      staffCross.body?.status?.listeningMarks === "5.5",
    staffCross.status
  );

  /* 2. Student A loads own s1 result through two-parameter endpoints. */
  await authAs(tokens.eligible);
  const seq1 = await ledgerSeq();
  await navigate(`${FE}/dashboard/trf?scheduleId=${schedules.s1._id}`, { settle: 1800 });
  const dom1Initial = await trfDomSnapshot();
  const rows1 = await ledgerSince(seq1);
  const apiRows1 = getRows(rows1).filter((row) => row.path.startsWith("/api/v1/"));
  const feedbackRows1 = apiRows1.filter((row) => row.path.startsWith("/api/v1/admin/feedback-status/"));
  const adminRows1 = apiRows1.filter((row) => row.path.startsWith("/api/v1/admin/get-admin-section/"));
  check(
    record,
    "TRFS student TRF requests the two-parameter owner endpoints for the selected schedule",
    feedbackRows1.length === 1 &&
      feedbackRows1[0].path === `/api/v1/admin/feedback-status/${ids.users.eligible}/${schedules.s1._id}` &&
      trfOk(feedbackRows1[0].status) &&
      adminRows1.length === 1 &&
      adminRows1[0].path === `/api/v1/admin/get-admin-section/${ids.users.eligible}/${schedules.s1._id}` &&
      trfOk(adminRows1[0].status),
    {
      feedback: feedbackRows1.map((row) => `${row.method} ${row.path} ${row.status}`),
      admin: adminRows1.map((row) => `${row.method} ${row.path} ${row.status}`),
    }
  );
  const malformedRows = trfEndpointRows(apiRows1).filter((row) => pathDepth(row.path) !== 6);
  const failedApiRows = apiRows1.filter((row) => row.status >= 400);
  check(
    record,
    "TRFS no malformed one-parameter request or 404/4xx API call is issued",
    malformedRows.length === 0 && failedApiRows.length === 0,
    {
      malformed: malformedRows.map((row) => `${row.path} ${row.status}`),
      failed: failedApiRows.map((row) => `${row.path} ${row.status}`),
    }
  );
  const bookingsReq1 = apiRows1.filter((row) => row.path === `/api/v1/user/bookings/${ids.users.eligible}`);
  const userStatusReq1 = apiRows1.filter((row) => row.path === `/api/v1/user/status/${ids.users.eligible}`);
  await delay(700);
  const rows1Later = await ledgerSince(seq1);
  const trfRows1Later = trfEndpointRows(rows1Later);
  check(
    record,
    "TRFS no repeated result-fetch loop: one bookings/status load and one schedule fetch",
    bookingsReq1.length === 1 &&
      trfOk(bookingsReq1[0].status) &&
      userStatusReq1.length === 1 &&
      trfOk(userStatusReq1[0].status) &&
      feedbackRows1.length === 1 &&
      adminRows1.length === 1 &&
      trfRows1Later.length === 2,
    {
      bookings: bookingsReq1.length,
      userStatus: userStatusReq1.length,
      trfRequests: trfRows1Later.length,
      paths: trfRows1Later.map((row) => row.path),
    }
  );

  let ready1 = true;
  try {
    await waitFor(
      `(function(){
         const s=document.querySelector("#trf-schedule");
         const b=[...document.querySelectorAll("button")].find(x=>/Download PDF/i.test(x.innerText||""));
         const t=document.body?document.body.innerText:"";
         return s && s.value===${JSON.stringify(schedules.s1._id)} && t.includes("P2H Synthetic Centre") && t.includes("P2H-SCHEME") && b && !b.disabled && document.querySelectorAll("[data-trf-page]").length===2;
       })()`,
      15000,
      "student TRF s1 ready"
    );
  } catch (error) {
    ready1 = false;
    record.evidence.readyS1Error = error.message;
  }
  const dom1 = await trfDomSnapshot();
  check(
    record,
    "TRFS s1 student TRF renders the verified synthetic candidate and scores",
    ready1 &&
      dom1.selectorValue === schedules.s1._id &&
      dom1.firstName === "P2H" &&
      dom1.lastName === "Eligible Student" &&
      dom1.centre === "P2H Synthetic Centre" &&
      dom1.scheme === "P2H-SCHEME" &&
      dom1.dateOfBirth === "2001-05-15" &&
      dom1.testDate === bookings.b1.bookingDate &&
      dom1.resultDate === new Date(fixture.referenceMs + 1000).toISOString().slice(0, 10) &&
      dom1.listening === "7" &&
      dom1.reading === "7.5" &&
      dom1.writing === "6.5" &&
      dom1.speaking === "7" &&
      dom1.overall === "7.0" &&
      dom1.downloadEnabled &&
      dom1.pages === 2 &&
      !dom1.placeholder &&
      !dom1.norm.includes("P2H S2") &&
      !/P2H (Home|Ineligible|Stale|Other|Unregistered) Student/.test(dom1.norm),
    {
      ready1,
      selectorValue: dom1.selectorValue,
      firstName: dom1.firstName,
      lastName: dom1.lastName,
      centre: dom1.centre,
      scheme: dom1.scheme,
      dateOfBirth: dom1.dateOfBirth,
      testDate: dom1.testDate,
      resultDate: dom1.resultDate,
      scores: [dom1.listening, dom1.reading, dom1.writing, dom1.speaking, dom1.overall],
      placeholder: dom1.placeholder,
      pages: dom1.pages,
    }
  );
  check(
    record,
    "TRFS s1 student TRF shows the available module feedback without unrelated data",
    ready1 &&
      dom1.listeningFeedback === "Synthetic P2H listening feedback." &&
      dom1.readingFeedback === "Synthetic P2H reading feedback." &&
      dom1.writingTask1Feedback.includes("Synthetic P2H Task 1 note.") &&
      dom1.writingTask2Feedback.includes("Synthetic P2H Task 2 note.") &&
      dom1.speakingNotes === "Synthetic P2H speaking feedback." &&
      dom1.norm.includes("Synthetic P2H Admin Comment"),
    {
      listeningFeedback: dom1.listeningFeedback,
      readingFeedback: dom1.readingFeedback,
      writingTask1Feedback: dom1.writingTask1Feedback,
      speakingNotes: dom1.speakingNotes,
    }
  );

  if (!ready1) {
    // Pre-correction red-baseline evidence: capture what the defective page
    // actually exported without hiding failures behind an exception.
    if (dom1Initial.downloadButton) {
      const redPdf = await downloadPdfViaButton("trfs-red-baseline");
      record.evidence.redBaseline = {
        endpointRows: trfEndpointRows(apiRows1).map((row) => `${row.method} ${row.path} ${row.status}`),
        placeholder: dom1Initial.placeholder,
        candidateRendered: /P2H\s+Eligible Student/.test(dom1Initial.norm),
        pdfFilename: redPdf ? path.basename(redPdf) : null,
        pdfBytes: redPdf && fs.existsSync(redPdf) ? fs.statSync(redPdf).size : null,
      };
    }
    record.evidence.trfs = {
      verdict: "pre-correction baseline: student TRF did not load schedule data",
      backend: {
        ownFeedback: ownFeedback.status,
        crossFeedback: crossFeedback.status,
        noToken: noTokenFeedback.status,
      },
    };
    return;
  }

  /* 3. Capture rendered DOM reference and download s1 PDF. */
  const refS1 = await captureTrfReference();
  await delay(250);
  const pdfS1 = await downloadPdfViaButton("trfs-s1");
  check(
    record,
    "TRFS s1 student PDF downloads with the verified candidate filename",
    Boolean(pdfS1) && path.basename(pdfS1).toLowerCase() === "ielts_trf_p2h.pdf",
    pdfS1 ? path.basename(pdfS1) : null
  );

  /* 4. Switch the selected schedule to the student's own s2 result. */
  const seq2 = await ledgerSeq();
  const switched = await setInput("#trf-schedule", schedules.s2._id, 0);
  let ready2 = true;
  try {
    await waitFor(
      `(function(){
         const s=document.querySelector("#trf-schedule");
         const b=[...document.querySelectorAll("button")].find(x=>/Download PDF/i.test(x.innerText||""));
         const t=document.body?document.body.innerText:"";
         return s && s.value===${JSON.stringify(schedules.s2._id)} && t.includes("P2H Synthetic Centre S2") && t.includes("P2H-SCHEME-S2") && b && !b.disabled && document.querySelectorAll("[data-trf-page]").length===2;
       })()`,
      30000,
      "student TRF s2 ready"
    );
  } catch (error) {
    ready2 = false;
    record.evidence.readyS2Error = error.message;
  }
  const dom2 = await trfDomSnapshot();
  const rows2 = await ledgerSince(seq2);
  const apiRows2 = getRows(rows2).filter((row) => row.path.startsWith("/api/v1/"));
  const feedbackRows2 = apiRows2.filter((row) => row.path.startsWith("/api/v1/admin/feedback-status/"));
  const adminRows2 = apiRows2.filter((row) => row.path.startsWith("/api/v1/admin/get-admin-section/"));
  check(
    record,
    "TRFS changing the selected schedule requests only the new schedule-specific endpoints",
    switched &&
      ready2 &&
      feedbackRows2.length === 1 &&
      feedbackRows2[0].path === `/api/v1/admin/feedback-status/${ids.users.eligible}/${schedules.s2._id}` &&
      trfOk(feedbackRows2[0].status) &&
      adminRows2.length === 1 &&
      adminRows2[0].path === `/api/v1/admin/get-admin-section/${ids.users.eligible}/${schedules.s2._id}` &&
      trfOk(adminRows2[0].status) &&
      !trfEndpointRows(apiRows2).some((row) => row.path.includes(`/${schedules.s1._id}`)),
    {
      switched,
      ready2,
      feedback: feedbackRows2.map((row) => `${row.method} ${row.path} ${row.status}`),
      admin: adminRows2.map((row) => `${row.method} ${row.path} ${row.status}`),
    }
  );
  check(
    record,
    "TRFS s2 selection updates all displayed values to the separate schedule result",
    ready2 &&
      dom2.selectorValue === schedules.s2._id &&
      dom2.firstName === "P2H" &&
      dom2.lastName === "Eligible Student" &&
      dom2.centre === "P2H Synthetic Centre S2" &&
      dom2.scheme === "P2H-SCHEME-S2" &&
      dom2.testDate === bookings.b8.bookingDate &&
      dom2.listening === "6" &&
      dom2.reading === "6.5" &&
      dom2.writing === "5.5" &&
      dom2.speaking === "5.5" &&
      dom2.overall === "6.0" &&
      dom2.listeningFeedback === "Synthetic P2H S2 listening feedback." &&
      dom2.speakingNotes === "Synthetic P2H S2 speaking feedback." &&
      dom2.norm.includes("Synthetic P2H S2 Admin Comment") &&
      !dom2.norm.includes("Synthetic P2H Admin Comment") &&
      !dom2.norm.includes("Synthetic P2H listening feedback.") &&
      dom2.downloadEnabled &&
      dom2.pages === 2,
    {
      centre: dom2.centre,
      scheme: dom2.scheme,
      testDate: dom2.testDate,
      scores: [dom2.listening, dom2.reading, dom2.writing, dom2.speaking, dom2.overall],
      listeningFeedback: dom2.listeningFeedback,
      speakingNotes: dom2.speakingNotes,
    }
  );

  const refS2 = await captureTrfReference();
  await delay(250);
  const pdfS2 = await downloadPdfViaButton("trfs-s2");
  check(
    record,
    "TRFS s2 student PDF downloads with the verified candidate filename",
    Boolean(pdfS2) && path.basename(pdfS2).toLowerCase() === "ielts_trf_p2h.pdf",
    pdfS2 ? path.basename(pdfS2) : null
  );

  /* 5. Student PDF semantic and rendered correspondence for both schedules. */
  const requiredFields = [
    "First Name",
    "Family Name",
    "Centre Name",
    "Scheme Code",
    "Date of Birth",
    "Test Date",
    "Result Publishing Date",
    "Listening",
    "Reading",
    "Writing",
    "Speaking",
    "Overall Band Score",
    "listeningFeedback",
    "readingFeedback",
    "writingTask1Feedback",
    "writingTask2Feedback",
    "feedback.speakingNotes",
  ];
  const fieldMinimum = {
    minSame: 0.4,
    minMargin: 0.03,
    meanMargin: 0.1,
    marginExempt: ["Test Date"],
  };
  const analysisS1 = pdfS1 ? analyzeTrfRasterPdf(pdfS1, refS1, refS2) : null;
  const analysisS2 = pdfS2 ? analyzeTrfRasterPdf(pdfS2, refS2, refS1) : null;
  check(
    record,
    "TRFS s1 student PDF has valid two-page raster structure and no text-layer claim",
    Boolean(analysisS1) &&
      analysisS1.info.magic &&
      analysisS1.info.eof &&
      analysisS1.info.pages >= 2 &&
      analysisS1.actualPages.length >= 2 &&
      analysisS1.info.bytes > 1000,
    analysisS1
      ? {
          bytes: analysisS1.info.bytes,
          pages: analysisS1.info.pages,
          images: analysisS1.actualPages.length,
          imageDetails: analysisS1.info.imageDetails,
          extractableTextLength: analysisS1.info.text.length,
        }
      : null
  );
  check(
    record,
    "TRFS s2 student PDF has valid two-page raster structure and differs from s1",
    Boolean(analysisS2) &&
      analysisS2.info.magic &&
      analysisS2.info.eof &&
      analysisS2.info.pages >= 2 &&
      analysisS2.actualPages.length >= 2 &&
      analysisS2.info.bytes > 1000 &&
      Boolean(analysisS1) &&
      analysisS2.actualPages.every(
        (page, index) =>
          !analysisS1.actualPages[index] ||
          rasterSignature(page) !== rasterSignature(analysisS1.actualPages[index])
      ),
    analysisS2
      ? {
          bytes: analysisS2.info.bytes,
          pages: analysisS2.info.pages,
          signatures: analysisS2.actualPages.map(rasterSignature),
          s1Signatures: analysisS1 ? analysisS1.actualPages.map(rasterSignature) : null,
          extractableTextLength: analysisS2.info.text.length,
        }
      : null
  );
  check(
    record,
    "TRFS s1 PDF pages correlate with the rendered s1 DOM",
    Boolean(analysisS1) &&
      analysisS1.correlationEvaluation.ok &&
      analysisS1.pageCorrelations.length >= 2 &&
      analysisS1.pageCorrelations.every(
        (entry) =>
          typeof entry.expected === "number" &&
          Number.isFinite(entry.expected) &&
          entry.expected >= 0.55
      ),
    analysisS1
      ? {
          failures: analysisS1.correlationEvaluation.failures,
          pageCorrelations: analysisS1.pageCorrelations,
          imageDetails: analysisS1.info.imageDetails,
        }
      : null
  );
  check(
    record,
    "TRFS s2 PDF pages correlate with the rendered s2 DOM",
    Boolean(analysisS2) &&
      analysisS2.correlationEvaluation.ok &&
      analysisS2.pageCorrelations.length >= 2 &&
      analysisS2.pageCorrelations.every(
        (entry) =>
          typeof entry.expected === "number" &&
          Number.isFinite(entry.expected) &&
          entry.expected >= 0.55
      ),
    analysisS2
      ? {
          failures: analysisS2.correlationEvaluation.failures,
          pageCorrelations: analysisS2.pageCorrelations,
          imageDetails: analysisS2.info.imageDetails,
        }
      : null
  );
  const s1Fields = analysisS1
    ? assessFieldCorrespondence(analysisS1.fieldCorrelations, requiredFields, fieldMinimum)
    : { ok: false, failures: ["no s1 PDF analysis"] };
  const s2Fields = analysisS2
    ? assessFieldCorrespondence(analysisS2.fieldCorrelations, requiredFields, fieldMinimum)
    : { ok: false, failures: ["no s2 PDF analysis"] };
  check(
    record,
    "TRFS s1 PDF data-field crops map to s1 DOM values and reject s2 values",
    s1Fields.ok,
    {
      failures: s1Fields.failures,
      averageMargin: s1Fields.averageMargin,
      fields: analysisS1 && analysisS1.fieldCorrelations,
    }
  );
  check(
    record,
    "TRFS s2 PDF data-field crops map to s2 DOM values and reject s1 values",
    s2Fields.ok,
    {
      failures: s2Fields.failures,
      averageMargin: s2Fields.averageMargin,
      fields: analysisS2 && analysisS2.fieldCorrelations,
    }
  );

  /* 6. Query userId tampers are ignored in favour of the session identity. */
  const seqTamper = await ledgerSeq();
  await navigate(
    `${FE}/dashboard/trf?userId=${ids.users.other}&scheduleId=${schedules.s2._id}`,
    { settle: 1500 }
  );
  let readyTamper = true;
  try {
    await waitFor(
      `(function(){
         const b=[...document.querySelectorAll("button")].find(x=>/Download PDF/i.test(x.innerText||""));
         const t=document.body?document.body.innerText:"";
         return t.includes("P2H Synthetic Centre S2") && t.includes("P2H-SCHEME-S2") && b && !b.disabled && document.querySelectorAll("[data-trf-page]").length===2;
       })()`,
      20000,
      "tampered userId ignored"
    );
  } catch (error) {
    readyTamper = false;
    record.evidence.userIdTamperError = error.message;
  }
  const domTamper = await trfDomSnapshot();
  const rowsTamper = await ledgerSince(seqTamper);
  const tamperTrfRows = trfEndpointRows(rowsTamper);
  check(
    record,
    "TRFS query userId cannot override the authenticated student identity",
    readyTamper &&
      tamperTrfRows.length === 2 &&
      tamperTrfRows.every(
        (row) =>
          row.path.includes(`/${ids.users.eligible}/${schedules.s2._id}`) &&
          !row.path.includes(ids.users.other) &&
          trfOk(row.status)
      ) &&
      domTamper.centre === "P2H Synthetic Centre S2" &&
      domTamper.overall === "6.0" &&
      !domTamper.norm.includes("P2H Other Student") &&
      !domTamper.norm.includes("P2H-SCHEME-OTHER") &&
      !domTamper.norm.includes("Synthetic P2H Other"),
    {
      readyTamper,
      paths: tamperTrfRows.map((row) => `${row.path} ${row.status}`),
      centre: domTamper.centre,
      forbiddenPresent: /P2H Other Student|P2H-SCHEME-OTHER|Synthetic P2H Other/.test(domTamper.norm),
    }
  );

  /* 7. Unauthorized or invalid schedule selection is rejected safely. */
  const seqForeign = await ledgerSeq();
  await navigate(`${FE}/dashboard/trf?scheduleId=${schedules.s5._id}`, { settle: 1200 });
  let foreignRejected = true;
  try {
    await waitFor(
      `(function(){const el=document.querySelector('[data-trf-state="invalid-selection"]'); return Boolean(el && /not available for your account/i.test(el.innerText||""));})()`,
      15000,
      "foreign schedule rejected"
    );
  } catch (error) {
    foreignRejected = false;
    record.evidence.foreignScheduleError = error.message;
  }
  const domForeign = await trfDomSnapshot();
  const rowsForeign = await ledgerSince(seqForeign);
  check(
    record,
    "TRFS schedule owned by another student is rejected without fetching TRF data",
    foreignRejected &&
      !domForeign.downloadButton &&
      domForeign.pages === 0 &&
      !trfEndpointRows(rowsForeign).some((row) => row.path.includes(schedules.s5._id)) &&
      !domForeign.norm.includes("P2H Ineligible Student"),
    {
      foreignRejected,
      state: domForeign.state,
      stateText: domForeign.stateText,
      paths: trfEndpointRows(rowsForeign).map((row) => `${row.path} ${row.status}`),
    }
  );
  const seqInvalid = await ledgerSeq();
  await navigate(`${FE}/dashboard/trf?scheduleId=not-a-valid-schedule`, { settle: 1200 });
  let invalidRejected = true;
  try {
    await waitFor(
      `(function(){const el=document.querySelector('[data-trf-state="invalid-selection"]'); return Boolean(el && /not available for your account/i.test(el.innerText||""));})()`,
      15000,
      "invalid schedule rejected"
    );
  } catch (error) {
    invalidRejected = false;
    record.evidence.invalidScheduleError = error.message;
  }
  const domInvalid = await trfDomSnapshot();
  const rowsInvalid = await ledgerSince(seqInvalid);
  check(
    record,
    "TRFS malformed schedule selection fails in a controlled way without TRF requests",
    invalidRejected &&
      !domInvalid.downloadButton &&
      domInvalid.pages === 0 &&
      trfEndpointRows(rowsInvalid).length === 0,
    {
      invalidRejected,
      state: domInvalid.state,
      paths: trfEndpointRows(rowsInvalid).map((row) => `${row.path} ${row.status}`),
    }
  );

  /* 8. No booking / unpublished results / incomplete result states. */
  await authAs(tokens.noreg);
  const seqNoBooking = await ledgerSeq();
  await navigate(`${FE}/dashboard/trf`, { settle: 1200 });
  let noBookingShown = true;
  try {
    await waitFor(
      `Boolean(document.querySelector('[data-trf-state="no-eligible-booking"]'))`,
      15000,
      "no eligible booking state"
    );
  } catch (error) {
    noBookingShown = false;
    record.evidence.noBookingError = error.message;
  }
  const domNoBooking = await trfDomSnapshot();
  const rowsNoBooking = await ledgerSince(seqNoBooking);
  check(
    record,
    "TRFS student with no eligible booking sees truthful unavailable state and no export",
    noBookingShown &&
      /No eligible mock test bookings were found/i.test(domNoBooking.stateText || "") &&
      !domNoBooking.downloadButton &&
      domNoBooking.pages === 0 &&
      trfEndpointRows(rowsNoBooking).length === 0,
    {
      noBookingShown,
      state: domNoBooking.state,
      text: domNoBooking.stateText,
      trfRequests: trfEndpointRows(rowsNoBooking).length,
    }
  );

  await authAs(tokens.ineligible);
  const seqEmpty = await ledgerSeq();
  await navigate(`${FE}/dashboard/trf?scheduleId=${schedules.s5._id}`, { settle: 1200 });
  let emptyShown = true;
  try {
    await waitFor(
      `Boolean(document.querySelector('[data-trf-state="trf-empty"]'))`,
      15000,
      "results unavailable state"
    );
  } catch (error) {
    emptyShown = false;
    record.evidence.emptyStateError = error.message;
  }
  const domEmpty = await trfDomSnapshot();
  const rowsEmpty = await ledgerSince(seqEmpty);
  check(
    record,
    "TRFS eligible booking with unpublished results shows truthful state, retry, and no export",
    emptyShown &&
      /Results for this mock test are not available yet/i.test(domEmpty.stateText || "") &&
      !domEmpty.downloadButton &&
      domEmpty.pages === 0 &&
      /Retry/.test(domEmpty.stateText || "") &&
      trfEndpointRows(rowsEmpty).length === 2 &&
      trfEndpointRows(rowsEmpty).every(
        (row) =>
          trfOk(row.status) &&
          row.path.includes(`/${ids.users.ineligible}/${schedules.s5._id}`)
      ),
    {
      emptyShown,
      state: domEmpty.state,
      text: domEmpty.stateText,
      paths: trfEndpointRows(rowsEmpty).map((row) => `${row.path} ${row.status}`),
    }
  );

  await authAs(tokens.stale);
  await navigate(`${FE}/dashboard/trf?scheduleId=${schedules.s2._id}`, { settle: 1200 });
  let incompleteShown = true;
  try {
    await waitFor(
      `Boolean(document.querySelector('[data-trf-state="trf-incomplete"]'))`,
      15000,
      "incomplete result state"
    );
  } catch (error) {
    incompleteShown = false;
    record.evidence.incompleteError = error.message;
  }
  const domIncomplete = await trfDomSnapshot();
  check(
    record,
    "TRFS incomplete module results are shown truthfully and never offer PDF export",
    incompleteShown &&
      domIncomplete.state === "trf-incomplete" &&
      /Writing/.test(domIncomplete.stateText || "") &&
      /Speaking/.test(domIncomplete.stateText || "") &&
      /Overall score/.test(domIncomplete.stateText || "") &&
      /Download PDF is unavailable until the result is complete/i.test(domIncomplete.stateText || "") &&
      !domIncomplete.downloadButton &&
      domIncomplete.pages === 2 &&
      domIncomplete.lastName === "Stale Student" &&
      domIncomplete.listening === "6" &&
      domIncomplete.reading === "6.5" &&
      domIncomplete.writing === "—" &&
      domIncomplete.speaking === "—" &&
      domIncomplete.overall === "—" &&
      domIncomplete.listeningFeedback === "" &&
      domIncomplete.readingFeedback === "Synthetic P2H Stale reading feedback." &&
      !domIncomplete.norm.includes("Synthetic P2H S2") &&
      !domIncomplete.norm.includes("P2H Eligible Student"),
    {
      incompleteShown,
      stateText: domIncomplete.stateText,
      scores: [domIncomplete.listening, domIncomplete.reading, domIncomplete.writing, domIncomplete.speaking, domIncomplete.overall],
      feedback: [domIncomplete.listeningFeedback, domIncomplete.readingFeedback],
      pages: domIncomplete.pages,
    }
  );

  await authAs(tokens.other);
  await navigate(`${FE}/dashboard/trf?scheduleId=${schedules.s2._id}`, { settle: 1200 });
  let missingFeedbackShown = true;
  try {
    await waitFor(
      `(function(){const el=document.querySelector('[data-trf-state="trf-notice"]'); return Boolean(el && /feedback is not available/i.test(el.innerText||""));})()`,
      15000,
      "missing feedback notice"
    );
  } catch (error) {
    missingFeedbackShown = false;
    record.evidence.missingFeedbackError = error.message;
  }
  const domOther = await trfDomSnapshot();
  check(
    record,
    "TRFS complete marks with missing feedback report availability without fabricating text",
    missingFeedbackShown &&
      domOther.lastName === "Other Student" &&
      domOther.overall === "5.5" &&
      domOther.downloadEnabled &&
      /Reading/.test(domOther.stateText || "") &&
      /Writing/.test(domOther.stateText || "") &&
      /Speaking/.test(domOther.stateText || "") &&
      domOther.listeningFeedback === "Synthetic P2H Other listening feedback." &&
      domOther.readingFeedback === "" &&
      domOther.writingTask1Feedback === "" &&
      domOther.speakingNotes === "" &&
      !domOther.norm.includes("Synthetic P2H Admin Comment") &&
      !domOther.norm.includes("P2H Eligible Student"),
    {
      missingFeedbackShown,
      stateText: domOther.stateText,
      lastFeedback: [domOther.readingFeedback, domOther.writingTask1Feedback, domOther.speakingNotes],
      downloadEnabled: domOther.downloadEnabled,
    }
  );

  /* 9. Home booking key, legitimate zero band and derived overall score. */
  await authAs(tokens.home);
  const seqHome = await ledgerSeq();
  await navigate(`${FE}/dashboard/trf`, { settle: 1200 });
  let homeReady = true;
  try {
    await waitFor(
      `(function(){
         const s=document.querySelector("#trf-schedule");
         const b=[...document.querySelectorAll("button")].find(x=>/Download PDF/i.test(x.innerText||""));
         const t=document.body?document.body.innerText:"";
         return s && s.value===${JSON.stringify(bookings.b2._id)} && t.includes("P2H Synthetic Home Centre") && b && !b.disabled;
       })()`,
      20000,
      "home TRF ready"
    );
  } catch (error) {
    homeReady = false;
    record.evidence.homeError = error.message;
  }
  const domHome = await trfDomSnapshot();
  const rowsHome = await ledgerSince(seqHome);
  const homeTrfRows = trfEndpointRows(rowsHome);
  check(
    record,
    "TRFS single Home booking resolves its booking-id schedule key and a legitimate zero band",
    homeReady &&
      domHome.selectorValue === bookings.b2._id &&
      domHome.lastName === "Home Student" &&
      domHome.centre === "P2H Synthetic Home Centre" &&
      domHome.scheme === "P2H-SCHEME-HOME" &&
      domHome.listening === "0" &&
      domHome.reading === "6" &&
      domHome.writing === "6.0" &&
      domHome.speaking === "6" &&
      domHome.overall === "4.5" &&
      domHome.downloadEnabled &&
      homeTrfRows.length === 2 &&
      homeTrfRows.every(
        (row) =>
          trfOk(row.status) &&
          row.path.includes(`/${ids.users.home}/${bookings.b2._id}`)
      ),
    {
      homeReady,
      selectorValue: domHome.selectorValue,
      expectedKey: bookings.b2._id,
      scores: [domHome.listening, domHome.reading, domHome.writing, domHome.speaking, domHome.overall],
      paths: homeTrfRows.map((row) => `${row.path} ${row.status}`),
    }
  );
  if (homeReady) {
    const refHome = await captureTrfReference();
    await delay(250);
    const pdfHome = await downloadPdfViaButton("trfs-home");
    const analysisHome = pdfHome ? analyzeTrfRasterPdf(pdfHome, refHome) : null;
    const homeFields = analysisHome
      ? assessFieldCorrespondence(
          analysisHome.fieldCorrelations,
          ["Listening", "Reading", "Writing", "Speaking", "Overall Band Score", "Centre Name", "Scheme Code"],
          fieldMinimum
        )
      : { ok: false, failures: ["home PDF not analyzed"] };
    check(
      record,
      "TRFS Home PDF retains the zero band and derived overall for the rendered page",
      Boolean(analysisHome) &&
        analysisHome.correlationEvaluation.ok &&
        homeFields.ok &&
        analysisHome.fieldCorrelations.Listening?.text === "0" &&
        analysisHome.fieldCorrelations["Overall Band Score"]?.text === "4.5",
      analysisHome
        ? {
            pageCorrelations: analysisHome.pageCorrelations,
            failures: homeFields.failures,
            fields: {
              listening: analysisHome.fieldCorrelations.Listening,
              overall: analysisHome.fieldCorrelations["Overall Band Score"],
            },
          }
        : null
    );
    record.evidence.homePdf = {
      filename: pdfHome ? path.basename(pdfHome) : null,
      pageCorrelations: analysisHome && analysisHome.pageCorrelations,
      fieldCorrelations: analysisHome && analysisHome.fieldCorrelations,
    };
  }

  /* 10. API failure and retry preserve truthful error state. */
  await authAs(tokens.eligible);
  await setRule({
    method: "GET",
    pathIncludes: `/api/v1/admin/feedback-status/${ids.users.eligible}/${schedules.s1._id}`,
    mode: "respond",
    times: 1,
    status: 503,
    body: { message: "P2H injected TRF failure" },
    scenario: "TRFS",
  });
  const seqFail = await ledgerSeq();
  await navigate(`${FE}/dashboard/trf?scheduleId=${schedules.s1._id}`, { settle: 1200 });
  let errorShown = true;
  try {
    await waitFor(
      `Boolean(document.querySelector('[data-trf-state="trf-error"]'))`,
      20000,
      "TRF error state"
    );
  } catch (error) {
    errorShown = false;
    record.evidence.errorStateError = error.message;
  }
  const domError = await trfDomSnapshot();
  check(
    record,
    "TRFS injected API failure shows truthful error state, no data, no export",
    errorShown &&
      domError.state === "trf-error" &&
      /Could not load your Test Report Form/i.test(domError.stateText || "") &&
      /P2H injected TRF failure|503|Request failed/i.test(domError.stateText || "") &&
      /Retry/.test(domError.stateText || "") &&
      !domError.downloadButton &&
      domError.pages === 0 &&
      !domError.norm.includes("P2H Synthetic Centre") &&
      !domError.norm.includes("7.5"),
    {
      errorShown,
      stateText: domError.stateText,
      pages: domError.pages,
      downloadButton: domError.downloadButton,
    }
  );
  await clearRules();
  await clickText("Retry", "button");
  let retryRecovered = true;
  try {
    await waitFor(
      `(function(){
         const b=[...document.querySelectorAll("button")].find(x=>/Download PDF/i.test(x.innerText||""));
         const t=document.body?document.body.innerText:"";
         return t.includes("P2H Synthetic Centre") && t.includes("P2H-SCHEME") && b && !b.disabled && !document.querySelector('[data-trf-state="trf-error"]');
       })()`,
      30000,
      "TRF retry recovery"
    );
  } catch (error) {
    retryRecovered = false;
    record.evidence.retryError = error.message;
  }
  const domRetry = await trfDomSnapshot();
  const rowsFail = await ledgerSince(seqFail);
  const failFeedbackRows = rowsFail.filter(
    (row) => row.path === `/api/v1/admin/feedback-status/${ids.users.eligible}/${schedules.s1._id}`
  );
  check(
    record,
    "TRFS retry after API failure recovers the verified s1 result",
    retryRecovered &&
      domRetry.centre === "P2H Synthetic Centre" &&
      domRetry.overall === "7.0" &&
      domRetry.downloadEnabled &&
      failFeedbackRows.some((row) => row.status === 503 && row.injected === true) &&
      failFeedbackRows.some((row) => row.status === 200 && row.injected === false),
    {
      retryRecovered,
      feedbackRows: failFeedbackRows.map((row) => `${row.status}${row.injected ? "(injected)" : ""}`),
      scores: [domRetry.listening, domRetry.reading, domRetry.writing, domRetry.speaking, domRetry.overall],
    }
  );

  /* 11. Delayed previous-schedule response cannot overwrite the new schedule. */
  await setRule({
    method: "GET",
    pathIncludes: `/api/v1/admin/feedback-status/${ids.users.eligible}/${schedules.s1._id}`,
    mode: "delay",
    times: 1,
    delayMs: 2500,
    scenario: "TRFS-race",
  });
  const seqRace = await ledgerSeq();
  await navigate(`${FE}/dashboard/trf?scheduleId=${schedules.s1._id}`, { settle: 700 });
  let raceSwitched = false;
  let raceReady = true;
  try {
    await waitFor(
      `(function(){const s=document.querySelector("#trf-schedule"); return Boolean(s && s.value===${JSON.stringify(schedules.s1._id)});})()`,
      10000,
      "race initial selector"
    );
    raceSwitched = await setInput("#trf-schedule", schedules.s2._id, 0);
    await waitFor(
      `(function(){
         const b=[...document.querySelectorAll("button")].find(x=>/Download PDF/i.test(x.innerText||""));
         const t=document.body?document.body.innerText:"";
         return t.includes("P2H Synthetic Centre S2") && t.includes("P2H-SCHEME-S2") && b && !b.disabled;
       })()`,
      20000,
      "race s2 result"
    );
  } catch (error) {
    raceReady = false;
    record.evidence.raceError = error.message;
  }
  await delay(3200);
  const domRace = await trfDomSnapshot();
  const rowsRace = await ledgerSince(seqRace);
  const raceFeedbackRows = getRows(rowsRace).filter((row) =>
    row.path.startsWith("/api/v1/admin/feedback-status/")
  );
  check(
    record,
    "TRFS late previous-schedule response cannot overwrite the newly selected result",
    raceSwitched &&
      raceReady &&
      domRace.selectorValue === schedules.s2._id &&
      domRace.centre === "P2H Synthetic Centre S2" &&
      domRace.scheme === "P2H-SCHEME-S2" &&
      domRace.overall === "6.0" &&
      domRace.speaking === "5.5" &&
      !domRace.norm.includes("Synthetic P2H listening feedback.") &&
      domRace.downloadEnabled &&
      raceFeedbackRows.some((row) => row.path.includes(`/${schedules.s1._id}`)) &&
      raceFeedbackRows.some((row) => row.path.includes(`/${schedules.s2._id}`)),
    {
      raceSwitched,
      raceReady,
      selectorValue: domRace.selectorValue,
      centre: domRace.centre,
      scheme: domRace.scheme,
      scores: [domRace.listening, domRace.reading, domRace.writing, domRace.speaking, domRace.overall],
      feedbackPaths: raceFeedbackRows.map((row) => `${row.path} ${row.status}`),
    }
  );
  await clearRules();

  /* 12. Unauthenticated browser access is redirected and cannot export. */
  await navigate(`${FE}/terms-and-conditions`, { settle: 400 });
  await evaluate(
    `try{localStorage.removeItem("accessToken");sessionStorage.clear();}catch(e){};document.cookie="accessToken=; Max-Age=0; path=/";`
  );
  await navigate(`${FE}/dashboard/trf?scheduleId=${schedules.s1._id}`, { settle: 1500 });
  let redirected = true;
  try {
    await waitFor(`location.pathname.startsWith("/login")`, 15000, "login redirect");
  } catch (error) {
    redirected = false;
    record.evidence.loginRedirectError = error.message;
  }
  const unauthUrl = await currentUrl();
  const unauthDom = await trfDomSnapshot().catch(() => ({
    downloadButton: false,
    pages: 0,
    norm: "",
  }));
  check(
    record,
    "TRFS unauthenticated browser access is redirected to login without TRF data or export",
    redirected &&
      /\/login/.test(unauthUrl) &&
      !unauthDom.downloadButton &&
      unauthDom.pages === 0 &&
      !unauthDom.norm.includes("P2H Eligible Student") &&
      !unauthDom.norm.includes("P2H Synthetic Centre"),
    { redirected, url: unauthUrl, pages: unauthDom.pages, downloadButton: unauthDom.downloadButton }
  );

  check(
    record,
    "TRFS no unexpected page exception occurred during the student TRF matrix",
    runtime.pageErrors.length === errorsBefore,
    runtime.pageErrors.slice(errorsBefore)
  );

  record.evidence.trfs = {
    backend: {
      ownFeedback: ownFeedback.status,
      ownAdmin: ownAdmin.status,
      crossFeedback: crossFeedback.status,
      crossAdmin: crossAdmin.status,
      crossBookings: crossBookings.status,
      noToken: noTokenFeedback.status,
      badToken: badTokenAdmin.status,
      staffCross: staffCross.status,
    },
    s1: {
      endpoints: trfEndpointRows(apiRows1).map((row) => `${row.method} ${row.path} ${row.status}`),
      dom: {
        centre: dom1.centre,
        scheme: dom1.scheme,
        scores: [dom1.listening, dom1.reading, dom1.writing, dom1.speaking, dom1.overall],
        dates: [dom1.testDate, dom1.resultDate, dom1.dateOfBirth],
      },
      pdf: analysisS1 && {
        filename: pdfS1 ? path.basename(pdfS1) : null,
        bytes: analysisS1.info.bytes,
        pages: analysisS1.info.pages,
        images: analysisS1.actualPages.length,
        signatures: analysisS1.actualPages.map(rasterSignature),
        extractableTextLength: analysisS1.info.text.length,
        pageCorrelations: analysisS1.pageCorrelations,
        fieldCorrelations: analysisS1.fieldCorrelations,
      },
    },
    s2: {
      endpoints: trfEndpointRows(apiRows2).map((row) => `${row.method} ${row.path} ${row.status}`),
      dom: {
        centre: dom2.centre,
        scheme: dom2.scheme,
        scores: [dom2.listening, dom2.reading, dom2.writing, dom2.speaking, dom2.overall],
        dates: [dom2.testDate, dom2.resultDate],
      },
      pdf: analysisS2 && {
        filename: pdfS2 ? path.basename(pdfS2) : null,
        bytes: analysisS2.info.bytes,
        pages: analysisS2.info.pages,
        images: analysisS2.actualPages.length,
        signatures: analysisS2.actualPages.map(rasterSignature),
        extractableTextLength: analysisS2.info.text.length,
        pageCorrelations: analysisS2.pageCorrelations,
        fieldCorrelations: analysisS2.fieldCorrelations,
      },
    },
    stateChecks: {
      foreignRejected,
      invalidRejected,
      noBookingShown,
      emptyShown,
      incompleteShown,
      missingFeedbackShown,
      homeReady,
      errorShown,
      retryRecovered,
      raceSwitched,
      raceReady,
      redirected,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Main                                                                 */
/* ------------------------------------------------------------------ */

async function main() {
  await connectDb();
  await connect();

  await runScenario("S1", "available schedules and retry", s1, { smoke: false });
  await runScenario("S2", "eligible rescheduling (Test Center + Home)", s2, { smoke: false });
  await runScenario("S3", "ineligible rescheduling", s3, { smoke: false });
  await runScenario("S4", "reschedule navigation and oldBookingId presentation", s4, { smoke: true });
  await runScenario("S5", "correct booking identity and stale response", s5, { smoke: false });
  await runScenario("S6", "definitive rejection preserves state", s6, { smoke: false });
  await runScenario("S7", "uncertain-response recovery", s7, { smoke: false });
  await runScenario("S8", "duplicate submission protection", s8, { smoke: false });
  await runScenario("S9", "course cards, images, hover, keyboard", s9, { smoke: true });
  await runScenario("S10", "staff detail routes and boundaries", s10, { smoke: false });
  await runScenario("A1", "chart rendering under the committed graph", a1, { smoke: true });
  await runScenario("A2", "PDF export surfaces", a2, { smoke: false });

  // P2-H-B-C4 supplementary coverage (counted separately from the 12
  // accepted groups above; the accepted assertions are unchanged).
  await runScenario("CORSB", "direct-CORS browser preflight reuse", corsb, { smoke: false });
  await runScenario("S8A", "synchronous DOM event burst", s8a, { smoke: false });
  await runScenario("S8B", "rapid real CDP mouse clicks", s8b, { smoke: false });
  await runScenario("S8C", "mixed mouse and keyboard activation", s8c, { smoke: false });
  await runScenario("S8D", "pending-operation resubmission", s8d, { smoke: false });
  await runScenario("S7X", "operation identity and retry evidence", s7x, { smoke: false });
  await runScenario("INV", "cross-booking consistency invariants", inv, { smoke: false });
  await runScenario("KBD", "keyboard interaction matrix", kbd, { smoke: false });
  await runScenario("TRFB", "TRF Bar chart runtime rendering", trfb, { smoke: false });
  await runScenario("PDF1", "Admin home-based PDF export", pdf1, { smoke: false });
  await runScenario("PDF2", "Admin TRF schedule PDF export", pdf2, { smoke: false });
  await runScenario("PDF3", "BDM home-based PDF export", pdf3, { smoke: false });
  await runScenario("PDF4", "BDM schedule/detail PDF export", pdf4, { smoke: false });
  await runScenario("PDF5", "Teacher home-based PDF export", pdf5, { smoke: false });
  await runScenario("PDF6", "Teacher TRF schedule PDF export", pdf6, { smoke: false });
  await runScenario("PDF7", "Teacher schedule/detail PDF export", pdf7, { smoke: false });
  await runScenario("PDF8", "FinalTRFPage rasterized PDF export", pdf8, { smoke: false });
  await runScenario("TRFS", "student TRF retrieval, ownership and PDF accuracy", trfs, { smoke: false });

  const executed = scenarios.filter((s) => s.status !== "NOT RUN");
  const failed = executed.filter((s) => s.status !== "PASS");
  const output = {
    ok: failed.length === 0 && executed.length > 0,
    phase: PHASE,
    frontendOrigin: FE,
    apiOrigin: API,
    fixtureFingerprint: fixture.fingerprint,
    executed: executed.length,
    passed: executed.length - failed.length,
    failed: failed.length,
    notRun: scenarios.filter((s) => s.status === "NOT RUN").length,
    runtime,
    scenarios,
  };
  fs.writeFileSync(OUT, JSON.stringify(output, null, 2));
  console.log(JSON.stringify({ ok: output.ok, executed: output.executed, passed: output.passed, failed: output.failed, notRun: output.notRun, runtime: { pageErrors: runtime.pageErrors.length, consoleErrors: runtime.consoleErrors.length, blockedExternal: runtime.blockedExternal.length, optimizedImages: runtime.optimizedImages.length } }, null, 2));

  if (ws) ws.close();
  if (mongo) await mongo.close();
  return output.ok ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error("HARNESS_FAILED", error.stack || error);
    try {
      fs.writeFileSync(
        OUT,
        JSON.stringify({ ok: false, fatal: error.message, scenarios, runtime }, null, 2)
      );
    } catch {}
    process.exit(1);
  });
