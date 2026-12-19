"use strict";

/**
 * P2-H-FIXTURE - orchestration runner for the retained P1-G Admin browser
 * harness.
 *
 * What it does, once per run:
 *   1. verifies repositories, branches, revisions and accepted artifact hashes
 *      before doing anything expensive;
 *   2. starts a task-owned disposable MongoDB single-node replica set on a free
 *      loopback port with a task-owned dbpath;
 *   3. generates the deterministic fixture (fixture.cjs) and checks its
 *      preconditions at the database level;
 *   4. starts the real backend and the real canonical frontend from isolated
 *      copies of the committed revisions (`npm ci`, local production build) on
 *      task-owned loopback ports;
 *   5. mints real JWTs signed with a per-run secret for the fixture accounts;
 *   6. verifies the fixture through the real HTTP contract;
 *   7. runs the preserved harness unchanged, driven only by `P1G_*` variables;
 *   8. asserts 36/36, records sanitized evidence, and tears the run down.
 *
 * The matrix runs twice with a freshly generated database and restarted
 * application processes, and the two fixture fingerprints must match. That is
 * the same 36 scenarios executed twice - not 72 distinct scenarios.
 *
 * Safety
 * ------
 *   - Every spawned process is tracked and only those PIDs are stopped.
 *   - Cleanup deletes only directories under the approved temp root that carry
 *     this invocation's ownership marker.
 *   - Inherited production settings (MongoDB, SMTP, JWT, CORS, VERCEL/NETLIFY)
 *     are stripped from every child environment.
 *   - Runtime Node processes start with outbound-guard.cjs preloaded. The
 *     browser itself is outside that Node-process boundary and is documented
 *     as such; it only ever navigates to the loopback frontend.
 *
 * Usage
 * -----
 *   node tests/integration/p1-admin-browser/run.cjs
 *   node tests/integration/p1-admin-browser/run.cjs --keep        (retain evidence)
 *   node tests/integration/p1-admin-browser/run.cjs --run A       (single run)
 *
 * Exit codes
 * ----------
 *   0  both runs passed and cleanup succeeded
 *   10 entry-gate failure
 *   11 environment setup failure (copy, install, build, process start)
 *   12 run A failed
 *   13 run B failed
 *   20 completed, but cleanup could not be confirmed
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { createRequire } = require("node:module");

const HERE = __dirname;
const FRONTEND_ROOT = path.resolve(HERE, "..", "..", "..");
const WORKSPACE_ROOT = path.resolve(FRONTEND_ROOT, "..");
const BACKEND_DIR = path.join(WORKSPACE_ROOT, "Lumi_Booking_Backend");
const REFERENCE_DIR = path.join(WORKSPACE_ROOT, "Luminedge_Booking_Frontend_Production");
const HARNESS = path.join(HERE, "verify-p1g-browser.js");
const GUARD = path.join(HERE, "outbound-guard.cjs");
const FIXTURE = path.join(HERE, "fixture.cjs");
const MONGOD_BIN_ENV = "MONGOD_BIN";
const MONGOD_PROBE_TIMEOUT_MS = 15000;
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const TEMP_BASE = path.join(os.tmpdir(), "opencode");
const NPM_CLI = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");

const MARKER = "p2h-fixture-owned";
const FIXTURE_DB_PREFIX = "lumi_hotfix_test_";

const EXPECTED = Object.freeze({
  frontendBranch: "feat/production-parity-migration",
  /** Developer-committed IMG1-C1 revision; HEAD must contain it. */
  frontendAncestor: "189ae2e2db6aa47359f88e564a55000b5f1bcd41",
  /** Verified backend P3-FAST-01 baseline: parent d86f5b9, CORS maxAge only. */
  backendHead: "5f5bfbb149efab4a67ea5b987557a5e563f5f333",
  referenceHead: "cfae255e2e7f128f5aa7fbd29514e617e13ba020",
  harnessSha: "7946EC8AFB03DF326DF0CE4050AC1BBA2B674FACF6FB48EEC3A9583889B4DA6B",
  nextConfigSha: "54573E76ADA1CB8A0A205A87F9519F54C8F452CEE87895D9545C69DB0DAA2BED",
  imageSuiteSha: "EE3F81BC91ED07BAC08EA55053C04EBF990DD90A97F480AC828463A21AA69BE3",
  configTsSha: "37B48647CAFCE149C70C485217ABCA9041D1DD485BB2A440A35ABF714C3860DC",
  originSuiteSha: "68B82EF2E68D818C2288367EC18071C1C48D09B11BC9B110ECEA349247BEB317",
  frontendPackageSha: "87B95C5E06ABAC443BBEB12AC3A3C5B8CCAE1874AEBC9F2D8A86B1CAA5057600",
  frontendLockSha: "04252DCFAC686AD3535E5DA78D7D690338CDA88C3A02CFCC7D9A48D42FE1C762",
  trfPageSha: "860FFDD0F5C2D191ABE2EF9D395D044DADBB109C4CAF61894804805A22660933",
  trfTestSuiteSha: "D8CC086BFFF2AA3F5CD85DEB319E545D96324FEAADC37217BE693A9C32CBC1DC",
  backendPackageSha: "84A00FAE2990550EDE31926EDF153BA167470E62B417492A67B97F0BED684E8C",
  backendLockSha: "BB77125202E6D98B7DEDCDC9CACEC2B5D9A3E739051B3BD8E9A90A2CA9D1BEE6",
});

const DELIVERY_FILES = [
  "verify-p1g-browser.js",
  "fixture.cjs",
  "run.cjs",
  "outbound-guard.cjs",
  "README.md",
];

const INHERITED_TO_STRIP = [
  "MONGODB_URI",
  "MONGODB_DB_NAME",
  "HOTFIX_TEST_MONGODB_URI",
  "JWT_SECRET",
  "JWT_RESET_PASS_SECRET",
  "CORS_ORIGINS",
  "FRONTEND_URL",
  "FRONTEND_URL_LOCAL",
  "RESET_PASS_LINK",
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_SECURE",
  "SMTP_EMAIL",
  "SMTP_APP_PASS",
  "SMTP_REJECT_UNAUTHORIZED",
  "EMAIL",
  "APP_PASS",
  "EMAIL_FROM",
  "VERCEL",
  "NETLIFY",
  "HOSTED_BUILD",
  "NODE_OPTIONS",
  "P2H_GUARD_LOG",
  "P2H_GUARD_LABEL",
  "SKIP_INDEX_ENSURE_ON_BOOT",
  "BOOKING_FROZEN",
];

const log = (...args) => console.log(...args);
const logError = (...args) => console.error(...args);

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex").toUpperCase();
}

/**
 * Shared integration-runner MongoDB executable contract (LUM-I89).
 * Both the P1 and P2-H runners require an explicit absolute MONGOD_BIN path,
 * verify that the file is runnable and reports a MongoDB server version, and
 * never fall back to PATH, a developer-specific home directory, an existing
 * service/database, or an automatic download.
 */
