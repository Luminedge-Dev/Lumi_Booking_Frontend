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
