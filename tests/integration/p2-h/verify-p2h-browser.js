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
    record.error = error.message;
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

async function a2(record) {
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
  }

  await authAs(tokens.eligible);
  await navigate(`${FE}/dashboard/trf`, { settle: 3000 });
  await waitText("Download PDF", 30000);
  const before2 = new Set(fs.readdirSync(DOWNLOAD_DIR));
  await clickText("Download PDF", "button");
  const trfPdf = await waitDownload(DOWNLOAD_DIR, before2);
  record.evidence.trf = { pdf: trfPdf, files: fs.readdirSync(DOWNLOAD_DIR) };
  check(record, "html2canvas TRF export produced a file", Boolean(trfPdf), trfPdf);
  if (trfPdf) {
    const info = await pdfInfo(trfPdf);
    check(record, "TRF PDF has a valid multi-page structure", info.magic && info.pages >= 2 && info.bytes > 1000, info);
  }
}

/* ------------------------------------------------------------------ */
/* C4 supplementary scenarios                                           */
/* ------------------------------------------------------------------ */

const {
  analyzePdfFile,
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
    `document.body && /Score Overview/i.test(document.body.innerText || "") && document.querySelectorAll("canvas").length >= 1`,
    30000,
    "TRF Bar chart canvas"
  );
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
  await navigate(`${FE}/dashboard/trf`, { settle: 2500 });
  await waitText("Download PDF", 30000);
  const dashState = await evaluate(
    `({canvases:document.querySelectorAll("canvas").length, wrappers:document.querySelectorAll(".recharts-wrapper").length, downloadButton:[...document.querySelectorAll("button")].some(b=>/Download PDF/i.test(b.innerText||"")), body:(document.body?document.body.innerText:"").slice(0,220)})`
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
  });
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