function resolveMongoExecutable({ env = process.env, timeoutMs = MONGOD_PROBE_TIMEOUT_MS } = {}) {
  const raw = env[MONGOD_BIN_ENV];
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`${MONGOD_BIN_ENV} is required: set it to an explicit absolute mongod executable path`);
  }
  const supplied = raw.trim();
  if (!path.isAbsolute(supplied)) {
    throw new Error(`${MONGOD_BIN_ENV} must be an absolute path, got: ${supplied}`);
  }
  const executable = path.resolve(supplied);
  let stat;
  try {
    stat = fs.statSync(executable);
  } catch {
    throw new Error(`${MONGOD_BIN_ENV} executable not found: ${executable}`);
  }
  if (!stat.isFile()) {
    throw new Error(`${MONGOD_BIN_ENV} path is not a file: ${executable}`);
  }
  const probe = spawnSync(executable, ["--version"], {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
  });
  if (probe.error) {
    throw new Error(`${MONGOD_BIN_ENV} executable could not be run (${executable}): ${probe.error.message}`);
  }
  if (probe.status !== 0) {
    throw new Error(`${MONGOD_BIN_ENV} --version exited ${probe.status}: ${executable}`);
  }
  const output = `${probe.stdout || ""}\n${probe.stderr || ""}`;
  const match = output.match(/db version v(\d+\.\d+\.\d+)/i);
  if (!match) {
    throw new Error(`${MONGOD_BIN_ENV} is not a MongoDB server binary (no "db version vX.Y.Z" output): ${executable}`);
  }
  return { executable, version: match[1] };
}

function buildMongoArgs({ dbpath, port, replSet }) {
  return [
    "--dbpath",
    dbpath,
    "--port",
    String(port),
    "--bind_ip",
    "127.0.0.1",
    "--replSet",
    replSet,
    "--quiet",
  ];
}

function assertIsolatedMongoConfig({ root, dbpath, port, bindIp = "127.0.0.1" }) {
  if (bindIp !== "127.0.0.1") {
    throw new Error(`mongod bind address must be loopback 127.0.0.1, got ${bindIp}`);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 27017) {
    throw new Error(`refusing non-isolated mongod port: ${port}`);
  }
  const rootResolved = path.resolve(root);
  const dbResolved = path.resolve(dbpath);
  if (!(dbResolved === rootResolved || dbResolved.startsWith(rootResolved + path.sep))) {
    throw new Error(`mongod dbpath must stay inside the task temp root: ${dbpath}`);
  }
  return true;
}

function evaluateBackendIdentity({ head, clean, packageSha, lockSha }) {
  const problems = [];
  if (head !== EXPECTED.backendHead) problems.push(`HEAD ${head} != ${EXPECTED.backendHead}`);
  if (!clean) problems.push("worktree is not clean");
  if (packageSha !== EXPECTED.backendPackageSha) problems.push(`package.json ${packageSha}`);
  if (lockSha !== EXPECTED.backendLockSha) problems.push(`package-lock.json ${lockSha}`);
  return {
    ok: problems.length === 0,
    detail: problems.length ? problems.join("; ") : `backend @ ${head.slice(0, 7)}, clean, dependencies match`,
  };
}

function git(args, cwd) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${(result.stderr || "").trim()}`);
  }
  return (result.stdout || "").trim();
}

/** Raw stdout: porcelain status keeps its significant leading space. */
function gitRaw(args, cwd) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${(result.stderr || "").trim()}`);
  }
  return result.stdout || "";
}

function baseEnv() {
  const env = { ...process.env };
  for (const key of INHERITED_TO_STRIP) delete env[key];
  env.NEXT_TELEMETRY_DISABLED = "1";
  env.CI = "1";
  return env;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function canConnect(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function waitForPort(port, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await canConnect(port)) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${label} did not start listening on 127.0.0.1:${port}`);
}

async function httpJson(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

async function waitForHttp(url, timeoutMs, label, predicate = (result) => result.status < 500) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await httpJson(url);
      if (predicate(last)) return last;
    } catch (error) {
      last = { status: 0, body: String(error && error.message) };
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${label} not ready at ${url}: ${JSON.stringify(last)}`);
}

function runCommand(command, args, { cwd, env, timeoutMs = 600000, logPath }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const out = logPath ? fs.openSync(logPath, "a") : null;
    const child = spawn(command, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: ["ignore", out ?? "inherit", out ?? "inherit"],
    });
    let timer = null;
    if (timeoutMs) {
      timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }, timeoutMs);
    }
    const finish = (code, signal, error) => {
      if (timer) clearTimeout(timer);
      if (out !== null) fs.closeSync(out);
      resolve({ code, signal, durationMs: Date.now() - startedAt, error });
    };
    child.on("exit", (code, signal) => finish(code, signal));
    child.on("error", (error) => finish(-1, null, String(error)));
  });
}

function startProcess(command, args, { cwd, env, logPath }) {
  const out = fs.openSync(logPath, "a");
  const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ["ignore", out, out] });
  fs.closeSync(out);
  child.__exited = false;
  child.on("exit", () => {
    child.__exited = true;
  });
  return child;
}

async function stopProcess(child) {
  if (!child || child.__exited) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    /* ignore */
  }
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && !child.__exited) {
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  if (!child.__exited) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }
}

function npm(args) {
  if (!fs.existsSync(NPM_CLI)) throw new Error(`npm CLI not found at ${NPM_CLI}`);
  return [process.execPath, [NPM_CLI, ...args]];
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Remove browser profiles created by the harness during THIS run.
 *
 * The harness creates `os.tmpdir()/p1g-edge-*` and removes it itself, but that
 * removal is best-effort: Edge can still hold a lock for a moment after exit,
 * and the harness swallows the error. Only directories that did not exist
 * before this run are touched - pre-existing profiles (for example from the
 * historical sessions) are left alone.
 */
function sweepHarnessProfiles(before) {
  const known = before || new Set();
  const removed = [];
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const pending = fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith("p1g-edge-") && !known.has(name) && !removed.includes(name));
    if (pending.length === 0) break;
    for (const name of pending) {
      try {
        fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
        removed.push(name);
      } catch {
        /* retried below: Edge can hold the profile open for a few seconds */
      }
    }
    sleepSync(500);
  }
  const remaining = fs
    .readdirSync(os.tmpdir())
    .filter((name) => name.startsWith("p1g-edge-") && !known.has(name) && !removed.includes(name));
  return { removed, remaining };
}

/**
 * Copy the tracked worktree of a repository into an isolated directory.
 *
 * `git archive` is deliberately NOT used: this repository runs with
 * `core.autocrlf=true` and no `.gitattributes`, so archive export rewrites line
 * endings and the copied file no longer hashes to the accepted artifact. The
 * entry gate has already proved that no tracked file differs from HEAD outside
 * this integration directory, so copying the tracked paths preserves the exact
 * bytes that produced the accepted evidence. The integration directory itself
 * is excluded: the isolated copy must be the application revision only.
 */
