"use strict";

/**
 * P1-G - Admin management actions, verified in a real browser against the real
 * loopback Express backend and a disposable MongoDB database.
 *
 * This script is deliberately dependency-free: it drives the installed Microsoft
 * Edge over the Chrome DevTools Protocol using Node 22's built-in WebSocket, and
 * it uses the backend repository's own `mongodb` driver to verify what the
 * mutations actually persisted. It contains no credentials: the synthetic
 * session token, API origin and database name all arrive through environment
 * variables.
 *
 * Safety:
 *   - only loopback origins are accepted (the script refuses anything else);
 *   - the database name must start with `lumi_hotfix_test_`;
 *   - the only writes it performs are (a) UI actions a human could take and
 *     (b) the deliberate population deletions used to reproduce the out-of-range
 *     pagination scenario in a disposable database;
 *   - no screenshot, no password, no full token is written to the result file.
 *
 * Environment:
 *   P1G_FRONTEND_ORIGIN  default http://localhost:3999
 *   P1G_API_ORIGIN       default http://127.0.0.1:4998
 *   P1G_ADMIN_TOKEN      required - synthetic admin JWT for the throwaway backend
 *   P1G_BDM_TOKEN        optional - synthetic bdm JWT (authorization checks)
 *   P1G_MONGODB_URI      default mongodb://127.0.0.1:27018
 *   P1G_DB_NAME          required for database verification
 *   P1G_BACKEND_DIR      default ../Lumi_Booking_Backend (for the mongodb driver)
 *   P1G_CDP_PORT         default 9222
 *   P1G_EDGE             default the standard Microsoft Edge path
 *   P1G_OUT              default ./p1g-browser-results.json
 *   P1G_PHASE            free-text label for the run (e.g. "pre-fix")
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createRequire } = require("node:module");

const FRONTEND = process.env.P1G_FRONTEND_ORIGIN || "http://localhost:3999";
const API = process.env.P1G_API_ORIGIN || "http://127.0.0.1:4998";
const ADMIN_TOKEN = process.env.P1G_ADMIN_TOKEN || "";
const BDM_TOKEN = process.env.P1G_BDM_TOKEN || "";
const MONGO_URI = process.env.P1G_MONGODB_URI || "mongodb://127.0.0.1:27018";
const DB_NAME = process.env.P1G_DB_NAME || "";
const BACKEND_DIR = process.env.P1G_BACKEND_DIR || path.join(__dirname, "..", "Lumi_Booking_Backend");
const CDP_PORT = Number(process.env.P1G_CDP_PORT || 9222);
const EDGE =
  process.env.P1G_EDGE || "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const OUT = process.env.P1G_OUT || path.join(__dirname, "p1g-browser-results.json");
const PHASE = process.env.P1G_PHASE || "unlabelled";

const LOOPBACK = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
if (!LOOPBACK.test(FRONTEND) || !LOOPBACK.test(API)) {
  throw new Error(`refusing: only loopback origins are allowed (frontend=${FRONTEND}, api=${API})`);
}
if (!ADMIN_TOKEN) throw new Error("refusing: P1G_ADMIN_TOKEN is not set");
if (DB_NAME && !DB_NAME.startsWith("lumi_hotfix_test_")) {
  throw new Error("refusing: P1G_DB_NAME is not a disposable lumi_hotfix_test_ database");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* Results                                                             */
/* ------------------------------------------------------------------ */

const results = [];
let currentCheckpoint = "setup";

const checkpoint = (name) => {
  currentCheckpoint = name;
};

const record = (name, ok, detail) => {
  results.push({ check: currentCheckpoint, name, ok, detail: detail ?? null });
  console.log(`${ok ? "PASS" : "FAIL"}  [${currentCheckpoint}] ${name}${detail ? ` :: ${detail}` : ""}`);
};

const check = async (name, fn) => {
  try {
    const detail = await fn();
    record(name, true, detail);
    return true;
  } catch (err) {
    record(name, false, err && err.message ? err.message : String(err));
    return false;
  }
};

const assert = (cond, message) => {
  if (!cond) throw new Error(message);
};

const skip = (name, reason) => {
  results.push({ check: currentCheckpoint, name, ok: null, detail: `NOT RUN: ${reason}` });
  console.log(`NOT RUN  [${currentCheckpoint}] ${name} :: ${reason}`);
};

/* ------------------------------------------------------------------ */
/* Database                                                            */
/* ------------------------------------------------------------------ */

let dbClient = null;
let db = null;

async function openDb() {
  if (!DB_NAME) return;
  const backendRequire = createRequire(path.join(BACKEND_DIR, "package.json"));
  const { MongoClient } = backendRequire("mongodb");
  dbClient = new MongoClient(MONGO_URI, { directConnection: true });
  await dbClient.connect();
  db = dbClient.db(DB_NAME);
}

const studentById = async (id) => (db ? db.collection("users").findOne({ _id: new ObjectIdLike(id) }) : null);

let ObjectIdLike = null;
async function prepareObjectId() {
  const backendRequire = createRequire(path.join(BACKEND_DIR, "package.json"));
  ObjectIdLike = backendRequire("mongodb").ObjectId;
}

const studentByName = async (name) =>
  db ? db.collection("users").findOne({ name, role: "user" }) : null;

const deleteStudents = async (filter) => {
  const res = await db.collection("users").deleteMany(filter);
  return res.deletedCount;
};

/* ------------------------------------------------------------------ */
/* CDP client over the built-in WebSocket                              */
/* ------------------------------------------------------------------ */

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
        return;
      }
      if (msg.method) {
        const list = this.listeners.get(msg.method);
        if (list) for (const fn of [...list]) fn(msg.params);
      }
    });
  }

  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
    return () => {
      const list = this.listeners.get(method) || [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    };
  }
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.addEventListener("open", () => resolve(new Cdp(ws)));
    ws.addEventListener("error", () => reject(new Error(`cannot connect to ${wsUrl}`)));
  });
}

/* ------------------------------------------------------------------ */
/* Page helpers (installed on every document)                          */
/* ------------------------------------------------------------------ */

const PAGE_HELPERS = `
if (!window.__p1gXhr) {
  window.__p1gXhr = [];
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (m, u) {
    try {
      if (String(u).indexOf("/api/v1/admin/students") !== -1) window.__p1gXhr.push(new Error("trace").stack);
    } catch (e) {}
    return origOpen.apply(this, arguments);
  };
}
window.__p1g = {
  mainTable() { return document.querySelectorAll("table")[0]; },
  rows() {
    const t = this.mainTable();
    return t ? [...t.querySelectorAll("tbody tr")] : [];
  },
  rowNames() { return this.rows().map((r) => (r.children[0] ? r.children[0].textContent.trim() : "")); },
  row(name) {
    return this.rows().find((r) => r.children[0] && r.children[0].textContent.trim() === name) || null;
  },
  rowButton(name, label) {
    const tr = this.row(name);
    if (!tr) return false;
    const btn = [...tr.querySelectorAll("button")].find((b) => b.textContent.trim() === label);
    if (!btn) return false;
    btn.click();
    return true;
  },
  firstRowButton(label) {
    for (const tr of this.rows()) {
      const btn = [...tr.querySelectorAll("button")].find((b) => b.textContent.trim() === label);
      if (btn) { btn.click(); return tr.children[0].textContent.trim(); }
    }
    return null;
  },
  setNative(el, value) {
    const proto = el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return el.value;
  },
  setStatus(name, value) {
    const tr = this.row(name);
    if (!tr) return false;
    const sel = tr.querySelector('select[aria-label="User status"]');
    if (!sel) return false;
    this.setNative(sel, value);
    return true;
  },
  caption() {
    const nodes = [...document.querySelectorAll('[aria-live="polite"]')];
    const node = nodes.find((n) => /Showing|Loading students|Students could not/.test(n.textContent || ""));
    if (!node) return "";
    const outer = node.parentElement && /Search:/.test(node.parentElement.textContent || "")
      ? node.parentElement
      : node;
    return outer.innerText.trim().replace(/\\s+/g, " ");
  },
  notice() {
    const nodes = [...document.querySelectorAll("span,div")];
    const node = nodes.find((n) => /no longer available/i.test(n.textContent || "") && n.children.length === 0);
    return node ? node.textContent.trim() : "";
  },
  modal() { return document.querySelector("div.fixed.inset-0"); },
  modalText() { const m = this.modal(); return m ? m.innerText : ""; },
  modalOpen() { return !!this.modal(); },
  closeModal() {
    const m = this.modal();
    if (!m) return false;
    const btn = [...m.querySelectorAll("button")].find((b) => /Close/.test(b.textContent || ""));
    if (!btn) return false;
    btn.click();
    return true;
  },
  modalTables() { const m = this.modal(); return m ? [...m.querySelectorAll("table")] : []; },
  addFormRow() {
    const tables = this.modalTables();
    if (!tables.length) return null;
    const rows = [...tables[0].querySelectorAll("tbody tr")];
    return rows[rows.length - 1] || null;
  },
  setAddField(ariaLabel, value) {
    const row = this.addFormRow();
    if (!row) return false;
    const el = row.querySelector('[aria-label="' + ariaLabel + '"]');
    if (!el) return false;
    this.setNative(el, value);
    return true;
  },
  saveButton() {
    const m = this.modal();
    if (!m) return null;
    return [...m.querySelectorAll("button")].find((b) => /Sav(e|ing)/.test(b.textContent || "")) || null;
  },
  clickSave() { const b = this.saveButton(); if (!b) return false; b.click(); return true; },
  saveDisabled() { const b = this.saveButton(); return b ? b.disabled === true : null; },
  clickEditFirstSubmitted() {
    const tables = this.modalTables();
    if (!tables.length) return false;
    const btn = tables[0].querySelector("tbody tr button");
    if (!btn) return false;
    btn.click();
    return true;
  },
  setFirstSubmittedMock(value) {
    const tables = this.modalTables();
    if (!tables.length) return false;
    const el = tables[0].querySelector('[aria-label="Mock name"]');
    if (!el) return false;
    this.setNative(el, value);
    return true;
  },
  submittedText() {
    const tables = this.modalTables();
    return tables.length ? tables[0].innerText : "";
  },
  detailsFigure(label) {
    const m = this.modal();
    if (!m) return null;
    const p = [...m.querySelectorAll("p")].find((n) => (n.textContent || "").trim().startsWith(label));
    return p ? p.textContent.replace(label, "").trim() : null;
  },
  fieldValue(ariaLabel) {
    const row = this.addFormRow();
    if (!row) return null;
    const el = row.querySelector('[aria-label="' + ariaLabel + '"]');
    return el ? el.value : null;
  },
  submittedOccurrences(text) {
    return this.submittedText().split(text).length - 1;
  },
  modalNotice() {
    const nodes = [...document.querySelectorAll('[role="status"]')];
    const node = nodes.find((n) => /information has changed/i.test(n.textContent || ""));
    return node ? node.textContent.trim() : "";
  },
  pageLabel() {
    const m = document.body.innerText.match(/Page\\s+(\\d+)\\s*\\/\\s*(\\d+)/);
    return m ? { page: Number(m[1]), totalPages: Number(m[2]) } : null;
  },
  clickPager(label) {
    const btn = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === label);
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  },
  pagerDisabled(label) {
    const btn = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === label);
    return btn ? btn.disabled === true : null;
  },
  search(value) {
    const el = document.querySelector("#search");
    if (!el) return false;
    this.setNative(el, value);
    return true;
  },
  setFilter(kind, value) {
    const sel = document.querySelector(kind === "status" ? "#statusFilter" : "#actionFilter");
    if (!sel) return false;
    this.setNative(sel, value);
    return true;
  },
  setPageSize(value) {
    const el = document.querySelector("#usersPerPage");
    if (!el) return false;
    this.setNative(el, String(value));
    return true;
  },
  bodyText() { return document.body.innerText; }
};
true;
`;