function copyTrackedTree(repo, destination, excludePrefixes = []) {
  const list = git(["ls-files", "-z"], repo);
  const files = list.split("\u0000").filter(Boolean);
  let copied = 0;
  for (const relative of files) {
    const normalised = relative.replace(/\\/g, "/");
    if (excludePrefixes.some((prefix) => normalised.startsWith(prefix))) continue;
    const source = path.join(repo, relative);
    if (!fs.existsSync(source)) continue;
    const target = path.join(destination, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    copied += 1;
  }
  return copied;
}

/* ------------------------------------------------------------------ */
/* Entry gate                                                          */
/* ------------------------------------------------------------------ */

function preflight() {
  const results = [];
  const guard = (name, fn) => {
    try {
      const detail = fn();
      results.push({ name, ok: true, detail });
      log(`PASS  ${name}${detail ? ` :: ${detail}` : ""}`);
    } catch (error) {
      const detail = error && error.message ? error.message : String(error);
      results.push({ name, ok: false, detail });
      log(`FAIL  ${name} :: ${detail}`);
    }
  };

  guard("canonical frontend repository and branch", () => {
    const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], FRONTEND_ROOT);
    if (branch !== EXPECTED.frontendBranch) throw new Error(branch);
    const ancestor = spawnSync(
      "git",
      ["merge-base", "--is-ancestor", EXPECTED.frontendAncestor, "HEAD"],
      { cwd: FRONTEND_ROOT, windowsHide: true }
    );
    if (ancestor.status !== 0) throw new Error("HEAD does not contain 189ae2e");
    return `${branch} @ ${git(["rev-parse", "--short", "HEAD"], FRONTEND_ROOT)}`;
  });

  guard("accepted protected application artifacts are preserved", () => {
    const pairs = [
      ["next.config.js", EXPECTED.nextConfigSha],
      ["tests/p2-image-host-policy.test.mjs", EXPECTED.imageSuiteSha],
      ["src/lib/config.ts", EXPECTED.configTsSha],
      ["tests/p2-api-origin-validation.test.mjs", EXPECTED.originSuiteSha],
      ["package.json", EXPECTED.frontendPackageSha],
      ["package-lock.json", EXPECTED.frontendLockSha],
      ["src/app/(withDashboard)/dashboard/trf/page.tsx", EXPECTED.trfPageSha],
      ["tests/phase03a-pdf-stack.test.mjs", EXPECTED.trfTestSuiteSha],
    ];
    for (const [file, expected] of pairs) {
      const actual = sha256File(path.join(FRONTEND_ROOT, file));
      if (actual !== expected) throw new Error(`${file} ${actual}`);
    }
    return `${pairs.length} artifacts match`;
  });

  guard("application surface unchanged", () => {
    const pages = git(["ls-files", "src/app"], FRONTEND_ROOT)
      .split("\n")
      .filter((file) => file.endsWith("page.tsx"));
    if (pages.length !== 48) throw new Error(`page.tsx ${pages.length}`);
    const suites = git(["ls-files", "tests"], FRONTEND_ROOT)
      .split("\n")
      .filter((file) => /^tests\/[^/]+\.test\.mjs$/.test(file));
    if (suites.length !== 17) throw new Error(`permanent suites ${suites.length}`);
    const support = git(["ls-files", "tests/support"], FRONTEND_ROOT).split("\n").filter(Boolean);
    if (support.length !== 3) throw new Error(`support modules ${support.length}`);
    return "48 pages, 17 suites, 3 support modules";
  });

  guard("no unexpected frontend worktree changes", () => {
    const status = gitRaw(["status", "--porcelain", "--untracked-files=all"], FRONTEND_ROOT)
      .split("\n")
      .filter(Boolean);
    const allowedPrefixes = ["tests/integration/p1-admin-browser/", "tests/integration/p2-h/"];
    // P2-H-TRF-C1: only the exact approved LUM-I92 corrective application file
    // and its focused regression test file are allowed outside integration dirs.
    const allowedExact = new Set([
      "src/app/(withDashboard)/dashboard/trf/page.tsx",
      "tests/phase03a-pdf-stack.test.mjs",
    ]);
    const offending = status.filter((line) => {
      let file = line.slice(3);
      const arrow = file.indexOf(" -> ");
      if (arrow >= 0) file = file.slice(arrow + 4);
      return !allowedExact.has(file) && !allowedPrefixes.some((prefix) => file.startsWith(prefix));
    });
    if (offending.length) throw new Error(offending.join(" | "));
    return status.length === 0 ? "clean" : `${status.length} approved corrective path(s) only`;
  });

  guard("exactly the five authorised integration paths are present", () => {
    const present = fs.readdirSync(HERE).sort();
    const unexpected = present.filter((name) => !DELIVERY_FILES.includes(name));
    if (unexpected.length) throw new Error(`unexpected: ${unexpected.join(",")}`);
    const missing = DELIVERY_FILES.filter((name) => !fs.existsSync(path.join(HERE, name)));
    if (missing.length) throw new Error(`missing: ${missing.join(",")}`);
    return present.join(", ");
  });

  guard("preserved harness bytes match the historical script", () => {
    const repoHarness = sha256File(HARNESS);
    if (repoHarness !== EXPECTED.harnessSha) throw new Error(`harness ${repoHarness}`);
    const external = path.join(WORKSPACE_ROOT, "scripts", "verify-p1g-browser.js");
    if (fs.existsSync(external)) {
      const externalSha = sha256File(external);
      if (externalSha !== repoHarness) throw new Error(`external copy differs: ${externalSha}`);
      return "byte-identical to scripts/verify-p1g-browser.js";
    }
    return "repository copy matches the recorded hash (external script absent)";
  });

  guard("backend release candidate is present and clean", () => {
    const head = git(["rev-parse", "HEAD"], BACKEND_DIR);
    const clean = git(["status", "--porcelain", "--untracked-files=all"], BACKEND_DIR) === "";
    const packageSha = sha256File(path.join(BACKEND_DIR, "package.json"));
    const lockSha = sha256File(path.join(BACKEND_DIR, "package-lock.json"));
    const verdict = evaluateBackendIdentity({ head, clean, packageSha, lockSha });
    if (!verdict.ok) throw new Error(verdict.detail);
    return verdict.detail;
  });

  guard("frozen reference frontend is present and clean", () => {
    const head = git(["rev-parse", "HEAD"], REFERENCE_DIR);
    if (head !== EXPECTED.referenceHead) throw new Error(head);
    if (git(["status", "--porcelain", "--untracked-files=all"], REFERENCE_DIR)) {
      throw new Error("reference worktree is not clean");
    }
    return head.slice(0, 7);
  });

  guard("local toolchain", () => {
    const mongod = resolveMongoExecutable();
    if (!fs.existsSync(EDGE)) throw new Error(`Edge missing at ${EDGE}`);
    if (!fs.existsSync(NPM_CLI)) throw new Error(`npm CLI missing at ${NPM_CLI}`);
    const major = Number(process.versions.node.split(".")[0]);
    if (major !== 22) throw new Error(`Node ${process.version}; expected 22.x`);
    return `Node ${process.versions.node}, MongoDB ${mongod.version}, npm and Edge present`;
  });

  const failed = results.filter((entry) => !entry.ok);
  if (failed.length) {
    throw new Error(
      `entry gate failed: ${failed.map((entry) => `${entry.name} (${entry.detail})`).join("; ")}`
    );
  }
  return results;
}

/* ------------------------------------------------------------------ */
/* Fixture, services and evidence                                      */
/* ------------------------------------------------------------------ */

function scenarioNames(harnessSource) {
  const names = [...harnessSource.matchAll(/await check\("([^"]+)"/g)].map((match) => match[1]);
  return [...new Set(names)];
}

async function startMongo({ root, runKey, port }) {
  const runtime = resolveMongoExecutable();
  const dbpath = path.join(root, `mongodb-${runKey}`);
  assertIsolatedMongoConfig({ root, dbpath, port });
  if (await canConnect(port, 300)) {
    throw new Error(`refusing to reuse existing service on port ${port}; a disposable loopback port is required`);
  }
  fs.mkdirSync(dbpath, { recursive: true });
  const logPath = path.join(root, `mongod-${runKey}.log`);
  const child = startProcess(
    runtime.executable,
    [
      ...buildMongoArgs({ dbpath, port, replSet: "p2hfix" }),
      "--logpath",
      logPath,
      "--logappend",
    ],
    { cwd: root, env: baseEnv(), logPath: path.join(root, `mongod-${runKey}.stdio.log`) }
  );

  await waitForPort(port, 30000, "mongod");

  const backendRequire = createRequire(path.join(BACKEND_DIR, "package.json"));
  const { MongoClient } = backendRequire("mongodb");
  const admin = new MongoClient(`mongodb://127.0.0.1:${port}`, {
    directConnection: true,
    serverSelectionTimeoutMS: 5000,
  });
  await admin.connect();
  try {
    const hello = await admin.db("admin").command({ hello: 1 });
    if (!hello.setName) {
      await admin.db("admin").command({
        replSetInitiate: { _id: "p2hfix", members: [{ _id: 0, host: `127.0.0.1:${port}` }] },
      });
    }
    const deadline = Date.now() + 30000;
    let primary = false;
    while (Date.now() < deadline) {
      const state = await admin.db("admin").command({ hello: 1 });
      if (state.isWritablePrimary === true) {
        primary = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (!primary) throw new Error("replica set did not elect a writable primary");
  } finally {
    await admin.close();
  }

  return { child, dbpath, uri: `mongodb://127.0.0.1:${port}`, version: runtime.version };
}

async function generateFixture({ root, runKey, backendCopy, uri }) {
  const dbName = `${FIXTURE_DB_PREFIX}p1g_${runKey.toLowerCase()}_${Date.now()}_${crypto
    .randomBytes(3)
    .toString("hex")}`;
  const out = path.join(root, `fixture-${runKey}.json`);
  const result = await runCommand(
    process.execPath,
    [FIXTURE, "--backend", backendCopy, "--db", dbName, "--out", out],
    {
      cwd: root,
      env: {
        ...baseEnv(),
        HOTFIX_TEST_MONGODB_URI: uri,
        NODE_OPTIONS: `--require ${GUARD}`,
        P2H_GUARD_LOG: path.join(root, `guard-fixture-${runKey}.log`),
        P2H_GUARD_LABEL: `fixture-${runKey}`,
      },
      logPath: path.join(root, `fixture-${runKey}.log`),
    }
  );
  if (result.code !== 0 || !fs.existsSync(out)) {
    throw new Error(`fixture generation failed (exit ${result.code}); see fixture-${runKey}.log`);
  }
  const summary = JSON.parse(fs.readFileSync(out, "utf8"));
  const failed = summary.checks.filter((entry) => !entry.ok);
  if (failed.length) throw new Error(`fixture preconditions failed: ${failed.length}`);
  return { ...summary, dbName };
}

function writeBackendBootstrap(root) {
  const file = path.join(root, "backend-boot.cjs");
  fs.writeFileSync(
    file,
    `"use strict";
const path = require("node:path");
const backendDir = process.env.P2H_BACKEND_DIR;
const { connectDB, getCollections, client } = require(path.join(backendDir, "config", "db"));
const createApp = require(path.join(backendDir, "app"));
const port = Number(process.env.PORT);

(async () => {
  await connectDB();
  const collections = { ...getCollections(), client };
  const app = createApp(collections);
  const server = app.listen(port, "127.0.0.1", () => {
    console.log("P2H_BACKEND_READY " + port);
  });
  const shutdown = async () => {
    server.close();
    try { await client.close(); } catch {}
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
})().catch((error) => {
  console.error("P2H_BACKEND_FAILED", error);
  process.exit(1);
});
`
  );
  return file;
}

function mintToken(requireFromBackend, { userId, role, email, secret }) {
  const jwt = requireFromBackend("jsonwebtoken");
  return jwt.sign({ userId, role, email }, secret, { expiresIn: 3600 });
}

async function verifyHttpPreconditions({ apiOrigin, adminToken }) {
  const headers = { Authorization: `Bearer ${adminToken}` };
  const checks = [];
  const check = async (name, fn) => {
    try {
      checks.push({ name, ok: true, detail: await fn() });
    } catch (error) {
      checks.push({ name, ok: false, detail: error && error.message ? error.message : String(error) });
    }
  };

  await check("list page 1 reports 29 students and 3 pages", async () => {
    const { status, body } = await httpJson(`${apiOrigin}/api/v1/admin/students?page=1&pageSize=10`, { headers });
    if (status !== 200) throw new Error(`HTTP ${status}`);
    if (body.total !== 29 || body.totalPopulation !== 29 || body.totalPages !== 3) {
      throw new Error(JSON.stringify({ total: body.total, population: body.totalPopulation, pages: body.totalPages }));
    }
    if (body.users.length !== 10) throw new Error(`rows ${body.users.length}`);
    return "total=29, pages=3, rows=10";
  });
  await check("list page 3 reports the last 9 students", async () => {
    const { status, body } = await httpJson(`${apiOrigin}/api/v1/admin/students?page=3&pageSize=10`, { headers });
    if (status !== 200) throw new Error(`HTTP ${status}`);
    if (body.users.length !== 9 || body.hasMore !== false) {
      throw new Error(`rows ${body.users.length}, hasMore ${body.hasMore}`);
    }
    return "rows=9, hasMore=false";
  });
  await check('search "ayesha" returns 2 and "bilal" returns 1', async () => {
    const ayesha = await httpJson(`${apiOrigin}/api/v1/admin/students?search=ayesha&pageSize=10`, { headers });
    const bilal = await httpJson(`${apiOrigin}/api/v1/admin/students?search=bilal&pageSize=10`, { headers });
    if (ayesha.body.total !== 2) throw new Error(`ayesha ${ayesha.body.total}`);
    if (bilal.body.total !== 1) throw new Error(`bilal ${bilal.body.total}`);
    return "ayesha=2, bilal=1";
  });
  await check("status and account-state filters span the population", async () => {
    const active = await httpJson(`${apiOrigin}/api/v1/admin/students?status=active&pageSize=10`, { headers });
    const unblocked = await httpJson(`${apiOrigin}/api/v1/admin/students?accountState=unblocked&pageSize=10`, { headers });
    if (active.body.total !== 29) throw new Error(`active ${active.body.total}`);
    if (unblocked.body.total !== 29) throw new Error(`unblocked ${unblocked.body.total}`);
    return "active=29, unblocked=29";
  });
  await check("statistics report 29 registered students", async () => {
    const { status, body } = await httpJson(`${apiOrigin}/api/v1/admin/students/stats`, { headers });
    if (status !== 200) throw new Error(`HTTP ${status}`);
    if (body.totalStudents !== 29) throw new Error(`totalStudents ${body.totalStudents}`);
    return `totalStudents=${body.totalStudents}`;
  });

  const failed = checks.filter((entry) => !entry.ok);
  if (failed.length) {
    throw new Error(
      `HTTP preconditions failed: ${failed.map((entry) => `${entry.name} (${entry.detail})`).join("; ")}`
    );
  }
  return checks;
}

function readGuardLog(file) {
  if (!fs.existsSync(file)) return { allows: 0, installed: 0, blocks: [] };
  const entries = fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  return {
    allows: entries.filter((entry) => entry.action === "allow").length,
    installed: entries.filter((entry) => entry.action === "installed").length,
    blocks: entries.filter((entry) => entry.action === "block").map((entry) => `${entry.kind} ${entry.host}`),
  };
}

function guardSelfTest(root, label) {
  const guardLog = path.join(root, `guard-selftest-${label}.log`);
  const script = `
const dns = require("node:dns");
dns.lookup("example.test", (error) => {
  const dnsBlocked = !!error && error.code === "EP2HGUARD";
  fetch("http://example.test/").then(
    () => finish(false, dnsBlocked),
    (fetchError) => finish(fetchError && fetchError.code === "EP2HGUARD", dnsBlocked)
  );
  function finish(fetchBlocked, dnsOk) {
    console.log(JSON.stringify({ dnsBlocked: dnsOk, fetchBlocked }));
    process.exit(dnsOk && fetchBlocked ? 0 : 3);
  }
});
`;
  const result = spawnSync(process.execPath, ["-e", script], {
    cwd: root,
    env: {
      ...baseEnv(),
      NODE_OPTIONS: `--require ${GUARD}`,
      P2H_GUARD_LOG: guardLog,
      P2H_GUARD_LABEL: `selftest-${label}`,
    },
    encoding: "utf8",
    windowsHide: true,
    timeout: 30000,
  });
  const evidence = readGuardLog(guardLog);
  return { ok: result.status === 0, stdout: (result.stdout || "").trim(), blocks: evidence.blocks };
}

/* ------------------------------------------------------------------ */
/* One run                                                             */
/* ------------------------------------------------------------------ */

async function executeRun({
  runKey,
  root,
  backendCopy,
  frontendCopy,
  apiPort,
  frontPort,
  cdpPort,
  jwtSecret,
  scenarioList,
  referenceFingerprint,
}) {
  const summary = { run: runKey, stages: {}, ok: false };
  const mongoPort = await freePort();
  summary.stages.mongoPort = mongoPort;

  const mongo = await startMongo({ root, runKey, port: mongoPort });
  summary.mongod = { version: mongo.version };
  log(`mongod ${runKey}: MongoDB ${mongo.version} on 127.0.0.1:${mongoPort} (disposable replica set)`);
  let backend = null;
  let frontend = null;
  let profilesBefore = null;

  try {
    const fixture = await generateFixture({ root, runKey, backendCopy, uri: mongo.uri });
    summary.fixture = {
      fingerprint: fixture.fingerprint,
      version: fixture.fixtureVersion,
      referenceDate: fixture.referenceDate,
      counts: fixture.counts,
      checks: fixture.checks.length,
      placement: fixture.placement,
      dbName: fixture.dbName,
    };
    if (referenceFingerprint && fixture.fingerprint !== referenceFingerprint) {
      throw new Error(
        `fixture fingerprint changed between runs: ${referenceFingerprint} -> ${fixture.fingerprint}`
      );
    }
    log(`fixture ${runKey}: ${fixture.fingerprint} (${fixture.counts.students} students, ${fixture.counts.mocks} mocks)`);

    const backendRequire = createRequire(path.join(backendCopy, "package.json"));
    const adminToken = mintToken(backendRequire, {
      userId: fixture.staffIds.admin,
      role: "admin",
      email: "admin.p2h@example.test",
      secret: jwtSecret,
    });
    const bdmToken = mintToken(backendRequire, {
      userId: fixture.staffIds.bdm,
      role: "bdm",
      email: "bdm.p2h@example.test",
      secret: jwtSecret,
    });

    const bootFile = writeBackendBootstrap(root);
    backend = startProcess(process.execPath, [bootFile], {
      cwd: backendCopy,
      env: {
        ...baseEnv(),
        NODE_ENV: "test",
        PORT: String(apiPort),
        MONGODB_URI: mongo.uri,
        MONGODB_DB_NAME: fixture.dbName,
        JWT_SECRET: jwtSecret,
        JWT_RESET_PASS_SECRET: crypto.randomBytes(32).toString("hex"),
        CORS_ORIGINS: `http://localhost:${frontPort}`,
        FRONTEND_URL: `http://localhost:${frontPort}`,
        P2H_BACKEND_DIR: backendCopy,
        NODE_OPTIONS: `--require ${GUARD}`,
        P2H_GUARD_LOG: path.join(root, `guard-backend-${runKey}.log`),
        P2H_GUARD_LABEL: `backend-${runKey}`,
      },
      logPath: path.join(root, `backend-${runKey}.log`),
    });
    await waitForPort(apiPort, 45000, "backend");
    await waitForHttp(`http://127.0.0.1:${apiPort}/`, 30000, "backend HTTP");
    log(`backend ${runKey}: ready on 127.0.0.1:${apiPort}`);

    const nextBin = path.join(frontendCopy, "node_modules", "next", "dist", "bin", "next");
    frontend = startProcess(process.execPath, [nextBin, "start", "-p", String(frontPort), "-H", "127.0.0.1"], {
      cwd: frontendCopy,
      env: {
        ...baseEnv(),
        NODE_ENV: "production",
        NEXT_PUBLIC_API_BASE_URL: `http://127.0.0.1:${apiPort}`,
        NODE_OPTIONS: `--require ${GUARD}`,
        P2H_GUARD_LOG: path.join(root, `guard-frontend-${runKey}.log`),
        P2H_GUARD_LABEL: `frontend-${runKey}`,
      },
      logPath: path.join(root, `frontend-${runKey}.log`),
    });
    await waitForPort(frontPort, 90000, "frontend");
    await waitForHttp(`http://127.0.0.1:${frontPort}/login`, 90000, "frontend HTTP", (result) => result.status === 200);
    log(`frontend ${runKey}: ready on 127.0.0.1:${frontPort}`);

    const httpChecks = await verifyHttpPreconditions({
      apiOrigin: `http://127.0.0.1:${apiPort}`,
      adminToken,
    });
    summary.stages.httpChecks = httpChecks;
    log(`preconditions ${runKey}: ${httpChecks.length}/${httpChecks.length} through the HTTP contract`);

    const outFile = path.join(root, `p1g-results-${runKey}.json`);
    const guardLog = path.join(root, `guard-harness-${runKey}.log`);
    profilesBefore = new Set(
      fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("p1g-edge-"))
    );
    log(`browser ${runKey}: running the retained ${scenarioList.length}-scenario harness ...`);
    const harnessRun = await runCommand(process.execPath, [HARNESS], {
      cwd: root,
      env: {
        ...baseEnv(),
        P1G_FRONTEND_ORIGIN: `http://localhost:${frontPort}`,
        P1G_API_ORIGIN: `http://127.0.0.1:${apiPort}`,
        P1G_ADMIN_TOKEN: adminToken,
        P1G_BDM_TOKEN: bdmToken,
        P1G_MONGODB_URI: mongo.uri,
        P1G_DB_NAME: fixture.dbName,
        P1G_BACKEND_DIR: backendCopy,
        P1G_CDP_PORT: String(cdpPort),
        P1G_EDGE: EDGE,
        P1G_OUT: outFile,
        P1G_PHASE: `p2h-fixture-${runKey}`,
        NODE_OPTIONS: `--require ${GUARD}`,
        P2H_GUARD_LOG: guardLog,
        P2H_GUARD_LABEL: `harness-${runKey}`,
      },
      timeoutMs: 20 * 60 * 1000,
      logPath: path.join(root, `harness-${runKey}.log`),
    });

    if (!fs.existsSync(outFile)) throw new Error(`harness produced no result file (exit ${harnessRun.code})`);
    const browserResult = JSON.parse(fs.readFileSync(outFile, "utf8"));
    summary.stages.harnessExit = harnessRun.code;
    summary.stages.harnessDurationMs = harnessRun.durationMs;
    summary.browser = {
      total: browserResult.summary.total,
      passed: browserResult.summary.passed,
      failed: browserResult.summary.failed,
      notRun: browserResult.summary.notRun,
      scenarios: browserResult.results.map((entry) => ({
        checkpoint: entry.check,
        name: entry.name,
        ok: entry.ok,
        detail: entry.detail,
      })),
    };

    const names = summary.browser.scenarios.map((entry) => entry.name);
    const unknown = names.filter((name) => !scenarioList.includes(name));
    const missing = scenarioList.filter((name) => !names.includes(name));
    if (unknown.length || missing.length) {
      throw new Error(`scenario inventory drift; unknown=${unknown.join(",")} missing=${missing.join(",")}`);
    }
    if (summary.browser.total !== scenarioList.length) {
      throw new Error(`reported ${summary.browser.total} scenarios, harness declares ${scenarioList.length}`);
    }
    if (
      summary.browser.passed !== scenarioList.length ||
      summary.browser.failed !== 0 ||
      summary.browser.notRun !== 0
    ) {
      const failures = summary.browser.scenarios
        .filter((entry) => entry.ok !== true)
        .map((entry) => `${entry.name} :: ${entry.detail}`);
      throw new Error(
        `browser scenarios ${summary.browser.passed}/${summary.browser.total}; failures: ${failures.join(" | ")}`
      );
    }

    summary.guard = {
      harness: readGuardLog(guardLog),
      backend: readGuardLog(path.join(root, `guard-backend-${runKey}.log`)),
      frontend: readGuardLog(path.join(root, `guard-frontend-${runKey}.log`)),
      fixture: readGuardLog(path.join(root, `guard-fixture-${runKey}.log`)),
    };
    summary.ok = true;
    log(`browser ${runKey}: ${summary.browser.passed}/${summary.browser.total} passed`);
  } catch (error) {
    summary.error = error && error.message ? error.message : String(error);
    logError(`run ${runKey} failed: ${summary.error}`);
  } finally {
    /* Drop the disposable database, then stop everything this run owns. */
    try {
      if (!mongo.child.__exited) {
        const backendRequire = createRequire(path.join(BACKEND_DIR, "package.json"));
        const { MongoClient } = backendRequire("mongodb");
        const client = new MongoClient(mongo.uri, { directConnection: true, serverSelectionTimeoutMS: 3000 });
        await client.connect();
        await client.db(summary.fixture ? summary.fixture.dbName : "unused").dropDatabase();
        await client.close();
      }
    } catch {
      /* best effort; the dbpath is removed below */
    }

    await stopProcess(frontend);
    await stopProcess(backend);
    await stopProcess(mongo.child);
    if (profilesBefore) {
      const swept = sweepHarnessProfiles(profilesBefore);
      summary.stages.browserProfilesRemoved = swept.removed.length;
      summary.stages.browserProfilesRemaining = swept.remaining.length;
    }
    try {
      if (fs.existsSync(mongo.dbpath)) fs.rmSync(mongo.dbpath, { recursive: true, force: true });
    } catch {
      /* ignored */
    }
    summary.stages.stopped = true;
  }

  return summary;
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

function runGateSelfTest() {
  const okHashes = {
    packageSha: EXPECTED.backendPackageSha,
    lockSha: EXPECTED.backendLockSha,
  };
  const tempFile = path.join(os.tmpdir(), `p1-mongo-gate-selftest-${process.pid}.tmp`);
  fs.writeFileSync(tempFile, "not a mongodb binary\n");
  const mongoCases = [
    {
      name: "configured MongoDB executable accepted",
      fn: () => resolveMongoExecutable(),
      ok: true,
    },
    {
      name: "missing MONGOD_BIN rejected",
      fn: () => resolveMongoExecutable({ env: {} }),
      ok: false,
    },
    {
      name: "empty MONGOD_BIN rejected",
      fn: () => resolveMongoExecutable({ env: { MONGOD_BIN: "   " } }),
      ok: false,
    },
    {
      name: "relative MONGOD_BIN rejected",
      fn: () => resolveMongoExecutable({ env: { MONGOD_BIN: "mongod.exe" } }),
      ok: false,
    },
    {
      name: "nonexistent MongoDB executable rejected",
      fn: () => resolveMongoExecutable({ env: { MONGOD_BIN: path.join(os.tmpdir(), "missing-mongod.exe") } }),
      ok: false,
    },
    {
      name: "directory as MONGOD_BIN rejected",
      fn: () => resolveMongoExecutable({ env: { MONGOD_BIN: os.tmpdir() } }),
      ok: false,
    },
    {
      name: "non-MongoDB executable rejected",
      fn: () => resolveMongoExecutable({ env: { MONGOD_BIN: process.execPath } }),
      ok: false,
    },
    {
      name: "non-executable file as MONGOD_BIN rejected",
      fn: () => resolveMongoExecutable({ env: { MONGOD_BIN: tempFile } }),
      ok: false,
    },
  ];
  const isolationRoot = path.join(os.tmpdir(), `p1-mongo-isolation-${process.pid}`);
  const cases = [
    {
      name: "verified backend 5f5bfbb accepted",
      ok: true,
      run: () => evaluateBackendIdentity({ head: EXPECTED.backendHead, clean: true, ...okHashes }),
    },
    {
      name: "previous backend d86f5b9 rejected",
      ok: false,
      run: () =>
        evaluateBackendIdentity({
          head: "d86f5b9a56297ac64d154ca4755d8a64df5318bc",
          clean: true,
          ...okHashes,
        }),
    },
    {
      name: "unknown backend revision rejected",
      ok: false,
      run: () => evaluateBackendIdentity({ head: "c".repeat(40), clean: true, ...okHashes }),
    },
    {
      name: "dirty backend worktree rejected",
      ok: false,
      run: () => evaluateBackendIdentity({ head: EXPECTED.backendHead, clean: false, ...okHashes }),
    },
    {
      name: "backend package manifest drift rejected",
      ok: false,
      run: () =>
        evaluateBackendIdentity({
          head: EXPECTED.backendHead,
          clean: true,
          packageSha: "0".repeat(64),
          lockSha: EXPECTED.backendLockSha,
        }),
    },
    {
      name: "backend lockfile drift rejected",
      ok: false,
      run: () =>
        evaluateBackendIdentity({
          head: EXPECTED.backendHead,
          clean: true,
          packageSha: EXPECTED.backendPackageSha,
          lockSha: "0".repeat(64),
        }),
    },
    ...mongoCases.map((entry) => ({
      name: entry.name,
      ok: entry.ok,
      run: () => {
        const result = entry.fn();
        return {
          ok: true,
          detail: result && result.version ? `MongoDB ${result.version}` : "rejected",
        };
      },
    })),
    {
      name: "isolated loopback Mongo config accepted",
      ok: true,
      run: () => ({
        ok: assertIsolatedMongoConfig({
          root: isolationRoot,
          dbpath: path.join(isolationRoot, "db"),
          port: 27018,
        }),
        detail: "loopback 127.0.0.1 non-27017 inside task root",
      }),
    },
    {
      name: "MongoDB port 27017 rejected",
      ok: false,
      run: () =>
        assertIsolatedMongoConfig({
          root: isolationRoot,
          dbpath: path.join(isolationRoot, "db"),
          port: 27017,
        }),
    },
    {
      name: "non-loopback bind rejected",
      ok: false,
      run: () =>
        assertIsolatedMongoConfig({
          root: isolationRoot,
          dbpath: path.join(isolationRoot, "db"),
          port: 27018,
          bindIp: "0.0.0.0",
        }),
    },
    {
      name: "dbpath outside task root rejected",
      ok: false,
      run: () =>
        assertIsolatedMongoConfig({
          root: isolationRoot,
          dbpath: path.join(os.tmpdir(), "outside-task-root-db"),
          port: 27018,
        }),
    },
    {
      name: "MongoDB args pin loopback, replica set, port and dbpath",
      ok: true,
      run: () => {
        const args = buildMongoArgs({
          dbpath: path.join(isolationRoot, "db"),
          port: 27018,
          replSet: "p2hfix",
        });
        const ok =
          args.includes("--bind_ip") &&
          args[args.indexOf("--bind_ip") + 1] === "127.0.0.1" &&
          args.includes("--replSet") &&
          args[args.indexOf("--replSet") + 1] === "p2hfix" &&
          args.includes("--port") &&
          args[args.indexOf("--port") + 1] === "27018" &&
          args.includes("--dbpath");
        return { ok, detail: args.join(" ") };
      },
    },
  ];

  let failed = 0;
  try {
    for (const testCase of cases) {
      let pass = false;
      let detail = "";
      try {
        const result = testCase.run();
        const ok = result && typeof result === "object" ? result.ok : Boolean(result);
        pass = ok === testCase.ok;
        detail = result && typeof result === "object" ? result.detail || "" : "";
      } catch (error) {
        const expectedFailure = testCase.ok === false;
        pass = expectedFailure;
        detail = error && error.message ? error.message : String(error);
      }
      if (!pass) {
        failed += 1;
        log(`FAIL ${testCase.name}${detail ? ` :: ${detail}` : ""}`);
      } else {
        log(`PASS ${testCase.name}${detail ? ` :: ${detail}` : ""}`);
      }
    }
  } finally {
    try {
      fs.rmSync(tempFile, { force: true });
    } catch {
      /* ignore */
    }
  }
  log(`gate self-test: ${cases.length - failed}/${cases.length}`);
  return failed ? 1 : 0;
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

async function main() {
  const args = process.argv.slice(2);
  const modeIndex = args.indexOf("--mode");
  const mode = modeIndex >= 0 ? String(args[modeIndex + 1] || "") : "run";
  if (mode === "gate-self-test") return runGateSelfTest();
  if (mode !== "run" && mode !== "preflight") {
    logError(`unknown --mode ${mode || "(missing)"}; expected run, preflight or gate-self-test`);
    return 10;
  }
  const keep = args.includes("--keep");
  const onlyIndex = args.indexOf("--run");
  const only = onlyIndex >= 0 ? String(args[onlyIndex + 1] || "").toUpperCase() : "";
  const invocationProfiles = new Set(
    fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("p1g-edge-"))
  );

  log("P2-H-FIXTURE - retained P1-G browser regression");
  log(`workspace: ${WORKSPACE_ROOT}`);

  let gate;
  try {
    gate = preflight();
  } catch (error) {
    logError(`\nPREFLIGHT FAILED: ${error.message}`);
    return 10;
  }

  if (mode === "preflight") return 0;

  const scenarioList = scenarioNames(fs.readFileSync(HARNESS, "utf8"));
  if (scenarioList.length !== 36) {
    logError(`\nPREFLIGHT FAILED: harness declares ${scenarioList.length} scenarios, expected 36`);
    return 10;
  }
  log(`harness scenarios: ${scenarioList.length}`);
  const mongod = resolveMongoExecutable();
  log(`mongod: MongoDB ${mongod.version} configured via ${MONGOD_BIN_ENV}`);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const root = path.join(TEMP_BASE, `p2h-fixture-${stamp}-${crypto.randomBytes(3).toString("hex")}`);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(
    path.join(root, "OWNERSHIP.json"),
    JSON.stringify({ marker: MARKER, createdBy: "P2-H-FIXTURE", createdAt: new Date().toISOString() }, null, 2)
  );

  const report = {
    startedAt: new Date().toISOString(),
    preflightChecks: gate.length,
    mongod: { version: mongod.version },
    runs: [],
    fingerprint: null,
    ok: false,
    cleaned: false,
  };

  let exitCode = 0;
  let ports = {};

  try {
    log("\npreparing isolated copies from committed revisions ...");
    const copies = path.join(root, "copies");
    fs.mkdirSync(copies, { recursive: true });
    const backendCopy = path.join(copies, "backend");
    const frontendCopy = path.join(copies, "frontend");
    fs.mkdirSync(backendCopy, { recursive: true });
    fs.mkdirSync(frontendCopy, { recursive: true });

    for (const [repo, dest, label] of [
      [BACKEND_DIR, backendCopy, "backend"],
      [FRONTEND_ROOT, frontendCopy, "frontend"],
    ]) {
      const copied = copyTrackedTree(repo, dest, ["tests/integration/"]);
      log(`tracked files copied (${label}): ${copied}`);
    }

    for (const [file, expected, label] of [
      [path.join(frontendCopy, "next.config.js"), EXPECTED.nextConfigSha, "frontend next.config.js"],
      [path.join(frontendCopy, "src/lib/config.ts"), EXPECTED.configTsSha, "frontend config.ts"],
      [path.join(frontendCopy, "package.json"), EXPECTED.frontendPackageSha, "frontend package.json"],
      [path.join(frontendCopy, "package-lock.json"), EXPECTED.frontendLockSha, "frontend package-lock.json"],
      [path.join(backendCopy, "package.json"), EXPECTED.backendPackageSha, "backend package.json"],
      [path.join(backendCopy, "package-lock.json"), EXPECTED.backendLockSha, "backend package-lock.json"],
    ]) {
      if (!fs.existsSync(file)) throw new Error(`isolated copy missing ${label}`);
      const actual = sha256File(file);
      if (actual !== expected) throw new Error(`isolated copy ${label} hash ${actual}`);
    }
    log("isolated copies match the committed artifacts");

    log("\ninstalling the committed dependency graphs (npm ci) ...");
    for (const [dir, label] of [
      [backendCopy, "backend"],
      [frontendCopy, "frontend"],
    ]) {
      const [command, commandArgs] = npm(["ci", "--no-audit", "--no-fund"]);
      const installed = await runCommand(command, commandArgs, {
        cwd: dir,
        env: baseEnv(),
        timeoutMs: 15 * 60 * 1000,
        logPath: path.join(root, `npm-ci-${label}.log`),
      });
      if (installed.code !== 0) throw new Error(`npm ci failed for ${label} (exit ${installed.code})`);
      log(`npm ci ${label}: ${Math.round(installed.durationMs / 1000)}s`);
    }

    ports = { api: await freePort(), frontend: await freePort() };
    log(`allocated ports: api=${ports.api}, frontend=${ports.frontend}`);

    log("\nbuilding the canonical frontend (local production build, loopback API origin) ...");
    const [buildCommand, buildArgs] = npm(["run", "build"]);
    const built = await runCommand(buildCommand, buildArgs, {
      cwd: frontendCopy,
      env: {
        ...baseEnv(),
        NODE_ENV: "production",
        NEXT_PUBLIC_API_BASE_URL: `http://127.0.0.1:${ports.api}`,
      },
      timeoutMs: 20 * 60 * 1000,
      logPath: path.join(root, "next-build.log"),
    });
    if (built.code !== 0) throw new Error(`frontend build failed (exit ${built.code})`);
    log(`frontend build: ${Math.round(built.durationMs / 1000)}s`);

    const selftest = guardSelfTest(root, "preflight");
    report.guardSelfTest = selftest;
    if (!selftest.ok) throw new Error(`outbound guard self-test failed: ${JSON.stringify(selftest)}`);
    log(`outbound guard self-test: blocked ${selftest.blocks.join(", ")}`);

    const jwtSecret = crypto.randomBytes(32).toString("hex");
    const runsToExecute = only ? [only] : ["A", "B"];
    let referenceFingerprint = null;

    for (const runKey of runsToExecute) {
      const cdpPort = await freePort();
      const runReport = await executeRun({
        runKey,
        root,
        backendCopy,
        frontendCopy,
        apiPort: ports.api,
        frontPort: ports.frontend,
        cdpPort,
        jwtSecret,
        scenarioList,
        referenceFingerprint,
      });
      report.runs.push(runReport);
      if (!referenceFingerprint && runReport.fixture) referenceFingerprint = runReport.fixture.fingerprint;
      if (!runReport.ok) {
        exitCode = runKey === "A" ? 12 : 13;
        break;
      }
    }

    report.fingerprint = referenceFingerprint;
    report.ok = report.runs.length === runsToExecute.length && report.runs.every((run) => run.ok);
  } catch (error) {
    logError(`\nSETUP/RUN FAILED: ${error && error.stack ? error.stack : error}`);
    if (exitCode === 0) exitCode = 11;
  } finally {
    log("\ncleanup ...");
    try {
      const reportPorts = {};
      for (const [name, port] of Object.entries(ports)) {
        reportPorts[name] = !(await canConnect(port, 300));
      }
      report.portsReleased = reportPorts;
    } catch {
      report.portsReleased = null;
    }

    /* A profile can outlive its run when Edge is still closing; sweep
     * everything this invocation created, not just the current run. */
    const profileSweep = sweepHarnessProfiles(invocationProfiles);
    report.browserProfiles = {
      removed: profileSweep.removed.length,
      remaining: profileSweep.remaining.length,
    };
    if (profileSweep.remaining.length > 0 && exitCode === 0) exitCode = 20;

    if (!keep) {
      try {
        const ownership = path.join(root, "OWNERSHIP.json");
        const marker = JSON.parse(fs.readFileSync(ownership, "utf8"));
        const resolvedRoot = path.resolve(root);
        const withinTemp = resolvedRoot.startsWith(path.resolve(TEMP_BASE) + path.sep);
        if (marker.marker === MARKER && withinTemp) {
          fs.rmSync(resolvedRoot, { recursive: true, force: true });
          report.cleaned = true;
        }
      } catch {
        report.cleaned = false;
        if (exitCode === 0) exitCode = 20;
      }
    } else {
      report.keptAt = root;
    }

    report.finishedAt = new Date().toISOString();
    log("\n" + JSON.stringify(report, null, 2));
  }

  return exitCode;
}

if (require.main === module) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      logError(error && error.stack ? error.stack : error);
      process.exitCode = 11;
    });
}

module.exports = {
  main,
  preflight,
  scenarioNames,
  EXPECTED,
  DELIVERY_FILES,
  MONGOD_BIN_ENV,
  resolveMongoExecutable,
  evaluateBackendIdentity,
  runGateSelfTest,
};