/* ------------------------------------------------------------------ */
/* Run                                                                 */
/* ------------------------------------------------------------------ */

(async () => {
  await prepareObjectId();
  await openDb();

  /* ---- launch Edge ---- */
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "p1g-edge-"));
  const edge = spawn(
    EDGE,
    [
      "--headless=new",
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--disable-extensions",
      "--disable-background-networking",
      "about:blank",
    ],
    { stdio: "ignore" }
  );

  const deadline = Date.now() + 30000;
  let target = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
      const list = await res.json();
      target = list.find((t) => t.type === "page");
      if (target) break;
    } catch {
      /* not up yet */
    }
    await sleep(250);
  }
  if (!target) {
    edge.kill();
    throw new Error("Edge DevTools endpoint never came up");
  }

  const cdp = await connect(target.webSocketDebuggerUrl);
  const requests = [];
  const responses = new Map();
  let seq = 0;

  cdp.on("Network.requestWillBeSent", (p) => {
    requests.push({ seq: ++seq, id: p.requestId, method: p.request.method, url: p.request.url, t: Date.now(), postData: p.request.postData });
  });
  cdp.on("Network.responseReceived", (p) => {
    responses.set(p.requestId, p.response.status);
  });

  // Controlled delay / failure injection at the browser boundary. This is the
  // documented mechanism for the race and partial-success scenarios: the real
  // backend and the real database are used, only the browser's view of one
  // request is altered.
  let interceptor = null;
  cdp.on("Fetch.requestPaused", async (p) => {
    let decision = null;
    try {
      decision = interceptor ? await interceptor(p) : null;
    } catch {
      decision = null;
    }
    try {
      if (decision && decision.fail) {
        await cdp.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "Failed" });
        return;
      }
      if (decision && decision.delayMs) {
        await sleep(decision.delayMs);
        if (decision.after) await decision.after();
      }
      await cdp.send("Fetch.continueRequest", { requestId: p.requestId });
    } catch {
      /* the request may already be gone */
    }
  });

  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Network.enable");

  const evaluate = async (expression) => {
    const res = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) {
      throw new Error(
        `page error: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`
      );
    }
    return res.result.value;
  };

  const waitFor = async (expression, timeoutMs = 15000) => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (await evaluate(expression)) return true;
      await sleep(150);
    }
    throw new Error(`timed out waiting for: ${expression.slice(0, 120)}`);
  };

  const waitText = async (text, timeoutMs = 10000) =>
    waitFor(`document.body.innerText.includes(${JSON.stringify(text)})`, timeoutMs);

  const bodyText = () => evaluate("document.body.innerText");

  const apiCalls = () => requests.filter((r) => r.url.startsWith(API));
  /** Real writes only: a CORS preflight (OPTIONS) is not a second mutation. */
  const writeCalls = (list, fragment) =>
    list.filter((r) => r.method !== "OPTIONS" && r.url.includes(fragment));
  const callsSince = (mark) => apiCalls().filter((r) => r.seq > mark);
  const mark = () => seq;
  const statusOf = (r) => responses.get(r.id);

  const enableFetch = async (patterns) => {
    await cdp.send("Fetch.enable", { patterns });
  };
  const disableFetch = async () => {
    interceptor = null;
    await cdp.send("Fetch.disable");
  };

  // Install the session and the helper object before the first navigation.
  const adminSessionScript = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `try { localStorage.setItem("accessToken", ${JSON.stringify(ADMIN_TOKEN)}); } catch (e) {}`,
  });
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: PAGE_HELPERS });
  const frontendHost = new URL(FRONTEND).hostname;
  await cdp.send("Network.setCookie", {
    name: "accessToken",
    value: ADMIN_TOKEN,
    domain: frontendHost,
    path: "/",
    sameSite: "Lax",
  });

  const navigate = async (url) => {
    const loaded = new Promise((resolve) => {
      const off = cdp.on("Page.loadEventFired", () => {
        off();
        resolve();
      });
    });
    await cdp.send("Page.navigate", { url });
    await loaded;
    await sleep(900);
  };

  const gotoDashboard = async () => {
    await navigate(`${FRONTEND}/admin/dashboard`);
    await waitFor(`!!document.querySelector("#search") && window.__p1g.rows().length > 0`, 25000);
    await sleep(400);
  };

  // Reinstall helpers after navigation is handled by addScriptToEvaluateOnNewDocument.
  await gotoDashboard();
  const setPageSize = async (size) => {
    await evaluate(`window.__p1g.setPageSize(${size})`);
    await waitFor(`window.__p1g.rows().length > 0 && document.body.innerText.includes("Showing")`, 15000);
    await sleep(500);
  };
  await setPageSize(10);

  /* =================== 1. Table baseline =================== */
  checkpoint("1 table baseline");

  await check("the dashboard renders the first server page with real metadata", async () => {
    const caption = await evaluate("window.__p1g.caption()");
    const page = await evaluate("window.__p1g.pageLabel()");
    const names = await evaluate("window.__p1g.rowNames()");
    assert(names.length === 10, `rows ${names.length}`);
    assert(/Showing 10 of 29 matching student/.test(caption), `caption "${caption}"`);
    assert(/population 29/.test(caption), `population missing: "${caption}"`);
    assert(page && page.page === 1 && page.totalPages === 3, `page ${JSON.stringify(page)}`);
    return `10 rows, "${caption}", page 1/3`;
  });

  await check("the legacy bulk endpoint is never called", async () => {
    const legacy = apiCalls().filter((r) => r.url.includes("/api/v1/admin/users"));
    assert(legacy.length === 0, `${legacy.length} legacy call(s)`);
    return "0 legacy requests";
  });

  await check("list requests carry only the approved parameters", async () => {
    const list = apiCalls().filter((r) => r.method === "GET" && r.url.includes("/api/v1/admin/students?"));
    assert(list.length > 0, "no list request seen");
    const allowed = new Set(["page", "pageSize", "search", "status", "accountState"]);
    for (const call of list) {
      const url = new URL(call.url);
      for (const key of url.searchParams.keys()) {
        assert(allowed.has(key), `unexpected parameter "${key}" in ${call.url}`);
      }
    }
    return `${list.length} list request(s), only page/pageSize/search/status/accountState`;
  });

  /* =================== 2. Student details =================== */
  checkpoint("2 student details");

  await check("search narrows to the two similar names, server-side", async () => {
    const before = mark();
    await evaluate(`window.__p1g.search("ayesha")`);
    await waitFor(`window.__p1g.rows().length === 2`, 12000);
    const calls = callsSince(before).filter((r) => r.method === "GET" && r.url.includes("/api/v1/admin/students?"));
    assert(calls.length === 1, `${calls.length} list requests: ${calls.map((c) => `${c.url.slice(API.length)} @+${c.t - calls[0].t}ms req=${c.id.slice(-6)} status=${statusOf(c)}`).join(" | ")}` + " traces=" + JSON.stringify(await evaluate("window.__p1gXhr.slice(-3)")));
    assert(new URL(calls[0].url).searchParams.get("search") === "ayesha", calls[0].url);
    const names = await evaluate("window.__p1g.rowNames()");
    assert(names.includes("Ayesha Rahman") && names.includes("Ayesha Rahmann"), names.join(","));
    const caption = await evaluate("window.__p1g.caption()");
    assert(/Showing 2 of 2/.test(caption), caption);
    return `1 request, 2 rows, "${caption}"`;
  });

  await check("opening student A shows A's details and A's mock history only", async () => {
    await evaluate(`window.__p1g.rowButton("Ayesha Rahman", "View")`);
    await waitFor("window.__p1g.modalOpen()", 8000);
    await waitFor(`window.__p1g.modalText().includes("TXN-A1")`, 10000);
    const text = await evaluate("window.__p1g.modalText()");
    assert(text.includes("ayesha.rahman@example.test"), "email");
    assert(text.includes("PA0000001"), "passport");
    assert(text.includes("TXN-A1"), "mock history");
    assert(!text.includes("ayesha.rahmann@example.test"), "other student's email present");
    return "A's email, passport, TXN-A1";
  });

  await check("opening student B shows B's details and never A's history", async () => {
    await evaluate("window.__p1g.closeModal()");
    await sleep(250);
    // Delay B's details response so any stale state from A is definitely visible.
    const bId = (await studentByName("Ayesha Rahmann"))._id.toString();
    interceptor = async (p) => (p.request.url.includes(`/api/v1/user/${bId}`) ? { delayMs: 1500 } : null);
    await enableFetch([{ urlPattern: "*api/v1/user/*", requestStage: "Request" }]);
    await evaluate(`window.__p1g.rowButton("Ayesha Rahmann", "View")`);
    await waitFor(`window.__p1g.modalText().includes("ayesha.rahmann@example.test")`, 10000);
    const immediate = await evaluate("window.__p1g.modalText()");
    assert(!immediate.includes("TXN-A1"), "A's mock history was shown under B while B was loading");
    assert(!immediate.includes("PA0000001"), "A's passport was shown under B while B was loading");
    await sleep(2000);
    const settled = await evaluate("window.__p1g.modalText()");
    assert(settled.includes("ayesha.rahmann@example.test"), "B's identity lost");
    assert(!settled.includes("TXN-A1"), "A's mock history leaked into B's modal");
    await disableFetch();
    return "B's email only, no A history (before and after B's response)";
  });

  await check("a slow response for the previously selected student cannot overwrite the current one", async () => {
    await evaluate("window.__p1g.closeModal()");
    await sleep(250);
    const slowId = (await studentByName("Ayesha Rahman"))._id.toString();
    interceptor = async (p) => {
      const url = p.request.url;
      if (url.includes(`/api/v1/user/${slowId}`)) return { delayMs: 2500 };
      return null;
    };
    await enableFetch([{ urlPattern: "*api/v1/user/*", requestStage: "Request" }]);

    await evaluate(`window.__p1g.rowButton("Ayesha Rahman", "View")`);
    await sleep(250);
    await evaluate(`window.__p1g.rowButton("Ayesha Rahmann", "View")`);
    await waitFor(`window.__p1g.modalText().includes("ayesha.rahmann@example.test")`, 10000);
    await sleep(3200); // the slow response has now arrived
    const text = await evaluate("window.__p1g.modalText()");
    assert(text.includes("ayesha.rahmann@example.test"), "selected identity lost");
    assert(!text.includes("TXN-A1"), "the slow response for the previous student overwrote the modal");
    await disableFetch();
    return "late response for A ignored; modal still shows B";
  });

  await check("closing the modal during a request publishes nothing afterwards", async () => {
    await evaluate("window.__p1g.closeModal()");
    await sleep(250);
    const slowId = (await studentByName("Ayesha Rahman"))._id.toString();
    interceptor = async (p) => (p.request.url.includes(`/api/v1/user/${slowId}`) ? { delayMs: 1800 } : null);
    await enableFetch([{ urlPattern: "*api/v1/user/*", requestStage: "Request" }]);
    await evaluate(`window.__p1g.rowButton("Ayesha Rahman", "View")`);
    await sleep(200);
    await evaluate("window.__p1g.closeModal()");
    await sleep(2400);
    const open = await evaluate("window.__p1g.modalOpen()");
    assert(!open, "the modal reopened by itself");
    const text = await bodyText();
    assert(!/Failed to load user mock data/.test(text), "an error toast appeared after closing");
    await disableFetch();
    return "modal stays closed, no late error";
  });

  await evaluate(`window.__p1g.search("")`);
  await waitFor(`window.__p1g.rows().length === 10`, 15000);
  await sleep(300);

  /* =================== 3. Block / unblock =================== */
  checkpoint("3 block/unblock");

  let blockedName = null;

  await check("blocking under the Unblocked filter removes the row and decrements the count", async () => {
    await evaluate(`window.__p1g.setFilter("accountState", "unblocked")`);
    await waitFor(`/Account state|Unblocked/.test("") || window.__p1g.caption().includes("Showing")`, 5000);
    await sleep(700);
    const captionBefore = await evaluate("window.__p1g.caption()");
    const match = captionBefore.match(/Showing (\d+) of (\d+) matching/);
    assert(match, `caption "${captionBefore}"`);
    const ofBefore = Number(match[2]);
    blockedName = await evaluate(`window.__p1g.firstRowButton("Block")`);
    assert(blockedName, "no Block button found");
    await waitText("User blocked successfully", 8000);
    await sleep(1200);
    const captionAfter = await evaluate("window.__p1g.caption()");
    const after = captionAfter.match(/Showing (\d+) of (\d+) matching/);
    assert(after, `caption "${captionAfter}"`);
    assert(Number(after[2]) === ofBefore - 1, `matching count ${after[2]} != ${ofBefore - 1}`);
    const names = await evaluate("window.__p1g.rowNames()");
    assert(!names.includes(blockedName), `${blockedName} still visible`);
    return `${blockedName}: ${ofBefore} -> ${after[2]}`;
  });

  await check("the block was persisted for that student only", async () => {
    if (!db) throw new Error("no database configured");
    const doc = await studentByName(blockedName);
    assert(doc, "student not found");
    assert(doc.isDeleted === true, `isDeleted ${doc.isDeleted}`);
    return `isDeleted=true for ${blockedName}`;
  });

  await check("the same student appears under the Blocked filter and can be unblocked", async () => {
    await evaluate(`window.__p1g.setFilter("accountState", "blocked")`);
    await sleep(900);
    const names = await evaluate("window.__p1g.rowNames()");
    const visible = names.includes(blockedName);
    if (!visible) {
      // The blocked list is paginated; search for the student instead.
      await evaluate(`window.__p1g.search(${JSON.stringify(blockedName)})`);
      await waitFor(`window.__p1g.rowNames().includes(${JSON.stringify(blockedName)})`, 12000);
    }
    await evaluate(`window.__p1g.rowButton(${JSON.stringify(blockedName)}, "Unblock")`);
    // Existing wording: the success toast names the resulting state ("active"),
    // not the button label. Recorded as LUM-I62, not changed here.
    await waitFor(`/User (active|unblocked) successfully/.test(document.body.innerText)`, 8000);
    await sleep(1200);
    const after = await evaluate("window.__p1g.rowNames()");
    assert(!after.includes(blockedName), `${blockedName} still in the blocked filter`);
    if (db) {
      const doc = await studentByName(blockedName);
      assert(doc.isDeleted === false, `isDeleted ${doc.isDeleted}`);
    }
    return `${blockedName} unblocked and gone from the Blocked filter`;
  });

  await check("a mutation does not refetch the independent statistics", async () => {
    const before = mark();
    await evaluate(`window.__p1g.setFilter("accountState", "all")`);
    await sleep(800);
    const firstName = await evaluate(`window.__p1g.rowNames()[0]`);
    await evaluate(`window.__p1g.rowButton(${JSON.stringify(firstName)}, "Block")`);
    await waitText("User blocked successfully", 8000);
    await sleep(1200);
    const stats = callsSince(before).filter((r) => r.url.includes("/api/v1/admin/students/stats"));
    await evaluate(`window.__p1g.rowButton(${JSON.stringify(firstName)}, "Unblock")`);
    await sleep(1200);
    assert(stats.length === 0, `${stats.length} statistics request(s) during a table mutation`);
    return "0 statistics requests";
  });

  /* =================== 4. Status change =================== */
  checkpoint("4 status change");

  let statusStudent = null;
  let statusBefore = null;

  await check("a status change under a status filter moves the row and the count", async () => {
    await evaluate(`window.__p1g.setFilter("status", "active")`);
    await sleep(900);
    const captionBefore = await evaluate("window.__p1g.caption()");
    const m = captionBefore.match(/Showing (\d+) of (\d+) matching/);
    assert(m, captionBefore);
    const ofBefore = Number(m[2]);
    statusStudent = await evaluate("window.__p1g.rowNames()[0]");
    assert(statusStudent, "no row");
    const doc = await studentByName(statusStudent);
    statusBefore = doc ? doc.status : null;
    assert(statusBefore === "active", `expected an active student, got ${statusBefore}`);
    await evaluate(`window.__p1g.setStatus(${JSON.stringify(statusStudent)}, "checked")`);
    await waitText("User status updated successfully", 8000);
    await sleep(1300);
    const captionAfter = await evaluate("window.__p1g.caption()");
    const after = captionAfter.match(/Showing (\d+) of (\d+) matching/);
    assert(after, captionAfter);
    assert(Number(after[2]) === ofBefore - 1, `matching ${after[2]} != ${ofBefore - 1}`);
    const names = await evaluate("window.__p1g.rowNames()");
    assert(!names.includes(statusStudent), `${statusStudent} still in the active filter`);
    return `${statusStudent}: active -> checked, ${ofBefore} -> ${after[2]}`;
  });

  await check("the new status persisted and the student is now in the Checked filter", async () => {
    if (db) {
      const doc = await studentByName(statusStudent);
      assert(doc.status === "checked", `persisted status ${doc.status}`);
    }
    await evaluate(`window.__p1g.setFilter("status", "checked")`);
    await sleep(600);
    await evaluate(`window.__p1g.search(${JSON.stringify(statusStudent)})`);
    await waitFor(`window.__p1g.rowNames().includes(${JSON.stringify(statusStudent)})`, 12000);
    const caption = await evaluate("window.__p1g.caption()");
    await waitFor(
      `window.__p1g.caption().includes('Search: "' + ${JSON.stringify(statusStudent)} + '"')`,
      12000
    ).catch(() => {});
    const settled = await evaluate("window.__p1g.caption()");
    assert(
      (await evaluate(`window.__p1g.rowNames().includes(${JSON.stringify(statusStudent)})`)),
      `row missing after the settled search: "${settled}"`
    );
    return `${statusStudent} present under status=checked, "${settled}"`;
  });

  await evaluate(`window.__p1g.setFilter("status", "all")`);
  await evaluate(`window.__p1g.search("")`);
  await waitFor(`window.__p1g.rows().length === 10`, 15000);
  await sleep(400);

  /* =================== 5. Mock packages =================== */
  checkpoint("5 mock packages");

  await check("adding an entitlement from the modal persists the credits and shows the new row", async () => {
    await evaluate(`window.__p1g.search("ayesha.rahmann")`);
    await waitFor(`window.__p1g.rowNames().includes("Ayesha Rahmann")`, 12000);
    const before = await studentByName("Ayesha Rahmann");
    await evaluate(`window.__p1g.rowButton("Ayesha Rahmann", "View")`);
    await waitFor("window.__p1g.modalOpen()", 8000);
    await sleep(600);
    await evaluate(`window.__p1g.setAddField("Mock type", "IELTS")`);
    await evaluate(`window.__p1g.setAddField("Test type", "Paper-Based")`);
    await evaluate(`window.__p1g.setAddField("Test system", "Academic")`);
    await evaluate(`window.__p1g.setAddField("Mock name", "2")`);
    await evaluate(`window.__p1g.setAddField("Transaction ID", "TXN-UI1")`);
    await evaluate(`window.__p1g.setAddField("MR validation duration", "6 Months")`);
    await sleep(200);
    await evaluate("window.__p1g.clickSave()");
    await waitText("New mock entries saved.", 10000);
    await sleep(1200);
    const doc = await studentByName("Ayesha Rahmann");
    assert(doc.mocks.length === before.mocks.length + 1, `mocks ${doc.mocks.length}`);
    assert(doc.mocks.some((m) => m.transactionId === "TXN-UI1"), "new entitlement missing");
    assert(doc.totalMock === before.totalMock + 2, `totalMock ${doc.totalMock}`);
    assert(doc.mock === before.mock + 2, `remaining ${doc.mock}`);
    const history = await evaluate("window.__p1g.submittedText()");
    assert(history.includes("TXN-UI1"), "the modal history did not refresh with the new entry");
    return `TXN-UI1 added; totalMock ${before.totalMock}->${doc.totalMock}, remaining ${before.mock}->${doc.mock}`;
  });

  await check("the open modal's Purchased and Remaining figures follow the saved credits", async () => {
    if (!db) throw new Error("no database configured");
    const doc = await studentByName("Ayesha Rahmann");
    const purchased = await evaluate(`window.__p1g.detailsFigure("Purchased:")`);
    const remaining = await evaluate(`window.__p1g.detailsFigure("Remaining:")`);
    assert(
      purchased === String(doc.totalMock),
      `modal Purchased "${purchased}" != persisted totalMock ${doc.totalMock}`
    );
    assert(
      remaining === String(doc.mock),
      `modal Remaining "${remaining}" != persisted remaining ${doc.mock}`
    );
    return `Purchased ${purchased}, Remaining ${remaining}`;
  });

  await check("editing an entitlement adjusts only that entitlement's credits", async () => {
    await evaluate("window.__p1g.closeModal()");
    await sleep(300);
    await evaluate(`window.__p1g.search("ayesha.rahman@")`);
    await waitFor(`window.__p1g.rowNames().includes("Ayesha Rahman")`, 12000);
    const before = await studentByName("Ayesha Rahman");
    await evaluate(`window.__p1g.rowButton("Ayesha Rahman", "View")`);
    await waitFor(`window.__p1g.modalText().includes("TXN-A1")`, 10000);
    await sleep(400);
    await evaluate("window.__p1g.clickEditFirstSubmitted()");
    await sleep(300);
    await evaluate(`window.__p1g.setFirstSubmittedMock("1")`);
    await sleep(200);
    await evaluate("window.__p1g.clickSave()");
    await waitText("Mock updated: TXN-A1", 10000);
    await sleep(1200);
    const doc = await studentByName("Ayesha Rahman");
    const entry = doc.mocks.find((m) => m.transactionId === "TXN-A1");
    assert(entry.mock === 1, `edited mock ${entry.mock}`);
    assert(doc.totalMock === before.totalMock - 2, `totalMock ${doc.totalMock} != ${before.totalMock - 2}`);
    assert(doc.mock === before.mock - 2, `remaining ${doc.mock} != ${before.mock - 2}`);
    return `TXN-A1 3->1, totalMock ${before.totalMock}->${doc.totalMock}`;
  });

  /* =================== 6. Partial success =================== */
  checkpoint("6 partial success");

  await check("a failed second write is reported as a failure while the first write stays applied", async () => {
    await evaluate("window.__p1g.closeModal()");
    await sleep(300);
    await evaluate(`window.__p1g.search("gulshan")`);
    await waitFor(`window.__p1g.rowNames().includes("Gulshan Kabir")`, 12000);
    const before = await studentByName("Gulshan Kabir");
    await evaluate(`window.__p1g.rowButton("Gulshan Kabir", "View")`);
    await waitFor(`window.__p1g.modalText().includes("TXN-G1")`, 10000);
    await sleep(400);

    // The ADD must succeed, the EDIT must fail.
    interceptor = async (p) =>
      p.request.url.includes("/api/v1/user/update-one/") ? { fail: true } : null;
    await enableFetch([{ urlPattern: "*api/v1/user/update-one/*", requestStage: "Request" }]);

    await evaluate("window.__p1g.clickEditFirstSubmitted()");
    await sleep(300);
    await evaluate(`window.__p1g.setFirstSubmittedMock("1")`);
    await evaluate(`window.__p1g.setAddField("Mock type", "IELTS")`);
    await evaluate(`window.__p1g.setAddField("Test type", "Paper-Based")`);
    await evaluate(`window.__p1g.setAddField("Test system", "Academic")`);
    await evaluate(`window.__p1g.setAddField("Mock name", "2")`);
    await evaluate(`window.__p1g.setAddField("Transaction ID", "TXN-PS1")`);
    await evaluate(`window.__p1g.setAddField("MR validation duration", "6 Months")`);
    await sleep(200);
    await evaluate("window.__p1g.clickSave()");
    await waitText("Error updating mock: TXN-G1", 12000);
    await sleep(1500);
    await disableFetch();

    const doc = await studentByName("Gulshan Kabir");
    assert(doc.mocks.some((m) => m.transactionId === "TXN-PS1"), "the successful add was not persisted");
    const edited = doc.mocks.find((m) => m.transactionId === "TXN-G1");
    const original = before.mocks.find((m) => m.transactionId === "TXN-G1");
    assert(edited.mock === original.mock, `the failed edit was applied (${original.mock} -> ${edited.mock})`);
    const text = await bodyText();
    assert(/Error updating mock/.test(text), "the failure was not visible");
    assert(doc.totalMock === before.totalMock + 2, `totalMock ${doc.totalMock} != ${before.totalMock + 2}`);
    return `add persisted (TXN-PS1), edit failed and was not applied, totalMock ${before.totalMock}->${doc.totalMock}`;
  });

  /* =================== 7. Duplicate submission =================== */
  checkpoint("7 duplicate submission");

  await check("a second Save click while the first is pending sends no second request", async () => {
    await evaluate("window.__p1g.closeModal()");
    await sleep(300);
    await evaluate(`window.__p1g.search("chandni")`);
    await waitFor(`window.__p1g.rowNames().includes("Chandni Akter")`, 12000);
    await evaluate(`window.__p1g.rowButton("Chandni Akter", "View")`);
    await waitFor(`window.__p1g.modalText().includes("TXN-C1")`, 10000);
    await sleep(400);
    const before = mark();
    interceptor = async (p) =>
      p.request.url.includes("/api/v1/user/update-multiple/") ? { delayMs: 1500 } : null;
    await enableFetch([{ urlPattern: "*api/v1/user/update-multiple/*", requestStage: "Request" }]);
    await evaluate(`window.__p1g.setAddField("Mock type", "IELTS")`);
    await evaluate(`window.__p1g.setAddField("Test type", "Paper-Based")`);
    await evaluate(`window.__p1g.setAddField("Test system", "Academic")`);
    await evaluate(`window.__p1g.setAddField("Mock name", "1")`);
    await evaluate(`window.__p1g.setAddField("Transaction ID", "TXN-DBL1")`);
    await evaluate(`window.__p1g.setAddField("MR validation duration", "6 Months")`);
    await sleep(200);
    await evaluate("window.__p1g.clickSave()");
    await sleep(120);
    const disabled = await evaluate("window.__p1g.saveDisabled()");
    await evaluate("window.__p1g.clickSave()");
    await sleep(400);
    await evaluate("window.__p1g.clickSave()");
    await waitText("New mock entries saved.", 15000);
    await sleep(1500);
    await disableFetch();
    const writes = writeCalls(callsSince(before), "/api/v1/user/update-multiple/");
    assert(writes.length === 1, `${writes.length} add writes for one intended action`);
    assert(disabled === true, "the Save control was not disabled while saving");
    const doc = await studentByName("Chandni Akter");
    assert(doc.mocks.filter((m) => m.transactionId === "TXN-DBL1").length === 1, "duplicate entitlement rows");
    return `1 write, Save disabled while pending, 1 entitlement row`;
  });

  await check("a second Block click while the first is pending sends no second request", async () => {
    await evaluate("window.__p1g.closeModal()");
    await sleep(300);
    await evaluate(`window.__p1g.search("")`);
    await waitFor(`window.__p1g.rows().length === 10`, 15000);
    await sleep(400);
    const before = mark();
    interceptor = async (p) => (p.request.url.includes("/api/v1/user/block/") ? { delayMs: 1500 } : null);
    await enableFetch([{ urlPattern: "*api/v1/user/block/*", requestStage: "Request" }]);
    const name = await evaluate(`window.__p1g.firstRowButton("Block")`);
    assert(name, "no unblocked row on this page");
    await sleep(100);
    await evaluate(`window.__p1g.rowButton(${JSON.stringify(name)}, "Block")`);
    await sleep(100);
    await evaluate(`window.__p1g.rowButton(${JSON.stringify(name)}, "Block")`);
    await sleep(2600);
    await disableFetch();
    const writes = writeCalls(callsSince(before), "/api/v1/user/block/");
    assert(writes.length === 1, `${writes.length} block writes for one intended action`);
    // leave the fixture unchanged for later steps
    if (db) {
      const doc = await studentByName(name);
      if (doc && doc.isDeleted === true) {
        await db.collection("users").updateOne({ _id: doc._id }, { $set: { isDeleted: false } });
      }
    }
    return `1 block write for 3 clicks`;
  });

  /* =================== 8. Read retry never replays a mutation =================== */
  checkpoint("8 read retry");

  await check("a failed refresh is a read error, and Retry re-reads without replaying the mutation", async () => {
    await evaluate(`window.__p1g.search("")`);
    await waitFor(`window.__p1g.rows().length === 10`, 15000);
    await sleep(400);
    const before = mark();
    // Fail the list request that follows the block mutation refresh.
    let failNextList = false;
    interceptor = async (p) => {
      if (failNextList && p.request.url.includes("/api/v1/admin/students?")) {
        failNextList = false;
        return { fail: true };
      }
      return null;
    };
    await enableFetch([
      { urlPattern: "*api/v1/admin/students*", requestStage: "Request" },
      { urlPattern: "*api/v1/user/block/*", requestStage: "Request" },
    ]);
    const name = await evaluate(`(() => {
      for (const r of window.__p1g.rows()) {
        const b = [...r.querySelectorAll("button")].find((x) => x.textContent.trim() === "Block");
        if (b) return r.children[0].textContent.trim();
      }
      return null;
    })()`);
    assert(name, "no unblocked row on this page");
    failNextList = true;
    await evaluate(`window.__p1g.rowButton(${JSON.stringify(name)}, "Block")`);
    await waitText("Students could not be loaded.", 15000);
    const errorText = await bodyText();
    assert(/Retry/.test(errorText), "no Retry control");
    const mutationsBefore = writeCalls(callsSince(before), "/api/v1/user/block/").length;
    await disableFetch();
    const retryMark = mark();
    await evaluate(`[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Retry").click()`);
    await waitFor(`window.__p1g.rows().length > 0`, 15000);
    await sleep(600);
    const afterRetry = callsSince(retryMark);
    const replayed = writeCalls(afterRetry, "/api/v1/user/block/");
    const reads = afterRetry.filter((r) => r.url.includes("/api/v1/admin/students?"));
    assert(replayed.length === 0, `${replayed.length} mutation replay(s) on Retry`);
    assert(reads.length >= 1, "Retry issued no read");
    assert(mutationsBefore === 1, `${mutationsBefore} block requests during the failed refresh`);
    if (db) {
      const doc = await studentByName(name);
      if (doc && doc.isDeleted === true) {
        await db.collection("users").updateOne({ _id: doc._id }, { $set: { isDeleted: false } });
      }
    }
    return `1 mutation, retry issued ${reads.length} read(s) and 0 mutations`;
  });

  /* =================== 9. Search attribution =================== */
  checkpoint("9 search attribution");

  await check("no list request is issued before the 400 ms debounce, then one with the term", async () => {
    await evaluate(`window.__p1g.search("")`);
    await waitFor(`window.__p1g.rows().length === 10`, 15000);
    await sleep(500);
    const before = mark();
    await evaluate(`window.__p1g.search("bilal")`);
    await sleep(150);
    const early = callsSince(before).filter((r) => r.method === "GET" && r.url.includes("/api/v1/admin/students?"));
    assert(early.length === 0, `${early.length} request(s) before the debounce: ${early.map((c) => c.url.slice(API.length)).join(" | ")}`);
    await waitFor(`window.__p1g.rows().length === 1`, 12000);
    const calls = callsSince(before).filter((r) => r.method === "GET" && r.url.includes("/api/v1/admin/students?"));
    assert(calls.length === 1, `${calls.length} requests: ${calls.map((c) => `${c.url.slice(API.length)} @+${c.t - calls[0].t}ms req=${c.id.slice(-6)}`).join(" | ")}`);
    const url = new URL(calls[0].url);
    assert(url.searchParams.get("search") === "bilal", calls[0].url);
    assert(url.searchParams.get("page") === "1", `page ${url.searchParams.get("page")}`);
    const caption = await evaluate("window.__p1g.caption()");
    assert(/Showing 1 of 1/.test(caption), caption);
    assert(/Search: "bilal"/.test(caption), `attribution missing: ${caption}`);
    return `0 early requests, 1 request with search=bilal page=1, "${caption}"`;
  });

  await check("results stay attributed to the effective query while typing", async () => {
    await evaluate(`window.__p1g.search("bilal h")`);
    await sleep(150);
    const caption = await evaluate("window.__p1g.caption()");
    assert(/Search: "bilal"/.test(caption), `caption changed before the debounce: ${caption}`);
    await sleep(600);
    const after = await evaluate("window.__p1g.caption()");
    assert(/Search: "bilal h"/.test(after), `caption did not follow the settled term: ${after}`);
    return `"bilal" until settled, then "bilal h"`;
  });

  await check("clearing the search restores the unfiltered first page", async () => {
    await evaluate(`window.__p1g.search("")`);
    await waitFor(`window.__p1g.rows().length === 10`, 12000);
    const caption = await evaluate("window.__p1g.caption()");
    assert(/Showing 10 of/.test(caption), caption);
    assert(!/Search:/.test(caption), "the cleared term is still attributed");
    return caption;
  });

  /* =================== 10. Pagination + correction =================== */
  checkpoint("10 pagination");

  await check("the last page is reachable from server metadata", async () => {
    await evaluate(`window.__p1g.clickPager("Next")`);
    await sleep(700);
    await evaluate(`window.__p1g.clickPager("Next")`);
    await waitFor(`(window.__p1g.pageLabel() || {}).page === 3`, 12000);
    const page = await evaluate("window.__p1g.pageLabel()");
    const nextDisabled = await evaluate(`window.__p1g.pagerDisabled("Next")`);
    assert(page.page === 3 && page.totalPages === 3, JSON.stringify(page));
    assert(nextDisabled === true, "Next was enabled on the last page");
    return `page 3/3, Next disabled`;
  });

  await check("a mutation on the last page corrects an out-of-range page once", async () => {
    // Shrink the population so the current page no longer exists.
    if (!db) throw new Error("no database configured");
    const docs = await db
      .collection("users")
      .find({ role: "user", _id: { $nin: [] } })
      .sort({ _id: -1 })
      .limit(9)
      .toArray();
    const ids = docs.map((d) => d._id);
    await deleteStudents({ _id: { $in: ids } });
    await sleep(100);
    const name = await evaluate("window.__p1g.rowNames()[0]");
    assert(name, "no row on the last page");
    const before = mark();
    await evaluate(`window.__p1g.rowButton(${JSON.stringify(name)}, "Block")`);
    await waitText("User blocked successfully", 10000);
    await sleep(1500);
    const pages = callsSince(before)
      .filter((r) => r.url.includes("/api/v1/admin/students?"))
      .map((r) => Number(new URL(r.url).searchParams.get("page")));
    const page = await evaluate("window.__p1g.pageLabel()");
    assert(page.page <= page.totalPages, `published an impossible page ${JSON.stringify(page)}`);
    assert(page.page === 2, `expected the corrected page 2, got ${JSON.stringify(page)}`);
    const caption = await evaluate("window.__p1g.caption()");
    assert(!/No users match/.test(caption), "an empty page was published as a successful result");
    if (db) {
      const doc = await studentByName(name);
      if (doc && doc.isDeleted === true) {
        await db.collection("users").updateOne({ _id: doc._id }, { $set: { isDeleted: false } });
      }
    }
    return `requested pages [${pages.join(",")}] -> page ${page.page}/${page.totalPages}`;
  });

  await check("a second out-of-range answer falls back to page 1 with a visible notice", async () => {
    if (!db) throw new Error("no database configured");
    const ObjectId = ObjectIdLike;
    const extra = [];
    for (let n = 31; n <= 40; n += 1) {
      extra.push({
        _id: new ObjectId(`6611${"0".repeat(18)}${n}`),
        name: `P1G Extra ${n}`,
        email: `p1g.extra${n}@example.test`,
        role: "user",
        status: "active",
        isDeleted: false,
        totalMock: 0,
        mock: 0,
        mocks: [],
        createdAt: new Date(),
      });
    }
    await db.collection("users").insertMany(extra);
    await evaluate(`window.__p1g.setFilter("accountState", "all")`);
    await sleep(700);
    await evaluate(`window.__p1g.search("")`);
    await sleep(700);
    // 30 students now: page 3 exists and is reachable.
    while ((await evaluate("(window.__p1g.pageLabel() || {}).page")) < 3) {
      const moved = await evaluate(`window.__p1g.clickPager("Next")`);
      if (!moved) break;
      await sleep(700);
    }
    await waitFor(`(window.__p1g.pageLabel() || {}).page === 3`, 12000);
    const onPage3 = await evaluate("window.__p1g.pageLabel()");
    assert(onPage3.totalPages === 3, `expected 3 pages, got ${JSON.stringify(onPage3)}`);

    // Shrink once: page 3 is now out of range, so the mutation refresh will be
    // corrected to page 2. The corrected request is then held open while the
    // population shrinks again, which is the repeated-shortfall scenario.
    await deleteStudents({ _id: { $in: extra.map((doc) => doc._id) } });
    let shrank = false;
    interceptor = async (p) => {
      if (p.request.method !== "GET") return null;
      const url = new URL(p.request.url);
      if (url.pathname.endsWith("/admin/students") && url.searchParams.get("page") === "2" && !shrank) {
        shrank = true;
        const lowest = await db.collection("users").find({ role: "user" }).sort({ _id: 1 }).limit(10).toArray();
        await deleteStudents({ _id: { $in: lowest.map((doc) => doc._id) } });
      }
      return null;
    };
    await enableFetch([{ urlPattern: "*api/v1/admin/students*", requestStage: "Request" }]);

    const target = await evaluate(`(() => {
      for (const r of window.__p1g.rows()) {
        const b = [...r.querySelectorAll("button")].find((x) => x.textContent.trim() === "Block");
        if (b) return r.children[0].textContent.trim();
      }
      return null;
    })()`);
    assert(target, "no blockable row on the last page");
    await evaluate(`window.__p1g.rowButton(${JSON.stringify(target)}, "Block")`);
    await waitFor(`window.__p1g.pageLabel() !== null`, 10000);
    await sleep(3500);
    await disableFetch();

    const page = await evaluate("window.__p1g.pageLabel()");
    const notice = await evaluate("window.__p1g.notice()");
    const caption = await evaluate("window.__p1g.caption()");
    assert(shrank === true, "the corrected request was not observed, so the scenario did not run");
    assert(page.page <= page.totalPages, `published an impossible page ${JSON.stringify(page)}`);
    assert(page.page === 1 && page.totalPages === 1, `expected the page-1 fallback, got ${JSON.stringify(page)}`);
    assert(notice.length > 0, "the fallback to page 1 was silent");
    assert(!/No users match/.test(caption) || page.totalPages === 1, "an empty page was presented as ordinary");
    return `30 -> 20 -> 10 students, page 3 request: published page ${page.page}/${page.totalPages} with notice "${notice}"`;
  });

  await check("page 1 is always valid when the population becomes empty", async () => {
    if (!db) throw new Error("no database configured");
    await deleteStudents({ role: "user" });
    await evaluate(`window.__p1g.setFilter("accountState", "blocked")`);
    await sleep(900);
    await evaluate(`window.__p1g.setFilter("accountState", "all")`);
    await waitFor(`/No users match|Showing 0/.test(window.__p1g.caption())`, 15000);
    const page = await evaluate("window.__p1g.pageLabel()");
    assert(page.page === 1, `page ${JSON.stringify(page)}`);
    const caption = await evaluate("window.__p1g.caption()");
    assert(/Showing 0 of 0/.test(caption), caption);
    return `empty population -> page 1/1, "${caption}"`;
  });

  /* =================== 12. Modal identity and absence (P1-H-C1) =================== */
  checkpoint("12 modal identity");

  // A dedicated, deterministic population for LUM-I64 / LUM-I65. Synthetic
  // values only; the ids sit above the base population, and the previous
  // checkpoint emptied the collection, so these are the only rows.
  if (!db) throw new Error("no database configured for the modal scenarios");
  const MODAL_HEX = Math.floor(Date.parse("2026-11-29T00:00:00.000Z") / 1000)
    .toString(16)
    .padStart(8, "0");
  const modalId = (n) => new ObjectIdLike(MODAL_HEX + String(n).padStart(16, "0"));
  const modalMock = (transactionId, count) => ({
    transactionId,
    mock: count,
    mockType: "IELTS",
    testType: "Paper-Based",
    testSystem: "Academic",
    mrValidation: "1 Month",
    mrValidationExpiry: new Date("2027-06-01T00:00:00.000Z"),
    createdAt: new Date("2026-11-20T00:00:00.000Z"),
  });
  const modalBase = {
    role: "user",
    status: "active",
    isDeleted: false,
    createdAt: new Date("2026-11-20T00:00:00.000Z"),
    mockType: "IELTS",
    testType: "Paper-Based",
    testSystem: "Academic",
  };
  await db.collection("users").insertMany([
    {
      ...modalBase,
      _id: modalId(1),
      name: "Meera Chowdhury",
      email: "meera.chowdhury@example.test",
      passportNumber: "PM0000001",
      contactNo: 1700000011,
      transactionId: "TXN-M1",
      mocks: [modalMock("TXN-M1", 1)],
      totalMock: 1,
      mock: 1,
    },
    {
      ...modalBase,
      _id: modalId(2),
      name: "Nabil Karim",
      email: "nabil.karim@example.test",
      passportNumber: "PN0000001",
      contactNo: 1700000012,
      transactionId: "TXN-N1",
      mocks: [modalMock("TXN-N1", 2)],
      totalMock: 2,
      mock: 2,
    },
    {
      ...modalBase,
      _id: modalId(3),
      name: "Rumana Haque",
      email: "rumana.haque@example.test",
      passportNumber: "PR0000001",
      contactNo: 1700000013,
      transactionId: "TXN-R0",
      mocks: [],
      totalMock: 0,
      mock: 0,
    },
  ]);

  await navigate(`${FRONTEND}/admin/dashboard`);
  await waitFor(`window.__p1g.rows().length === 3`, 25000);
  await sleep(700);

  const openStudent = async (name, marker) => {
    await evaluate(`window.__p1g.rowButton(${JSON.stringify(name)}, "View")`);
    await waitFor("window.__p1g.modalOpen()", 8000);
    if (marker) {
      await waitFor(`window.__p1g.modalText().includes(${JSON.stringify(marker)})`, 10000);
    }
    await sleep(300);
  };

  const fillAdd = async (mockName, txn) => {
    await evaluate(`window.__p1g.setAddField("Mock type", "IELTS")`);
    await evaluate(`window.__p1g.setAddField("Test type", "Paper-Based")`);
    await evaluate(`window.__p1g.setAddField("Test system", "Academic")`);
    await evaluate(`window.__p1g.setAddField("Mock name", ${JSON.stringify(mockName)})`);
    await evaluate(`window.__p1g.setAddField("Transaction ID", ${JSON.stringify(txn)})`);
    await evaluate(`window.__p1g.setAddField("MR validation duration", "6 Months")`);
    await sleep(150);
  };

  // Toasts auto-dismiss, so a single late read of the page can miss a message
  // that was correctly shown earlier. Sample the visible text over the window.
  const observedText = new Set();
  const collectBody = async (ms) => {
    observedText.clear();
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const text = await evaluate("document.body.innerText");
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (trimmed) observedText.add(trimmed);
      }
      await sleep(250);
    }
  };
  const observed = (pattern) => [...observedText].some((line) => pattern.test(line));

  await check("a completed save cannot publish into the next student's modal", async () => {
    const meera = await studentByName("Meera Chowdhury");
    await openStudent("Meera Chowdhury", "TXN-M1");
    await fillAdd("2", "TXN-SCEN-C1");
    const meeraId = String(meera._id);
    const before = mark();
    // Delay Meera's write at the browser boundary; the real backend and the
    // real database are used throughout.
    interceptor = async (p) =>
      p.request.method === "PUT" && p.request.url.includes(`/api/v1/user/update-multiple/${meeraId}`)
        ? { delayMs: 2600 }
        : null;
    await enableFetch([{ urlPattern: "*api/v1/user/update-multiple/*", requestStage: "Request" }]);
    await evaluate("window.__p1g.clickSave()");
    await sleep(250);
    assert((await evaluate("window.__p1g.saveDisabled()")) === true, "the save guard was not visible");
    await evaluate("window.__p1g.closeModal()");
    await sleep(200);
    assert((await evaluate("window.__p1g.modalOpen()")) === false, "the modal did not close");

    await openStudent("Nabil Karim", "TXN-N1");
    await fillAdd("99", "DRAFT-B");
    await sleep(3400);

    const text = await evaluate("window.__p1g.modalText()");
    assert(!text.includes("TXN-SCEN-C1"), "Meera's new row appeared in Nabil's modal");
    assert(text.includes("nabil.karim@example.test"), "Nabil's identity was lost");
    const draft = await evaluate(`window.__p1g.fieldValue("Transaction ID")`);
    assert(draft === "DRAFT-B", `Nabil's unsaved draft was overwritten: ${JSON.stringify(draft)}`);
    assert((await evaluate("window.__p1g.saveDisabled()")) === false, "the save guard was never released");
    await disableFetch();

    const updated = await studentByName("Meera Chowdhury");
    assert(updated.mocks.some((m) => m.transactionId === "TXN-SCEN-C1"), "the write did not persist on Meera");
    const nabil = await studentByName("Nabil Karim");
    assert(!nabil.mocks.some((m) => m.transactionId === "TXN-SCEN-C1"), "the write leaked to Nabil");
    const writes = writeCalls(callsSince(before), "/api/v1/user/update-multiple/");
    assert(writes.length === 1, `${writes.length} add writes for one intended action`);
    assert(writes[0].url.includes(meeraId), "the write targeted the wrong student");
    const reads = callsSince(before).filter((r) => r.url.includes("/api/v1/admin/students?"));
    assert(reads.length >= 1, "the authoritative list was not refreshed");
    return `1 write to Meera, Nabil's modal and draft untouched, ${reads.length} refresh read(s)`;
  });

  await check("a late success after closure publishes nothing and still persists", async () => {
    await evaluate("window.__p1g.closeModal()");
    await sleep(250);
    await evaluate(`window.__p1g.search("meera")`);
    await waitFor(`window.__p1g.rowNames().includes("Meera Chowdhury")`, 12000);
    await openStudent("Meera Chowdhury", "TXN-M1");
    await fillAdd("1", "TXN-SCEN-C2");
    const before = mark();
    interceptor = async (p) =>
      p.request.method === "PUT" && p.request.url.includes("/api/v1/user/update-multiple/")
        ? { delayMs: 1800 }
        : null;
    await enableFetch([{ urlPattern: "*api/v1/user/update-multiple/*", requestStage: "Request" }]);
    await evaluate("window.__p1g.clickSave()");
    await sleep(250);
    await evaluate("window.__p1g.closeModal()");
    await sleep(2500);
    await disableFetch();

    assert((await evaluate("window.__p1g.modalOpen()")) === false, "the modal reopened by itself");
    const text = await bodyText();
    assert(!/TXN-SCEN-C2/.test(text), "the late row was published into the page");
    const doc = await studentByName("Meera Chowdhury");
    assert(
      doc.mocks.filter((m) => m.transactionId === "TXN-SCEN-C2").length === 1,
      "the write was lost when the modal closed"
    );
    const writes = writeCalls(callsSince(before), "/api/v1/user/update-multiple/");
    assert(writes.length === 1, `${writes.length} writes for one intended action`);
    return "modal stayed closed, 1 write persisted, no late publication";
  });

  await check("a late failure after closure reports the failure and writes nothing", async () => {
    await evaluate(`window.__p1g.search("meera")`);
    await waitFor(`window.__p1g.rowNames().includes("Meera Chowdhury")`, 12000);
    await openStudent("Meera Chowdhury", "TXN-M1");
    await fillAdd("1", "TXN-SCEN-C3");
    const before = mark();
    interceptor = async (p) => {
      if (p.request.method === "PUT" && p.request.url.includes("/api/v1/user/update-multiple/")) {
        await sleep(1200);
        return { fail: true };
      }
      return null;
    };
    await enableFetch([{ urlPattern: "*api/v1/user/update-multiple/*", requestStage: "Request" }]);
    await evaluate("window.__p1g.clickSave()");
    await sleep(250);
    await evaluate("window.__p1g.closeModal()");
    await sleep(1800);
    await disableFetch();

    assert((await evaluate("window.__p1g.modalOpen()")) === false, "the modal reopened on a failure");
    const text = await bodyText();
    assert(/Failed to save new entries\./.test(text), "the failure was not reported");
    const doc = await studentByName("Meera Chowdhury");
    assert(
      !doc.mocks.some((m) => m.transactionId === "TXN-SCEN-C3"),
      "a failed write was applied"
    );
    const writes = writeCalls(callsSince(before), "/api/v1/user/update-multiple/");
    assert(writes.length === 1, `${writes.length} attempted writes`);
    return "modal stayed closed, failure visible, nothing persisted, 1 attempt";
  });

  await check("closing and reopening the same student is a new modal generation", async () => {
    await evaluate(`window.__p1g.search("meera")`);
    await waitFor(`window.__p1g.rowNames().includes("Meera Chowdhury")`, 12000);
    await openStudent("Meera Chowdhury", "TXN-M1");
    await fillAdd("1", "TXN-SCEN-C4");
    const before = mark();
    interceptor = async (p) =>
      p.request.method === "PUT" && p.request.url.includes("/api/v1/user/update-multiple/")
        ? { delayMs: 2200 }
        : null;
    await enableFetch([{ urlPattern: "*api/v1/user/update-multiple/*", requestStage: "Request" }]);
    await evaluate("window.__p1g.clickSave()");
    await sleep(250);
    await evaluate("window.__p1g.closeModal()");
    await sleep(200);
    await openStudent("Meera Chowdhury", "TXN-M1");
    await sleep(2800);
    await disableFetch();

    const occurrences = await evaluate(`window.__p1g.submittedOccurrences("TXN-SCEN-C4")`);
    assert(occurrences <= 1, `the reopened modal received a duplicate publication: ${occurrences}`);
    const doc = await studentByName("Meera Chowdhury");
    const purchased = await evaluate(`window.__p1g.detailsFigure("Purchased:")`);
    assert(purchased === String(doc.totalMock), `Purchased "${purchased}" != persisted ${doc.totalMock}`);
    const writes = writeCalls(callsSince(before), "/api/v1/user/update-multiple/");
    assert(writes.length === 1, `${writes.length} writes for one intended action`);

    // The authoritative history is read when the modal is opened again.
    await evaluate("window.__p1g.closeModal()");
    await sleep(250);
    await openStudent("Meera Chowdhury", "TXN-M1");
    await sleep(600);
    const after = await evaluate(`window.__p1g.submittedOccurrences("TXN-SCEN-C4")`);
    assert(after === 1, `the authoritative history shows ${after} occurrence(s)`);
    return `no duplicate publication, Purchased ${purchased}, history re-read once`;
  });

  await check("a partial success with a modal identity change is reported without leaking", async () => {
    await evaluate("window.__p1g.closeModal()");
    await sleep(250);
    await evaluate(`window.__p1g.search("meera")`);
    await waitFor(`window.__p1g.rowNames().includes("Meera Chowdhury")`, 12000);
    await openStudent("Meera Chowdhury", "TXN-M1");
    const before = await studentByName("Meera Chowdhury");
    const original = before.mocks.find((m) => m.transactionId === "TXN-M1");
    await evaluate("window.__p1g.clickEditFirstSubmitted()");
    await sleep(250);
    await evaluate(`window.__p1g.setFirstSubmittedMock("5")`);
    await fillAdd("2", "TXN-SCEN-C5");
    const markBefore = mark();
    interceptor = async (p) => {
      if (p.request.method !== "PUT") return null;
      if (p.request.url.includes("/api/v1/user/update-one/")) {
        await sleep(700);
        return { fail: true };
      }
      if (p.request.url.includes("/api/v1/user/update-multiple/")) return { delayMs: 1600 };
      return null;
    };
    await enableFetch([
      { urlPattern: "*api/v1/user/update-multiple/*", requestStage: "Request" },
      { urlPattern: "*api/v1/user/update-one/*", requestStage: "Request" },
    ]);
    await evaluate("window.__p1g.clickSave()");
    await sleep(250);
    await evaluate("window.__p1g.closeModal()");
    await sleep(200);
    // Nabil is outside the "meera" search, so the list is widened before his
    // modal is opened. The add is still in flight at this point.
    await evaluate(`window.__p1g.search("")`);
    await waitFor(`window.__p1g.rows().length === 3`, 15000);
    await sleep(250);
    await openStudent("Nabil Karim", "TXN-N1");
    await collectBody(3800);
    await disableFetch();

    const text = await evaluate("window.__p1g.modalText()");
    assert(!text.includes("TXN-SCEN-C5"), "Meera's added row leaked into Nabil's modal");
    assert(observed(/New mock entries saved\./), "the successful add was not reported");
    assert(observed(/Error updating mock: TXN-M1/), "the failed edit was not reported");
    const doc = await studentByName("Meera Chowdhury");
    assert(doc.mocks.some((m) => m.transactionId === "TXN-SCEN-C5"), "the successful add did not persist");
    assert(
      doc.mocks.find((m) => m.transactionId === "TXN-M1").mock === original.mock,
      "the failed edit was applied"
    );
    assert(doc.totalMock === before.totalMock + 2, `totalMock ${doc.totalMock} != ${before.totalMock + 2}`);
    const writes = writeCalls(callsSince(markBefore), "/api/v1/user/update-multiple/");
    assert(writes.length === 1, `${writes.length} add writes`);
    return "add persisted, edit failed and reported, Nabil's modal untouched";
  });

  /* =================== 13. Modal absence (P1-H-C1) =================== */
  checkpoint("13 modal absence");

  await check("a status change that empties the selected student's filter closes the modal with a notice", async () => {
    await evaluate("window.__p1g.closeModal()");
    await sleep(250);
    await evaluate(`window.__p1g.search("")`);
    await waitFor(`window.__p1g.rows().length === 3`, 15000);
    await evaluate(`window.__p1g.setFilter("status", "active")`);
    await sleep(900);
    const captionBefore = await evaluate("window.__p1g.caption()");
    const match = captionBefore.match(/Showing (\d+) of (\d+) matching/);
    assert(match, `caption "${captionBefore}"`);
    const matchingBefore = Number(match[2]);

    await openStudent("Meera Chowdhury", "TXN-M1");
    assert(
      (await evaluate(`window.__p1g.detailsFigure("Status:")`)) === "active",
      "the modal did not open on an active student"
    );
    // Synthetic interaction: the row control sits behind the modal overlay, so
    // it is dispatched from the page. This reproduces the P1-H scenario; it is
    // NOT an ordinary user path.
    await evaluate(`window.__p1g.setStatus("Meera Chowdhury", "checked")`);
    await waitText("User status updated successfully", 10000);
    await waitFor("window.__p1g.modalOpen() === false", 12000);

    const notice = await evaluate("window.__p1g.modalNotice()");
    assert(notice.length > 0, "the modal closed without an explanation");
    assert(/information has changed/.test(notice), `unexpected notice: ${notice}`);
    const captionAfter = await evaluate("window.__p1g.caption()");
    const after = captionAfter.match(/Showing (\d+) of (\d+) matching/);
    assert(after, `caption "${captionAfter}"`);
    assert(Number(after[2]) === matchingBefore - 1, `matching ${after[2]} != ${matchingBefore - 1}`);
    const doc = await studentByName("Meera Chowdhury");
    assert(doc.status === "checked", `persisted status ${doc.status}`);
    assert(
      (await evaluate(`document.querySelector("#statusFilter").value`)) === "active",
      "the active filter was changed"
    );
    const rows = await evaluate("window.__p1g.rowNames()");
    assert(rows.length > 0, "the table was emptied by the absence handling");
    return `closed with "${notice}", matching ${matchingBefore} -> ${after[2]}, filter intact`;
  });

  await check("a failed refresh never closes the modal and never replays the mutation", async () => {
    await evaluate(`window.__p1g.setFilter("status", "all")`);
    await sleep(900);
    await evaluate(`window.__p1g.search("")`);
    await waitFor(`window.__p1g.rows().length === 3`, 15000);
    await sleep(300);
    await openStudent("Nabil Karim", "TXN-N1");
    const before = mark();
    let failNextList = false;
    interceptor = async (p) => {
      if (failNextList && p.request.url.includes("/api/v1/admin/students?")) {
        failNextList = false;
        return { fail: true };
      }
      return null;
    };
    await enableFetch([
      { urlPattern: "*api/v1/admin/students*", requestStage: "Request" },
      { urlPattern: "*api/v1/user/block/*", requestStage: "Request" },
    ]);
    failNextList = true;
    // Synthetic: block a different student while Nabil's modal is open.
    await evaluate(`window.__p1g.rowButton("Rumana Haque", "Block")`);
    await waitText("Students could not be loaded.", 15000);

    assert((await evaluate("window.__p1g.modalOpen()")) === true, "a failed refresh closed the modal");
    assert((await evaluate("window.__p1g.modalText()")).includes("TXN-N1"), "the modal lost its data");
    const writes = writeCalls(callsSince(before), "/api/v1/user/block/");
    assert(writes.length === 1, `${writes.length} block writes for one intended action`);
    assert(writes[0].url.includes(String((await studentByName("Rumana Haque"))._id)), "the wrong student was blocked");
    await disableFetch();

    await evaluate(`[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Retry").click()`);
    await waitFor(`window.__p1g.rows().length > 0`, 15000);
    await sleep(700);
    const replayed = writeCalls(callsSince(before), "/api/v1/user/block/").length - writes.length;
    assert(replayed === 0, `${replayed} mutation replay(s) on Retry`);
    assert((await evaluate("window.__p1g.modalOpen()")) === true, "the retry closed the modal");
    return "failed refresh kept the modal open, 1 mutation, 0 replays on Retry";
  });

  /* =================== 14. Authorization at the UI boundary =================== */
  checkpoint("14 authorization");

  if (BDM_TOKEN) {
    await check("a bdm session cannot reach the Admin dashboard", async () => {
      // Set the session for the origin itself, then navigate: Network.setCookie
      // for an IP host is unreliable, document.cookie is not. The admin session
      // script is removed so it cannot re-seed an admin token on the next load.
      await cdp.send("Page.removeScriptToEvaluateOnNewDocument", {
        identifier: adminSessionScript.identifier,
      });
      await evaluate(`try { localStorage.setItem("accessToken", ${JSON.stringify(BDM_TOKEN)}); } catch (e) {}`);
      await evaluate(`document.cookie = "accessToken=" + ${JSON.stringify(BDM_TOKEN)} + "; path=/; SameSite=Lax"`);
      await sleep(300);
      await navigate(`${FRONTEND}/admin/dashboard`);
      await sleep(1800);
      const url = await evaluate("location.pathname");
      assert(!url.startsWith("/admin"), `bdm reached ${url}`);
      return `redirected to ${url}`;
    });
  } else {
    skip("a bdm session cannot reach the Admin dashboard", "P1G_BDM_TOKEN not provided");
  }

  /* ---- finish ---- */
  const failed = results.filter((r) => r.ok === false);
  const skipped = results.filter((r) => r.ok === null);
  const passed = results.filter((r) => r.ok === true);

  const output = {
    phase: PHASE,
    ranAt: new Date().toISOString(),
    frontend: FRONTEND,
    api: API,
    database: DB_NAME || null,
    summary: { total: results.length, passed: passed.length, failed: failed.length, notRun: skipped.length },
    results,
  };
  fs.writeFileSync(OUT, JSON.stringify(output, null, 2));

  console.log("");
  console.log(`${passed.length}/${results.length - skipped.length} checks passed, ${failed.length} failed, ${skipped.length} not run`);
  if (failed.length) {
    console.log("\nFAILURES:");
    for (const f of failed) console.log(` - [${f.check}] ${f.name} :: ${f.detail}`);
  }

  try {
    await cdp.send("Browser.close");
  } catch {
    /* ignore */
  }
  if (!edge.killed) edge.kill();
  if (dbClient) await dbClient.close();
  try {
    fs.rmSync(profile, { recursive: true, force: true });
  } catch {
    /* ignore */
  }

  process.exit(failed.length ? 1 : 0);
})().catch(async (err) => {
  console.error("browser verification crashed:", err);
  try {
    if (dbClient) await dbClient.close();
  } catch {
    /* ignore */
  }
  process.exit(2);
});
