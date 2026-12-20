"use strict";

/**
 * P2-H orchestration.
 *
 * Modes:
 *   --mode preflight            lifecycle-aware read-only entry gate only
 *   --mode fixture              disposable replica set + fixture A/B + fingerprint equality
 *   --mode services             reconstructed service probes (versions/http/auth/mail/images)
 *   --mode browser              two independent browser runs (full S1-S10 + A1-A2)
 *   --mode self-test            Stage A: preflight + syntax + proxy self-test + copies +
 *                               install + build + fixture A/B + services + one smoke run
 *   --mode all                  the complete executable P2-H-B manifest (tsc, lint,
 *                               local + hosted builds, frontend normal/serial, backend,
 *                               fixture, services + optimizer + direct CORS, browser
 *                               accepted + supplementary runs A/B, P1 Admin, artifact
 *                               integrity). Final acceptance only: refuses a dirty or
 *                               candidate worktree.
 *   --mode gate-self-test       pure, read-only lifecycle-gate predicate simulations
 *   --mode orchestrate-self-test pure stage-accounting / failure-propagation self-test
 *   --mode infra-self-test      focused hosted-origin and MongoDB-contract self-tests
 *   --mode supplementary-self-test  controlled negative validators (PDF, invariants,
 *                               idempotency evidence, chart mapping, scenario coverage)
 *   --mode mongo-runtime-self-test  guarded disposable MongoDB startup/primary/cleanup proof
 *   --mode evidence-self-test       controlled failure-evidence retention/sanitization/
 *                                   exit-code proof
 *
 * Entry-gate lifecycle (P2-H-B-C1/C2/C3, LUM-I86/LUM-I88/I89/I90):
 *   baseline             HEAD == 682dc30 (the committed P2-H-A revision), clean tree.
 *   candidate            index clean, no untracked files; all committed changes
 *                        since 682dc30 (if any) and all unstaged changes are limited
 *                        to the authorised P2-H and P1 integration infrastructure
 *                        paths. Not final acceptance; `--mode all` refuses it.
 *   committed-corrective HEAD descends from 682dc30, worktree clean, and every path
 *                        touched by the corrective commits is one of the authorised
 *                        integration infrastructure paths. Final acceptance.
 *
 * Exit codes: 0 ok, 10 entry gate, 11 setup/build, 12 browser run, 13 services,
 *             14 verification stage (tsc/lint/regression/P1/integrity),
 *             20 cleanup unconfirmed.
 *
 * Only task-owned processes are stopped (recorded PIDs). The developer's
 * MongoDB service and any unrelated process are never touched.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawn, spawnSync } = require("node:child_process");
const { createFaultProxy } = require("./fault-proxy.cjs");

const HERE = __dirname;
const FRONTEND_ROOT = path.resolve(HERE, "..", "..", "..");
const WORKSPACE_ROOT = path.resolve(FRONTEND_ROOT, "..");
const BACKEND_DIR = path.join(WORKSPACE_ROOT, "Lumi_Booking_Backend");
const REFERENCE_DIR = path.join(WORKSPACE_ROOT, "Luminedge_Booking_Frontend_Production");
const GUARD = path.join(HERE, "..", "p1-admin-browser", "outbound-guard.cjs");
const FIXTURE = path.join(HERE, "fixture.cjs");
const PROXY = path.join(HERE, "fault-proxy.cjs");
const HARNESS = path.join(HERE, "verify-p2h-browser.js");
const SERVICES = path.join(HERE, "verify-p2h-services.cjs");
const MONGOD_BIN_ENV = "MONGOD_BIN";
const MONGOD_PROBE_TIMEOUT_MS = 15000;
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const NPM_CLI = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
const DEFAULT_FAILURE_EVIDENCE_DIR = path.join(os.tmpdir(), "opencode", "p2h-failure-evidence");

const EXPECTED = Object.freeze({
  frontendBranch: "feat/production-parity-migration",
  /* Accepted application + integration baseline (P2-H-A). The corrective may
   * only add descendant commits that touch the two authorised paths below. */
  baselineHead: "682dc30538d701373f9f34c1f6c9aca35435ade6",
  baselineParent: "0c6d45a89ff15cfb800da01dd19bf9600b1746e8",
  tracked: 163,
  pages: 48,
  suites: 17,
  support: 3,
  p1Files: 5,
  p2hFiles: 6,
  /* Verified backend baseline: P3-FAST-01 CORS preflight caching corrective
   * (5f5bfbb, parent d86f5b9; only app.js and tests/hotfix/fix-cors-patch.test.js
   * changed; package.json and package-lock.json hashes unchanged). Exact SHA only. */
  backendHead: "5f5bfbb149efab4a67ea5b987557a5e563f5f333",
  referenceHead: "cfae255e2e7f128f5aa7fbd29514e617e13ba020",
  guardSha: "E9CA93D402890C528066C4B66BF8329434B0AFF3436E4E38D3D12EEC28134F0F",
  nextConfigSha: "54573E76ADA1CB8A0A205A87F9519F54C8F452CEE87895D9545C69DB0DAA2BED",
  configTsSha: "37B48647CAFCE149C70C485217ABCA9041D1DD485BB2A440A35ABF714C3860DC",
  originSuiteSha: "68B82EF2E68D818C2288367EC18071C1C48D09B11BC9B110ECEA349247BEB317",
  imageSuiteSha: "EE3F81BC91ED07BAC08EA55053C04EBF990DD90A97F480AC828463A21AA69BE3",
  frontendPackageSha: "87B95C5E06ABAC443BBEB12AC3A3C5B8CCAE1874AEBC9F2D8A86B1CAA5057600",
  frontendLockSha: "04252DCFAC686AD3535E5DA78D7D690338CDA88C3A02CFCC7D9A48D42FE1C762",
  backendPackageSha: "84A00FAE2990550EDE31926EDF153BA167470E62B417492A67B97F0BED684E8C",
  backendLockSha: "BB77125202E6D98B7DEDCDC9CACEC2B5D9A3E739051B3BD8E9A90A2CA9D1BEE6",
});

const AUTHORISED_FILES = [
  "fixture.cjs",
  "fault-proxy.cjs",
  "verify-p2h-browser.js",
  "verify-p2h-services.cjs",
  "run.cjs",
  "README.md",
];

/* The tracked corrective paths the authorised slices may change. P2-H-TRF-C1
 * permits the exact application path for the LUM-I92 student TRF correction
 * and its focused regression test assertion file only; no directory-level
 * application exemption exists. */
const CORRECTIVE_PATHS = Object.freeze([
  "src/app/(withDashboard)/dashboard/trf/page.tsx",
  "tests/phase03a-pdf-stack.test.mjs",
  "tests/integration/p1-admin-browser/README.md",
  "tests/integration/p1-admin-browser/run.cjs",
  "tests/integration/p2-h/README.md",
  "tests/integration/p2-h/fixture.cjs",
  "tests/integration/p2-h/run.cjs",
  "tests/integration/p2-h/verify-p2h-browser.js",
  "tests/integration/p2-h/verify-p2h-services.cjs",
]);

/* P2-H reviewed protected artifacts. Any authorised C4 change to the fixture
 * or harnesses updates the exact reviewed bytes here; modification outside
 * that review is rejected by the lifecycle gate. run.cjs/README remain the
 * candidate-review pair (runner hash pinned via --expect-runner-sha). */
const P2H_IMMUTABLE_HASHES = Object.freeze({
  "fixture.cjs": "9FB6500F2623C1D412783C8500BF29748A47E56259C5B76B8289AC96E9F9CBA5",
  "fault-proxy.cjs": "76456A6AA52B4180A45520FD3751B850CF3A045CF4A4AA6A03737CA1F76292DD",
  "verify-p2h-browser.js": "36E0EBE54D33AFEB326B904E5D6B14938B4B7C49267C058516B7399FF4490B48",
  "verify-p2h-services.cjs": "1860B8DF86F75BE824A3CABFB20582D32D98754D122CB076A5E8E45267A7CDE0",
});

/* P2-H-TRF-C1 reviewed corrective bytes: the exact LUM-I92 application file
 * and its focused permanent regression assertions. Any drift is rejected. */
const TRF_CORRECTIVE_HASHES = Object.freeze({
  "src/app/(withDashboard)/dashboard/trf/page.tsx": "860FFDD0F5C2D191ABE2EF9D395D044DADBB109C4CAF61894804805A22660933",
  "tests/phase03a-pdf-stack.test.mjs": "D8CC086BFFF2AA3F5CD85DEB319E545D96324FEAADC37217BE693A9C32CBC1DC",
});

/* Browser scenario identity baseline (P2-H-B 12 accepted groups / 113 checks)
 * preserved verbatim; C4 supplementary scenarios are counted separately. */
const ACCEPTED_SCENARIO_IDS = Object.freeze([
  "S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9", "S10", "A1", "A2",
]);
const SUPPLEMENTARY_SCENARIO_IDS = Object.freeze([
  "CORSB",
  "S8A", "S8B", "S8C", "S8D",
  "S7X",
  "INV",
  "KBD",
  "TRFB",
  "PDF1", "PDF2", "PDF3", "PDF4", "PDF5", "PDF6", "PDF7", "PDF8",
  "TRFS",
]);
const MANDATORY_SCENARIO_IDS = Object.freeze([
  ...ACCEPTED_SCENARIO_IDS,
  ...SUPPLEMENTARY_SCENARIO_IDS,
]);
const ACCEPTED_BROWSER_CHECKS = 119;
const BASELINE_SERVICE_CHECKS = 93;

const P1_INTEGRATION_HASHES = Object.freeze({
  "verify-p1g-browser.js": "7946EC8AFB03DF326DF0CE4050AC1BBA2B674FACF6FB48EEC3A9583889B4DA6B",
  "fixture.cjs": "1C7300E834C81677E9847859B35903CFE45DBBB8EC3D369E7EC6E6BCAB9F3AA4",
  "run.cjs": "4E117E6BAFC608CAB44B23A701BD4DDBAA6D8E98C9FF44196D2D1C083938AC73",
  "outbound-guard.cjs": "E9CA93D402890C528066C4B66BF8329434B0AFF3436E4E38D3D12EEC28134F0F",
  "README.md": "0D4D25882113FD86A3501041D38046C1B97C279985A0834038B533C8DF7D9D1C",
});

const PROTECTED_PAIRS = Object.freeze([
  ["next.config.js", EXPECTED.nextConfigSha],
  ["src/lib/config.ts", EXPECTED.configTsSha],
  ["tests/p2-api-origin-validation.test.mjs", EXPECTED.originSuiteSha],
  ["tests/p2-image-host-policy.test.mjs", EXPECTED.imageSuiteSha],
  ["package.json", EXPECTED.frontendPackageSha],
  ["package-lock.json", EXPECTED.frontendLockSha],
]);

const BACKEND_DEP_PAIRS = Object.freeze([
  ["package.json", EXPECTED.backendPackageSha],
  ["package-lock.json", EXPECTED.backendLockSha],
]);

const INHERITED_TO_STRIP = [
  "MONGODB_URI",
  "MONGODB_DB_NAME",
  "HOTFIX_TEST_MONGODB_URI",
  "JWT_SECRET",
  "JWT_RESET_PASS_SECRET",
  "CORS_ORIGINS",
  "EMAIL",
  "APP_PASS",
  "SMTP_EMAIL",
  "SMTP_APP_PASS",
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_SECURE",
  "SMTP_USER",
  "SMTP_REJECT_UNAUTHORIZED",
  "EMAIL_FROM",
  "FRONTEND_URL",
  "FRONTEND_URL_LOCAL",
  "BOOKING_FROZEN",
  "VERCEL",
  "NETLIFY",
  "HOSTED_BUILD",
  "NEXT_PUBLIC_API_BASE_URL",
  "CRON_SECRET",
  "PUBLIC_API_URL",
];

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

const SYNTHETIC_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";

const summary = {
  mode: null,
  startedAt: new Date().toISOString(),
  stages: {},
  runs: [],
  cleanup: { ok: false, detail: [] },
};

const log = (...args) => console.log(...args);
const logError = (...args) => console.error(...args);

/* ------------------------------------------------------------------ */
/* Generic helpers                                                      */
/* ------------------------------------------------------------------ */

function git(args, cwd) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

/** Raw stdout, no trimming: porcelain status uses its leading space. */
function gitRaw(args, cwd) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.trim()}`);
  return result.stdout;
}

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex").toUpperCase();
}

function baseEnv() {
  const env = { ...process.env, NEXT_TELEMETRY_DISABLED: "1" };
  for (const key of INHERITED_TO_STRIP) delete env[key];
  return env;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function canConnect(port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

async function waitForPort(port, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await canConnect(port)) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`${label} did not listen on 127.0.0.1:${port}`);
}

async function waitForHttp(url, timeoutMs, label, predicate = (r) => r.status > 0) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { redirect: "manual" });
      last = { status: res.status };
      if (predicate(last)) return last;
    } catch (error) {
      last = { error: error.message };
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`${label} not ready: ${JSON.stringify(last)}`);
}

function runCommand(command, args, { cwd, env, timeoutMs = 600000, logPath } = {}) {
  return new Promise((resolve) => {
    const out = logPath ? fs.openSync(logPath, "a") : null;
    const child = spawn(command, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: out ? ["ignore", out, out] : "inherit",
    });
    const timer = setTimeout(() => {
      try {
        spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
      } catch {}
    }, timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (out) fs.closeSync(out);
      resolve({ code, signal });
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      if (out) fs.closeSync(out);
      resolve({ code: -1, error: error.message });
    });
  });
}

function startProcess(command, args, { cwd, env, logPath }) {
  const out = fs.openSync(logPath, "a");
  const child = spawn(command, args, {
    cwd,
    env,
    windowsHide: true,
    stdio: ["ignore", out, out],
  });
  child.__log = logPath;
  return child;
}

async function stopProcess(child, label) {
  if (!child || child.exitCode !== null) return true;
  try {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
  } catch {}
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return child.exitCode !== null;
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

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

function npm(args, cwd, logPath) {
  return runCommand(process.execPath, [NPM_CLI, ...args], {
    cwd,
    env: { ...baseEnv(), npm_config_audit: "false", npm_config_fund: "false" },
    timeoutMs: 900000,
    logPath,
  });
}

/* ------------------------------------------------------------------ */
/* Entry gate                                                           */
/* ------------------------------------------------------------------ */

function preflight({ expectedRunnerSha } = {}) {
  const facts = collectGateFacts({ expectedRunnerSha });
  const result = evaluateEntryGate(facts);
  summary.stages.entryGate = {
    ok: result.ok,
    mode: result.mode,
    finalAcceptance: result.finalAcceptance,
    runnerSha: facts.runnerSha,
    readmeSha: facts.readmeSha,
    checks: result.checks,
  };
  const failed = result.checks.filter((c) => !c.ok);
  const suffix = result.finalAcceptance ? "" : ", not final acceptance";
  log(`entry gate: ${result.checks.length - failed.length}/${result.checks.length} [${result.mode}${suffix}]`);
  for (const c of failed) logError(`  FAILED ${c.name}: ${c.detail}`);
  if (result.ok && result.mode === "candidate") {
    log("  candidate worktree: --mode all will refuse until the corrective is committed");
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* Gate facts and pure predicates                                      */
/* ------------------------------------------------------------------ */

function isAncestor(repo, ancestor) {
  const result = spawnSync("git", ["merge-base", "--is-ancestor", ancestor, "HEAD"], {
    cwd: repo,
    windowsHide: true,
  });
  return result.status === 0;
}

function listTracked(repo, pathspec) {
  const args = pathspec ? ["ls-files", pathspec] : ["ls-files"];
  return git(args, repo).split("\n").filter(Boolean);
}

function normalisePath(value) {
  return String(value).replace(/\\/g, "/");
}

/** Split porcelain status into staged / unstaged / untracked paths. */
function statusParts(repo) {
  const raw = gitRaw(["status", "--porcelain", "--untracked-files=all"], repo);
  const staged = [];
  const unstaged = [];
  const untracked = [];
  for (const line of raw.split("\n").filter(Boolean)) {
    const xy = line.slice(0, 2);
    let file = normalisePath(line.slice(3));
    const arrow = file.indexOf(" -> ");
    if (arrow >= 0) file = file.slice(arrow + 4);
    if (xy === "??") untracked.push(file);
    else {
      if (xy[0] !== " ") staged.push(file);
      if (xy[1] !== " ") unstaged.push(file);
    }
  }
  return { staged: staged.sort(), unstaged: unstaged.sort(), untracked: untracked.sort() };
}

/**
 * Every path the corrective touched. `net` is the tree difference; `all` also
 * contains paths changed and later reverted inside intermediate commits, so a
 * descendant cannot hide an unauthorised edit behind a revert.
 */
function changedPathsSince(repo, base) {
  const net = git(["diff", "--name-only", base, "HEAD"], repo)
    .split("\n")
    .filter(Boolean)
    .map(normalisePath)
    .sort();
  const touched = git(["log", "--pretty=format:", "--name-only", `${base}..HEAD`], repo)
    .split("\n")
    .filter(Boolean)
    .map(normalisePath);
  return { net, all: [...new Set([...net, ...touched])].sort() };
}

function collectGateFacts({ expectedRunnerSha } = {}) {
  const head = git(["rev-parse", "HEAD"], FRONTEND_ROOT);
  const p2hHashes = {};
  for (const name of AUTHORISED_FILES) {
    const file = path.join(HERE, name);
    p2hHashes[name] = fs.existsSync(file) ? sha256File(file) : null;
  }
  return {
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"], FRONTEND_ROOT),
    head,
    baselineHead: EXPECTED.baselineHead,
    baselineAncestor: isAncestor(FRONTEND_ROOT, EXPECTED.baselineHead),
    changed: changedPathsSince(FRONTEND_ROOT, EXPECTED.baselineHead),
    trackedCount: listTracked(FRONTEND_ROOT).length,
    pages: listTracked(FRONTEND_ROOT, "src/app").filter((f) => /^src\/app\/.*page\.tsx$/.test(f)).length,
    suites: listTracked(FRONTEND_ROOT, "tests").filter((f) => /^tests\/[^/]+\.test\.mjs$/.test(f)).length,
    support: listTracked(FRONTEND_ROOT, "tests/support").length,
    p1Files: listTracked(FRONTEND_ROOT, "tests/integration/p1-admin-browser").length,
    p2hTracked: listTracked(FRONTEND_ROOT, "tests/integration/p2-h")
      .map((f) => f.replace(/^tests\/integration\/p2-h\//, ""))
      .sort(),
    p2hHashes,
    trfCorrectiveHashes: Object.fromEntries(
      Object.keys(TRF_CORRECTIVE_HASHES).map((file) => [
        file,
        fs.existsSync(path.join(FRONTEND_ROOT, file))
          ? sha256File(path.join(FRONTEND_ROOT, file))
          : null,
      ])
    ),
    protectedHashes: PROTECTED_PAIRS.map(([file, expected]) => ({
      file,
      expected,
      actual: fs.existsSync(path.join(FRONTEND_ROOT, file))
        ? sha256File(path.join(FRONTEND_ROOT, file))
        : null,
    })),
    p1Hashes: Object.entries(P1_INTEGRATION_HASHES).map(([file, expected]) => ({
      file,
      expected,
      actual: fs.existsSync(path.join(FRONTEND_ROOT, "tests/integration/p1-admin-browser", file))
        ? sha256File(path.join(FRONTEND_ROOT, "tests/integration/p1-admin-browser", file))
        : null,
    })),
    guardSha: fs.existsSync(GUARD) ? sha256File(GUARD) : null,
    backendHead: git(["rev-parse", "HEAD"], BACKEND_DIR),
    backendClean: git(["status", "--porcelain", "--untracked-files=all"], BACKEND_DIR) === "",
    backendDeps: BACKEND_DEP_PAIRS.map(([file, expected]) => ({
      file,
      expected,
      actual: fs.existsSync(path.join(BACKEND_DIR, file))
        ? sha256File(path.join(BACKEND_DIR, file))
        : null,
    })),
    referenceHead: git(["rev-parse", "HEAD"], REFERENCE_DIR),
    referenceClean: git(["status", "--porcelain", "--untracked-files=all"], REFERENCE_DIR) === "",
    status: statusParts(FRONTEND_ROOT),
    runnerSha: fs.existsSync(path.join(HERE, "run.cjs")) ? sha256File(path.join(HERE, "run.cjs")) : null,
    readmeSha: fs.existsSync(path.join(HERE, "README.md")) ? sha256File(path.join(HERE, "README.md")) : null,
    expectedRunnerSha: expectedRunnerSha || process.env.P2H_EXPECT_RUNNER_SHA || null,
  };
}

/**
 * Pure lifecycle predicate. No Git, filesystem or network access: every value
 * it needs is supplied in `facts`, which is what makes the negative gate cases
 * testable without touching a protected checkout.
 */
function evaluateEntryGate(facts) {
  const checks = [];
  const guard = (name, fn) => {
    try {
      checks.push({ name, ok: true, detail: fn() ?? "ok" });
    } catch (error) {
      checks.push({ name, ok: false, detail: error && error.message ? error.message : String(error) });
    }
  };

  const authorised = new Set(CORRECTIVE_PATHS);
  const onlyCorrective = (list) => list.length > 0 && list.every((file) => authorised.has(file));
  const status = facts.status || { staged: [], unstaged: [], untracked: [] };
  const clean = status.staged.length === 0 && status.unstaged.length === 0 && status.untracked.length === 0;
  const atBaseline = facts.head === facts.baselineHead;
  const committedPaths = (facts.changed && facts.changed.all) || [];
  const unauthorisedCommitted = committedPaths.filter((file) => !authorised.has(file));

  let mode = "invalid";
  let reason = "";
  if (facts.branch !== EXPECTED.frontendBranch) {
    reason = `branch ${facts.branch}`;
  } else if (!facts.baselineAncestor) {
    reason = `${facts.baselineHead} is not an ancestor of ${facts.head}`;
  } else if (unauthorisedCommitted.length > 0) {
    reason = `unauthorised committed paths: ${unauthorisedCommitted.join(",")}`;
  } else if (!atBaseline && !onlyCorrective(committedPaths)) {
    reason = "committed correction does not touch the authorised corrective paths";
  } else if (clean) {
    mode = atBaseline ? "baseline" : "committed-corrective";
  } else if (status.staged.length === 0 && status.untracked.length === 0 && onlyCorrective(status.unstaged)) {
    mode = "candidate";
  } else {
    reason = `unexpected worktree changes (staged ${status.staged.length}, unstaged ${
      status.unstaged.join(",") || "0"
    }, untracked ${status.untracked.length})`;
  }
  const finalAcceptance = mode === "baseline" || mode === "committed-corrective";

  guard("canonical frontend branch", () => {
    if (facts.branch !== EXPECTED.frontendBranch) throw new Error(facts.branch);
    return facts.branch;
  });
  guard("frontend revision lifecycle", () => {
    if (mode === "invalid") throw new Error(reason || "unrecognised repository state");
    if (atBaseline) return "baseline 682dc30";
    return `${mode} from baseline ${facts.baselineHead.slice(0, 7)}`;
  });
  guard("authorised corrective scope", () => {
    if (mode === "baseline") return "baseline (no corrective)";
    if (mode === "invalid") throw new Error(reason || "unrecognised repository state");
    const paths = mode === "candidate" ? status.unstaged : facts.changed.all;
    if (!onlyCorrective(paths)) throw new Error(paths.join(", "));
    return `${mode === "candidate" ? "worktree" : "committed"}: ${paths.join(", ")}`;
  });
  guard("tracked file count", () => {
    if (facts.trackedCount !== EXPECTED.tracked) throw new Error(String(facts.trackedCount));
    return facts.trackedCount;
  });
  guard("application page.tsx count", () => {
    if (facts.pages !== EXPECTED.pages) throw new Error(String(facts.pages));
    return facts.pages;
  });
  guard("permanent suite count", () => {
    if (facts.suites !== EXPECTED.suites) throw new Error(String(facts.suites));
    return facts.suites;
  });
  guard("test support modules", () => {
    if (facts.support !== EXPECTED.support) throw new Error(String(facts.support));
    return facts.support;
  });
  guard("P1 Admin integration files", () => {
    if (facts.p1Files !== EXPECTED.p1Files) throw new Error(String(facts.p1Files));
    return facts.p1Files;
  });
  guard("P2-H integration inventory", () => {
    const expected = [...AUTHORISED_FILES].sort();
    if (JSON.stringify(facts.p2hTracked) !== JSON.stringify(expected)) {
      throw new Error(facts.p2hTracked.join(",") || "absent");
    }
    return `${facts.p2hTracked.length} files`;
  });
  guard("P2-H immutable artifact hashes", () => {
    for (const [file, expected] of Object.entries(P2H_IMMUTABLE_HASHES)) {
      const actual = facts.p2hHashes[file];
      if (actual !== expected) throw new Error(`${file} ${actual || "missing"}`);
    }
    return `${Object.keys(P2H_IMMUTABLE_HASHES).length} hashes`;
  });
  guard("TRF corrective artifact hashes", () => {
    for (const [file, expected] of Object.entries(TRF_CORRECTIVE_HASHES)) {
      const actual = facts.trfCorrectiveHashes ? facts.trfCorrectiveHashes[file] : null;
      if (actual !== expected) throw new Error(`${file} ${actual || "missing"}`);
    }
    return `${Object.keys(TRF_CORRECTIVE_HASHES).length} hashes`;
  });
  guard("protected application and dependency hashes", () => {
    for (const entry of facts.protectedHashes) {
      if (entry.actual !== entry.expected) throw new Error(`${entry.file} ${entry.actual || "missing"}`);
    }
    return `${facts.protectedHashes.length} hashes`;
  });
  guard("P1 Admin integration hashes", () => {
    for (const entry of facts.p1Hashes) {
      if (entry.actual !== entry.expected) throw new Error(`${entry.file} ${entry.actual || "missing"}`);
    }
    return `${facts.p1Hashes.length} hashes`;
  });
  guard("backend repository", () => {
    if (facts.backendHead !== EXPECTED.backendHead) throw new Error(facts.backendHead);
    if (!facts.backendClean) throw new Error("dirty");
    return facts.backendHead.slice(0, 7);
  });
  guard("backend dependency hashes", () => {
    for (const entry of facts.backendDeps) {
      if (entry.actual !== entry.expected) throw new Error(`${entry.file} ${entry.actual || "missing"}`);
    }
    return `${facts.backendDeps.length} hashes`;
  });
  guard("frozen reference repository", () => {
    if (facts.referenceHead !== EXPECTED.referenceHead) throw new Error(facts.referenceHead);
    if (!facts.referenceClean) throw new Error("dirty");
    return facts.referenceHead.slice(0, 7);
  });
  guard("committed outbound guard is present", () => {
    if (facts.guardSha !== EXPECTED.guardSha) throw new Error(facts.guardSha || "missing");
    return facts.guardSha.slice(0, 16);
  });
  guard("worktree and index state", () => {
    if (mode === "invalid") throw new Error(reason || "unrecognised repository state");
    if (mode === "candidate") {
      if (status.staged.length) throw new Error(`staged ${status.staged.length}`);
      if (status.untracked.length) throw new Error(`untracked ${status.untracked.length}`);
      return `${status.unstaged.length} authorised unstaged path(s)`;
    }
    if (!clean) {
      throw new Error(
        `staged ${status.staged.length}, unstaged ${status.unstaged.length}, untracked ${status.untracked.length}`
      );
    }
    return "clean";
  });
  guard("runner artifact identity", () => {
    if (!facts.runnerSha) throw new Error("run.cjs missing");
    if (facts.expectedRunnerSha) {
      const expected = String(facts.expectedRunnerSha).toUpperCase();
      if (facts.runnerSha.toUpperCase() !== expected) {
        throw new Error(`runner ${facts.runnerSha} != reviewed ${expected}`);
      }
      return `pinned ${facts.runnerSha}`;
    }
    if (mode === "baseline" || mode === "committed-corrective") return `committed blob ${facts.runnerSha}`;
    if (mode === "candidate") return `candidate worktree ${facts.runnerSha} (not committed)`;
    throw new Error("unrecognised repository state");
  });

  const failed = checks.filter((c) => !c.ok);
  return { ok: failed.length === 0, mode, finalAcceptance, checks };
}


/* ------------------------------------------------------------------ */
/* Disposable MongoDB                                                   */
/* ------------------------------------------------------------------ */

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

async function startMongo({ root, label }) {
  const runtime = resolveMongoExecutable();
  let port = await freePort();
  while (port === 27017) port = await freePort();
  const dbpath = path.join(root, `mongo-${label}`);
  assertIsolatedMongoConfig({ root, dbpath, port });
  if (await canConnect(port, 300)) {
    throw new Error(`refusing to reuse existing service on port ${port}; a disposable loopback port is required`);
  }
  fs.mkdirSync(dbpath, { recursive: true });
  const child = startProcess(
    runtime.executable,
    buildMongoArgs({ dbpath, port, replSet: "p2h" }),
    { cwd: root, env: baseEnv(), logPath: path.join(root, `mongod-${label}.log`) }
  );
  await waitForPort(port, 30000, "mongod");
  const backendRequire = require("node:module").createRequire(path.join(BACKEND_DIR, "package.json"));
  const { MongoClient } = backendRequire("mongodb");
  // A direct connection is required while the replica set is being initiated:
  // a discovery client can sit in "unknown" and time out for 30s.
  const client = new MongoClient(`mongodb://127.0.0.1:${port}`, {
    directConnection: true,
    serverSelectionTimeoutMS: 5000,
  });
  await client.connect();
  const admin = client.db("admin");
  try {
    await admin.command({ replSetInitiate: { _id: "p2h", members: [{ _id: 0, host: `127.0.0.1:${port}` }] } });
  } catch (error) {
    if (!/already initialized/i.test(error.message)) throw error;
  }
  const deadline = Date.now() + 30000;
  for (;;) {
    const hello = await admin.command({ hello: 1 });
    if (hello.isWritablePrimary) break;
    if (Date.now() > deadline) throw new Error("mongod did not become primary");
    await new Promise((r) => setTimeout(r, 400));
  }
  await client.close();
  return { child, port, dbpath, uri: `mongodb://127.0.0.1:${port}`, version: runtime.version };
}

async function stopMongo(mongo) {
  if (!mongo) return true;
  const ok = await stopProcess(mongo.child, "mongod");
  // Windows keeps the dbpath handles briefly after the process exits.
  await new Promise((r) => setTimeout(r, 2500));
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.rmSync(mongo.dbpath, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
      return ok;
    } catch {
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Fixture                                                              */
/* ------------------------------------------------------------------ */

async function generateFixture({ root, runKey, backendCopy, uri }) {
  const dbName = `lumi_hotfix_test_p2h_${runKey.toLowerCase()}_${Date.now()}_${crypto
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
  const data = JSON.parse(fs.readFileSync(out, "utf8"));
  const failed = data.checks.filter((entry) => !entry.ok);
  if (failed.length) throw new Error(`fixture preconditions failed: ${failed.length}`);
  return { ...data, dbName, path: out };
}

/* ------------------------------------------------------------------ */
/* Build / copies                                                       */
/* ------------------------------------------------------------------ */

function writeBackendBootstrap(root) {
  const file = path.join(root, "backend-boot.cjs");
  writeFile(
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
  const server = app.listen(port, "127.0.0.1", () => console.log("P2H_BACKEND_READY " + port));
  const shutdown = async () => { server.close(); try { await client.close(); } catch {} process.exit(0); };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
})().catch((error) => { console.error("P2H_BACKEND_FAILED", error); process.exit(1); });
`
  );
  return file;
}

function writeOptimizerStub(root) {
  const file = path.join(root, "optimizer-stub.cjs");
  const imageBase64 = fs
    .readFileSync(path.join(FRONTEND_ROOT, "public", "assets", "cambridge.png"))
    .toString("base64");
  writeFile(
    file,
    `"use strict";
// Controlled synthetic transport for the Next image optimizer.
// Only the nine approved remote URLs are answered; anything else falls through
// to the already-installed outbound guard (which blocks it).
const APPROVED = ${JSON.stringify(APPROVED_IMAGES, null, 2)};
const PNG = Buffer.from(${JSON.stringify(imageBase64)}, "base64");
const originalFetch = globalThis.fetch;
if (typeof originalFetch === "function") {
  globalThis.fetch = async function patchedFetch(input, init) {
    const url = typeof input === "string" ? input : input && input.url;
    if (url && APPROVED.includes(url)) {
      return new Response(PNG, { status: 200, headers: { "Content-Type": "image/png", "Content-Length": String(PNG.length) } });
    }
    return originalFetch(input, init);
  };
}
`
  );
  return file;
}

async function buildFrontend({ root, frontendCopy, env, logName = "frontend-build.log" }) {
  const logPath = path.join(root, logName);
  const result = await runCommand(
    process.execPath,
    [path.join(frontendCopy, "node_modules", "next", "dist", "bin", "next"), "build"],
    {
      cwd: frontendCopy,
      env: { ...baseEnv(), NODE_ENV: "production", ...env },
      timeoutMs: 900000,
      logPath,
    }
  );
  return { code: result.code, logPath };
}

/**
 * Parse the Next.js build log into a route inventory. This is a measurement of
 * what the build actually printed; it is never inherited from an earlier run.
 */
function parseBuildRoutes(logPath) {
  const text = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
  const routes = [];
  /* Route rows look like "├ ○ /login"; the legend rows ("○  (Static)") and the
   * middleware row ("ƒ Middleware") have no leading slash and must not count. */
  const re = /^[\s│├└┌]*([○ƒ●λ])\s+(\/\S*)/;
  for (const line of text.split("\n")) {
    const match = re.exec(line);
    if (match) routes.push({ kind: match[1], route: match[2] });
  }
  const staticCount = routes.filter((r) => r.kind === "○").length;
  const dynamicCount = routes.filter((r) => r.kind === "ƒ").length;
  return { total: routes.length, staticCount, dynamicCount, routes };
}

const TEXT_BUILD_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".json", ".html", ".txt", ".rsc", ".body", ".meta"]);

/** Count a literal needle across the text files under a build directory. */
function countInBuild(buildDir, needle) {
  let files = 0;
  let hits = 0;
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (TEXT_BUILD_EXTENSIONS.has(path.extname(entry.name))) {
        try {
          const text = fs.readFileSync(full, "utf8");
          const count = text.split(needle).length - 1;
          if (count > 0) {
            hits += count;
            files += 1;
          }
        } catch {
          /* binary or unreadable file: not part of the origin scan */
        }
      }
    }
  };
  walk(buildDir);
  return { files, hits };
}

/* ------------------------------------------------------------------ */
/* Hosted-build API-origin verification (LUM-I88)                      */
/* ------------------------------------------------------------------ */

const PROHIBITED_LOOPBACK_RE =
  /https?:\/\/(?:localhost(?:\.[a-z0-9-]+)*\.?|(?:[a-z0-9-]+\.)+localhost|(?:[a-z0-9-]+\.)+local|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[(?:::1|::|::ffff:[0-9a-f:.]+\]))/gi;

/*
 * Compiled src/lib/config.ts resolveApiBase() shape (Next.js
 * NEXT_PUBLIC_API_BASE_URL is inlined as a literal):
 *
 *   let x,b="<origin>",c=!!(b&&b.trim()),d=!!(process.env.NETLIFY||...);
 *   if(!c){if(d||!c)throw Error("Missing required environment variable:
 *   NEXT_PUBLIC_API_BASE_URL....");return"http://localhost:5000"}...
 *
 * The fallback is reachable only when the inlined origin literal b is empty.
 * Requiring b === expected HTTPS origin, c === !!(b && b.trim()) and the exact
 * return inside if(!c) proves that the development fallback is dead code in a
 * valid hosted build. Any other loopback string remains a failure.
 */
const COMPILED_CONFIG_FALLBACK_RE =
  /([A-Za-z_$][\w$]*)="([^"]+)",([A-Za-z_$][\w$]*)=!!\(\1&&\1\.trim\(\)\),[A-Za-z_$][\w$]*=!!\((?:process|[A-Za-z_$][\w$]*)\.env\.NETLIFY\|\|(?:process|[A-Za-z_$][\w$]*)\.env\.VERCEL\|\|(?:process|[A-Za-z_$][\w$]*)\.env\.HOSTED_BUILD\);if\(!\3\)\{if\([^)]*\)throw Error\("Missing required environment variable: NEXT_PUBLIC_API_BASE_URL\.[^"]*"\);return"http:\/\/localhost:5000"\}/g;

function findLoopbackOrigins(text) {
  PROHIBITED_LOOPBACK_RE.lastIndex = 0;
  const found = [];
  let match;
  while ((match = PROHIBITED_LOOPBACK_RE.exec(text))) {
    found.push({ index: match.index, raw: match[0] });
  }
  return found;
}

function compiledConfigFallbackIndices(text, origin) {
  const indices = new Set();
  COMPILED_CONFIG_FALLBACK_RE.lastIndex = 0;
  let match;
  while ((match = COMPILED_CONFIG_FALLBACK_RE.exec(text))) {
    if (match[2] !== origin) continue;
    const offset = match[0].lastIndexOf('return"http://localhost:5000"');
    if (offset >= 0) {
      indices.add(match.index + offset + 'return"'.length);
    }
  }
  return indices;
}

/**
 * Recognise only exact, documented inert framework/library defaults that are
 * not the application's resolved API base. This is deliberately narrow: an
 * arbitrary "http://localhost" string never matches.
 */
function classifyInertFrameworkLoopback(relPath, text, index) {
  const rel = relPath.replace(/\\/g, "/");

  if (rel === "server/app/api/auth/[...nextauth]/route.js") {
    const snippet = 'new URL("http://localhost:3000/api/auth")';
    const pos = text.indexOf(snippet);
    if (pos >= 0 && index === pos + snippet.indexOf("http://localhost")) {
      return "nextauth-default";
    }
  }

  if (text.includes("FormData field is too deeply nested") && text.includes("ERR_BAD_RESPONSE")) {
    for (const snippet of [
      'window.location.href||"http://localhost"',
      '?"http://localhost":',
    ]) {
      let pos = text.indexOf(snippet);
      while (pos >= 0) {
        if (index === pos + snippet.indexOf("http://localhost")) {
          return "axios-internal-fallback";
        }
        pos = text.indexOf(snippet, pos + 1);
      }
    }
  }

  if (rel === "server/src/middleware.js" && text.includes("getTestReqInfo")) {
    const snippet = "http://localhost:${";
    let pos = text.indexOf(snippet);
    while (pos >= 0) {
      if (index === pos) return "next-internal-test-proxy";
      pos = text.indexOf(snippet, pos + 1);
    }
  }

  return null;
}

function validateHostedBuildOrigin(origin) {
  if (typeof origin !== "string" || !origin.trim()) return "missing hosted API origin";
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return `invalid hosted API origin: ${origin}`;
  }
  if (parsed.protocol !== "https:") return `invalid hosted API origin (https required): ${origin}`;
  if (parsed.username || parsed.password) return `invalid hosted API origin (credentials): ${origin}`;
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
    return `invalid hosted API origin (must be a pure origin): ${origin}`;
  }
  if (findLoopbackOrigins(`${parsed.origin}/`).length > 0) {
    return `invalid hosted API origin (loopback prohibited): ${origin}`;
  }
  return null;
}

/**
 * Verify a built hosted frontend without treating inert compiled development
 * fallbacks as active API origins. Every prohibited loopback occurrence must be
 * either the structurally verified dead config fallback (active origin literal
 * is the expected HTTPS origin) or one of the exact framework/library defaults
 * above; every other occurrence fails the build verification.
 */
function verifyHostedBuild({ buildDir, origin }) {
  const originProblem = validateHostedBuildOrigin(origin);
  if (originProblem) {
    return {
      ok: false,
      detail: originProblem,
      origin: origin || null,
      originFiles: 0,
      originHits: 0,
      configResolvers: 0,
      inert: [],
      active: [],
    };
  }
  let originFiles = 0;
  let originHits = 0;
  let configResolvers = 0;
  const inert = [];
  const active = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!TEXT_BUILD_EXTENSIONS.has(path.extname(entry.name))) continue;
      let text;
      try {
        text = fs.readFileSync(full, "utf8");
      } catch {
        continue;
      }
      const rel = path.relative(buildDir, full).replace(/\\/g, "/");
      const count = text.split(origin).length - 1;
      if (count > 0) {
        originFiles += 1;
        originHits += count;
      }
      const configIndices = compiledConfigFallbackIndices(text, origin);
      if (configIndices.size > 0) configResolvers += 1;
      for (const occurrence of findLoopbackOrigins(text)) {
        if (configIndices.has(occurrence.index)) {
          inert.push({ file: rel, kind: "config-development-fallback", value: "http://localhost:5000" });
          continue;
        }
        const frameworkKind = classifyInertFrameworkLoopback(rel, text, occurrence.index);
        if (frameworkKind) {
          inert.push({ file: rel, kind: frameworkKind, value: occurrence.raw });
          continue;
        }
        active.push({ file: rel, kind: "active-or-uncertified-loopback", value: occurrence.raw });
      }
    }
  };
  walk(buildDir);

  const ok = active.length === 0 && originFiles > 0 && configResolvers > 0;
  let detail;
  if (!ok) {
    if (originFiles === 0) detail = `hosted API origin absent from build: ${origin}`;
    else if (configResolvers === 0) detail = `verified compiled API-origin resolver with ${origin} not found`;
    else {
      detail = `active or uncertified loopback origin(s) in hosted build: ${active
        .slice(0, 3)
        .map((entry) => `${entry.file}:${entry.value}`)
        .join(", ")}`;
    }
  } else {
    detail = `${originFiles} origin files; ${configResolvers} verified resolver(s); ${inert.length} inert fallback(s); 0 active loopback origins`;
  }
  return {
    ok,
    detail,
    origin,
    originFiles,
    originHits,
    configResolvers,
    inert,
    active,
  };
}

/* ------------------------------------------------------------------ */
/* Browser run                                                          */
/* ------------------------------------------------------------------ */

function mintToken({ backendCopy, userId, role, email, secret }) {
  const backendRequire = require("node:module").createRequire(path.join(backendCopy, "package.json"));
  const jwt = backendRequire("jsonwebtoken");
  return jwt.sign({ userId, role, email }, secret, { expiresIn: "2h" });
}

async function runBrowserOnce({ root, runKey, backendCopy, frontendCopy, fixture, proxyOrigin, proxy, tokenSource, phase = "all" }) {
  const apiPort = await freePort();
  const frontPort = await freePort();
  const downloadDir = path.join(root, `downloads-${runKey}`);
  fs.mkdirSync(downloadDir, { recursive: true });
  const jwtSecret = crypto.randomBytes(32).toString("hex");
  const guardLog = path.join(root, `guard-backend-${runKey}.log`);
  const bootFile = writeBackendBootstrap(root);
  const optimizerStub = writeOptimizerStub(root);

  let backend = null;
  let frontend = null;
  try {
    backend = startProcess(process.execPath, [bootFile], {
      cwd: backendCopy,
      env: {
        ...baseEnv(),
        NODE_ENV: "test",
        PORT: String(apiPort),
        MONGODB_URI: tokenSource.uri,
        MONGODB_DB_NAME: fixture.dbName,
        JWT_SECRET: jwtSecret,
        JWT_RESET_PASS_SECRET: crypto.randomBytes(32).toString("hex"),
        CORS_ORIGINS: `http://127.0.0.1:${frontPort},http://localhost:${frontPort}`,
        FRONTEND_URL: `http://127.0.0.1:${frontPort}`,
        P2H_BACKEND_DIR: backendCopy,
        NODE_OPTIONS: `--require ${GUARD}`,
        P2H_GUARD_LOG: guardLog,
        P2H_GUARD_LABEL: `backend-${runKey}`,
      },
      logPath: path.join(root, `backend-${runKey}.log`),
    });
    await waitForPort(apiPort, 45000, "backend");
    await waitForHttp(`http://127.0.0.1:${apiPort}/`, 30000, "backend HTTP");

    proxy.setUpstream(`http://127.0.0.1:${apiPort}`);

    frontend = startProcess(
      process.execPath,
      [path.join(frontendCopy, "node_modules", "next", "dist", "bin", "next"), "start", "-p", String(frontPort), "-H", "127.0.0.1"],
      {
        cwd: frontendCopy,
        env: {
          ...baseEnv(),
          NODE_ENV: "production",
          NODE_OPTIONS: `--require ${GUARD} --require ${optimizerStub}`,
          P2H_GUARD_LOG: path.join(root, `guard-frontend-${runKey}.log`),
          P2H_GUARD_LABEL: `frontend-${runKey}`,
          P2H_OPTIMIZER_ALLOWED: JSON.stringify(APPROVED_IMAGES),
        },
        logPath: path.join(root, `frontend-${runKey}.log`),
      }
    );
    await waitForPort(frontPort, 45000, "frontend");
    await waitForHttp(`http://127.0.0.1:${frontPort}/login`, 30000, "frontend HTTP", (r) => r.status < 500);

    const tokens = {
      P2H_TOKEN_ELIGIBLE: mintToken({ backendCopy, userId: fixture.ids.users.eligible, role: "user", email: fixture.ids.userEmails.eligible, secret: jwtSecret }),
      P2H_TOKEN_HOME: mintToken({ backendCopy, userId: fixture.ids.users.home, role: "user", email: fixture.ids.userEmails.home, secret: jwtSecret }),
      P2H_TOKEN_INELIGIBLE: mintToken({ backendCopy, userId: fixture.ids.users.ineligible, role: "user", email: fixture.ids.userEmails.ineligible, secret: jwtSecret }),
      P2H_TOKEN_STALE: mintToken({ backendCopy, userId: fixture.ids.users.stale, role: "user", email: fixture.ids.userEmails.stale, secret: jwtSecret }),
      P2H_TOKEN_OTHER: mintToken({ backendCopy, userId: fixture.ids.users.other, role: "user", email: fixture.ids.userEmails.other, secret: jwtSecret }),
      P2H_TOKEN_NOREG: mintToken({ backendCopy, userId: fixture.ids.users.noreg, role: "user", email: fixture.ids.userEmails.noreg, secret: jwtSecret }),
      P2H_TOKEN_ADMIN: mintToken({ backendCopy, userId: fixture.ids.users.admin, role: "admin", email: fixture.ids.userEmails.admin, secret: jwtSecret }),
      P2H_TOKEN_BDM: mintToken({ backendCopy, userId: fixture.ids.users.bdm, role: "bdm", email: fixture.ids.userEmails.bdm, secret: jwtSecret }),
      P2H_TOKEN_TEACHER: mintToken({ backendCopy, userId: fixture.ids.users.teacher, role: "teacher", email: fixture.ids.userEmails.teacher, secret: jwtSecret }),
    };

    // A long single Edge session can accumulate renderer pressure. Each pass
    // uses fresh browser sessions over the same backend/frontend/database; the
    // accepted groups and the C4 supplementary group each get a fresh profile.
    const groups = process.env.P2H_SCENARIOS
      ? [process.env.P2H_SCENARIOS]
      : phase === "smoke"
      ? ["S4,S9,A1"]
      : [
          "S1,S2,S3,S4,S5,S6,S7,S8,S9",
          "S10,A1,A2",
          SUPPLEMENTARY_SCENARIO_IDS.join(","),
        ];

    const sessions = [];
    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index];
      const sessionCdpPort = await freePort();
      const sessionProfile = fs.mkdtempSync(path.join(os.tmpdir(), "p2h-edge-"));
      const edge = startProcess(
        EDGE,
        [
          "--headless=new",
          "--disable-gpu",
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-background-networking",
          "--disable-sync",
          "--metrics-recording-only",
          `--remote-debugging-port=${sessionCdpPort}`,
          `--user-data-dir=${sessionProfile}`,
          "about:blank",
        ],
        { cwd: root, env: baseEnv(), logPath: path.join(root, `edge-${runKey}-${index}.log`) }
      );
      try {
        await waitForHttp(`http://127.0.0.1:${sessionCdpPort}/json/version`, 30000, "edge CDP");
        const version = await fetch(`http://127.0.0.1:${sessionCdpPort}/json/version`).then((r) => r.json());
        summary.stages[`browser-${runKey}-${index}`] = {
          ok: true,
          browser: version.Browser,
          group,
          apiPort,
          frontPort,
          cdpPort: sessionCdpPort,
        };
        const out = path.join(root, `browser-${runKey}-${index}.json`);
        const result = await runCommand(process.execPath, [HARNESS], {
          cwd: root,
          env: {
            ...baseEnv(),
            P2H_FRONTEND_ORIGIN: `http://127.0.0.1:${frontPort}`,
            P2H_API_ORIGIN: proxyOrigin,
            P2H_FIXTURE: fixture.path,
            P2H_CDP_PORT: String(sessionCdpPort),
            P2H_EDGE: EDGE,
            P2H_OUT: out,
            P2H_DOWNLOAD_DIR: downloadDir,
            P2H_PROXY_CONTROL: proxyOrigin,
            P2H_PROXY_CONTROL_TOKEN: proxy.controlToken,
            P2H_MONGO_URI: tokenSource.uri,
            P2H_DB_NAME: fixture.dbName,
            P2H_BACKEND_DIR: backendCopy,
            P2H_PHASE: phase,
            P2H_SCENARIOS: group,
            NODE_OPTIONS: `--require ${GUARD}`,
            P2H_GUARD_LOG: path.join(root, `guard-harness-${runKey}-${index}.log`),
            P2H_GUARD_LABEL: `harness-${runKey}-${index}`,
            ...tokens,
          },
          timeoutMs: 1200000,
          logPath: path.join(root, `harness-${runKey}-${index}.log`),
        });
        const report = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : null;
        sessions.push({ group, code: result.code, report });
      } finally {
        await stopProcess(edge, "edge");
        try {
          fs.rmSync(sessionProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
        } catch {}
      }
    }

    const fullPass = phase === "all" && !process.env.P2H_SCENARIOS;
    const allScenarios = sessions.flatMap((s) => (s.report && s.report.scenarios) || []);
    const scenarios = allScenarios.filter((s) => s.status !== "NOT RUN");
    const expectedIds = process.env.P2H_SCENARIOS
      ? process.env.P2H_SCENARIOS.split(",")
      : fullPass
      ? [...MANDATORY_SCENARIO_IDS]
      : [...ACCEPTED_SCENARIO_IDS];
    const executedIds = new Set(scenarios.map((s) => s.id));
    const notRun = expectedIds.filter((id) => !executedIds.has(id)).length;
    const runtime = sessions.reduce(
      (acc, s) => {
        const r = (s.report && s.report.runtime) || {};
        acc.pageErrors.push(...(r.pageErrors || []));
        acc.consoleErrors.push(...(r.consoleErrors || []));
        acc.blockedExternal.push(...(r.blockedExternal || []));
        acc.optimizedImages.push(...(r.optimizedImages || []));
        acc.fontsBlocked += r.fontsBlocked || 0;
        return acc;
      },
      { pageErrors: [], consoleErrors: [], blockedExternal: [], optimizedImages: [], fontsBlocked: 0 }
    );
    const executed = scenarios.filter((s) => s.status !== "NOT RUN");
    const failed = executed.filter((s) => s.status !== "PASS");
    const coverage = summariseBrowserReport({
      scenarios: executed,
      expectedIds,
      enforceAcceptedBaseline: fullPass,
    });
    const report = {
      ok: failed.length === 0 && executed.length > 0 && (!fullPass || coverage.ok),
      phase,
      frontendOrigin: `http://localhost:${frontPort}`,
      apiOrigin: proxyOrigin,
      fixtureFingerprint: fixture.fingerprint,
      executed: executed.length,
      passed: executed.length - failed.length,
      failed: failed.length,
      notRun,
      acceptedScenarios: coverage.acceptedScenarios,
      acceptedChecks: coverage.acceptedChecks,
      supplementaryScenarios: coverage.supplementaryScenarios,
      supplementaryChecks: coverage.supplementaryChecks,
      coverageFailures: coverage.failures,
      sessions: sessions.map((s) => ({ group: s.group, code: s.code, ok: s.report && s.report.ok })),
      runtime,
      scenarios,
    };
    return { code: report.ok ? 0 : 1, report, out: null, downloadDir };
  } finally {
    await stopProcess(frontend, "frontend");
    await stopProcess(backend, "backend");
  }
}

/* ------------------------------------------------------------------ */
/* Services                                                             */
/* ------------------------------------------------------------------ */

async function runServices({ root, backendCopy, frontendCopy, uri, frontendOrigin, outName = "services" }) {
  const out = path.join(root, `${outName}.json`);
  const args = [
    SERVICES,
    "--backend",
    backendCopy,
    "--mode",
    "all",
    "--mongo-uri",
    uri,
    "--frontend-dir",
    frontendCopy,
    "--out",
    out,
  ];
  if (frontendOrigin) args.push("--frontend-origin", frontendOrigin);
  const result = await runCommand(process.execPath, args, {
    cwd: root,
    env: { ...baseEnv(), JWT_SECRET: crypto.randomBytes(32).toString("hex") },
    timeoutMs: 600000,
    logPath: path.join(root, `${outName}.log`),
  });
  const report = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : null;
  return { code: result.code, report };
}

/* ------------------------------------------------------------------ */
/* Stage accounting and executable acceptance stages                    */
/* ------------------------------------------------------------------ */

const ALL_STAGE_IDS = Object.freeze([
  "syntax",
  "proxy-self-test",
  "copies",
  "install",
  "hosted-copy",
  "build-local",
  "hosted-build",
  "typecheck",
  "lint",
  "mongo",
  "fixture",
  "frontend-suites",
  "frontend-suites-serial",
  "backend-suites",
  "services-optimizer",
  "browser",
  "p1-admin",
  "artifact-integrity",
]);

function parseTap(logPath) {
  const text = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
  const last = (label) => {
    const matches = [...text.matchAll(new RegExp(`^# ${label} (\\d+)$`, "gm"))];
    return matches.length ? Number(matches[matches.length - 1][1]) : null;
  };
  return { tests: last("tests"), pass: last("pass"), fail: last("fail"), skipped: last("skipped"), cancelled: last("cancelled") };
}

/**
 * Execute a declared stage list. Every stage is recorded, including when an
 * earlier required stage fails; a required failure stops the sequence and
 * becomes the exit code. Optional stages are recorded but never change it.
 */
async function runStages(stages) {
  const results = [];
  let exitCode = 0;
  for (const stage of stages) {
    const started = Date.now();
    let row;
    try {
      const outcome = await stage.run();
      const ok = outcome ? outcome.ok !== false : true;
      row = {
        id: stage.id,
        ok,
        required: stage.required !== false,
        exit: outcome && Number.isInteger(outcome.exit) ? outcome.exit : ok ? 0 : 1,
        durationMs: Date.now() - started,
        detail: outcome && outcome.detail !== undefined ? outcome.detail : null,
      };
    } catch (error) {
      row = {
        id: stage.id,
        ok: false,
        required: stage.required !== false,
        exit: stage.exitCode || 14,
        durationMs: Date.now() - started,
        detail: error && error.message ? error.message : String(error),
      };
    }
    results.push(row);
    summary.stages[row.id] = {
      ok: row.ok,
      required: row.required,
      exit: row.exit,
      durationMs: row.durationMs,
      detail: row.detail,
    };
    const label = row.ok ? "PASS" : row.required ? "FAIL" : "WARN";
    log(`[stage] ${label} ${row.id} (exit ${row.exit}, ${Math.round(row.durationMs / 1000)}s)`);
    if (!row.ok && row.required) {
      exitCode = stage.exitCode || row.exit || 14;
      break;
    }
  }
  return { ok: exitCode === 0, exitCode, results };
}

function combineExit(stageResult, cleanupOk) {
  if (!cleanupOk) return 20;
  return stageResult.exitCode;
}

/* ------------------------------------------------------------------ */
/* C4 supplementary verification validators (pure / self-testable)     */
/* ------------------------------------------------------------------ */

function normalisePdfText(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

function decodePdfLiteral(raw) {
  const body = String(raw).slice(1, -1);
  return body.replace(/\\([nrtbf()\\]|[0-7]{1,3}|\r?\n|\r)/g, (_match, code) => {
    switch (code) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case "b":
        return "\b";
      case "f":
        return "\f";
      case "(":
        return "(";
      case ")":
        return ")";
      case "\\":
        return "\\";
      case "\n":
      case "\r":
      case "\r\n":
        return "";
      default:
        return String.fromCharCode(parseInt(code, 8) & 0xff);
    }
  });
}

function extractPdfStringLiterals(source) {
  const text = String(source || "");
  const out = [];
  const literal = /\((?:\\.|\r?\n|[^\\()])*\)/g;
  for (const match of text.matchAll(literal)) {
    const decoded = decodePdfLiteral(match[0]);
    if (decoded && /[\x20-\x7e]/.test(decoded)) out.push(decoded);
  }
  const hex = /<([0-9A-Fa-f\s]{4,})>/g;
  for (const match of text.matchAll(hex)) {
    const cleaned = match[1].replace(/\s+/g, "");
    if (cleaned.length % 2 !== 0) continue;
    let decoded = "";
    for (let i = 0; i < cleaned.length; i += 2) {
      const byte = parseInt(cleaned.slice(i, i + 2), 16);
      if (byte >= 0x20 && byte <= 0x7e) decoded += String.fromCharCode(byte);
    }
    if (decoded.length >= 2) out.push(decoded);
  }
  return out;
}

function paethPredictor(left, up, upLeft) {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

function applyPngPredictor(data, columns, colors, bitsPerComponent = 8) {
  const bpp = Math.max(1, Math.ceil((colors * bitsPerComponent) / 8));
  const rowBytes = Math.ceil((columns * colors * bitsPerComponent) / 8);
  if (!columns || rowBytes <= 0) return null;
  if (data.length % (rowBytes + 1) !== 0) return null;
  const rows = data.length / (rowBytes + 1);
  const out = Buffer.alloc(rows * rowBytes);
  let previous = Buffer.alloc(rowBytes);
  for (let row = 0; row < rows; row += 1) {
    const filter = data[row * (rowBytes + 1)];
    const source = data.subarray(row * (rowBytes + 1) + 1, (row + 1) * (rowBytes + 1));
    const current = out.subarray(row * rowBytes, (row + 1) * rowBytes);
    for (let i = 0; i < rowBytes; i += 1) {
      const left = i >= bpp ? current[i - bpp] : 0;
      const up = previous[i];
      const upLeft = i >= bpp ? previous[i - bpp] : 0;
      let value = source[i];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += Math.floor((left + up) / 2);
      else if (filter === 4) value += paethPredictor(left, up, upLeft);
      current[i] = value & 0xff;
    }
    previous = current;
  }
  return out;
}

/**
 * Minimal dependency-free PDF inspector: validates structure, counts pages,
 * extracts literal/Flate content text and measures embedded raster (image)
 * non-white coverage. It is intentionally targeted at jsPDF/html2canvas output
 * and never claims OCR/text extraction for rasterized pages.
 */
function parsePdfInfo(buffer, { includePixels = false } = {}) {
  const latin = buffer.toString("latin1");
  const magic = buffer.slice(0, 5).toString("latin1") === "%PDF-";
  const eof = /%%EOF\s*$/.test(latin.trim());
  const pageMatches = latin.match(/\/Type\s*\/Page\b(?!s)/g) || [];
  const pages = pageMatches.length;
  const textParts = [];
  const images = [];
  const rasterImages = [];

  const objRe = /(\d+)\s+(\d+)\s+obj\b/g;
  let cursor = 0;
  let guard = 0;
  while (cursor < latin.length && guard < 50000) {
    guard += 1;
    objRe.lastIndex = cursor;
    const header = objRe.exec(latin);
    if (!header) break;
    const dictStart = header.index + header[0].length;
    const streamPos = latin.indexOf("stream", dictStart);
    let endobjPos = latin.indexOf("endobj", dictStart);
    if (endobjPos === -1) endobjPos = latin.length;
    let dictEnd = endobjPos;
    let rawStream = null;
    let hasStream = false;
    if (streamPos !== -1 && streamPos < endobjPos) {
      const dict = latin.slice(dictStart, streamPos);
      let streamStart = streamPos + 6;
      if (latin[streamStart] === "\r") streamStart += 1;
      if (latin[streamStart] === "\n") streamStart += 1;
      const lenMatch = /\/Length\s+(\d+)\b(?!\s+\d+\s+R)/.exec(dict);
      let streamEnd;
      if (lenMatch) streamEnd = streamStart + Number(lenMatch[1]);
      else {
        streamEnd = latin.indexOf("endstream", streamStart);
        if (streamEnd === -1) streamEnd = endobjPos;
      }
      streamEnd = Math.max(streamStart, Math.min(streamEnd, buffer.length));
      rawStream = buffer.subarray(streamStart, streamEnd);
      hasStream = true;
      dictEnd = streamPos;
      const afterEnd = latin.indexOf("endobj", streamEnd);
      endobjPos = afterEnd === -1 ? latin.length : afterEnd;
    }
    const dict = latin.slice(dictStart, dictEnd);
    const isImage = /\/Subtype\s*\/Image\b/.test(dict);
    const isFlate = /\/Filter\s*[^\n]*FlateDecode/i.test(dict);
    const isUnsupportedImageFilter = /\/Filter\s*[^\n]*(?:DCTDecode|JPXDecode|CCITTFaxDecode|LZWDecode|RunLengthDecode)/i.test(
      dict
    );
    let decoded = null;
    if (hasStream && isFlate) {
      try {
        decoded = zlib.inflateSync(rawStream);
      } catch {
        try {
          decoded = zlib.inflateSync(rawStream.subarray(0, Math.max(0, rawStream.length - 1)));
        } catch {
          decoded = null;
        }
      }
    } else if (hasStream && !isImage && !isUnsupportedImageFilter) {
      decoded = rawStream;
    }
    if (isImage) {
      const width = Number((/\/Width\s+(\d+)/.exec(dict) || [])[1] || 0);
      const height = Number((/\/Height\s+(\d+)/.exec(dict) || [])[1] || 0);
      const bits = Number((/\/BitsPerComponent\s+(\d+)/.exec(dict) || [])[1] || 8);
      let channels = null;
      if (/\/ColorSpace\s*\/DeviceGray/.test(dict)) channels = 1;
      else if (/\/ColorSpace\s*\/DeviceCMYK/.test(dict)) channels = 4;
      else if (/\/ColorSpace\s*\/(?:DeviceRGB|ICCBased)/.test(dict)) channels = 3;
      let nonWhiteFraction = null;
      let decodedBytes = null;
      if (decoded && width > 0 && height > 0) {
        const parms = /\/DecodeParms\s*<<([^>]*)>>/.exec(dict);
        if (parms && /\/Predictor\s+(\d+)/.test(parms[1])) {
          const predictor = Number((/\/Predictor\s+(\d+)/.exec(parms[1]) || [])[1] || 1);
          const colors = Number((/\/Colors\s+(\d+)/.exec(parms[1]) || [])[1] || channels || 3);
          const columns = Number((/\/Columns\s+(\d+)/.exec(parms[1]) || [])[1] || width);
          const parmBits = Number((/\/BitsPerComponent\s+(\d+)/.exec(parms[1]) || [])[1] || bits);
          if (predictor >= 10 && predictor <= 15) {
            const predicted = applyPngPredictor(decoded, columns, colors, parmBits);
            if (predicted) decoded = predicted;
          }
        }
      }
      if (decoded && width > 0 && height > 0 && bits === 8) {
        decodedBytes = decoded.length;
        const candidates = channels ? [channels] : [3, 4, 1];
        for (const candidate of candidates) {
          if (decoded.length < width * height * candidate) continue;
          channels = candidate;
          break;
        }
        if (channels && decoded.length >= width * height * channels) {
          const total = width * height;
          let nonWhite = 0;
          for (let pixel = 0; pixel < total; pixel += 1) {
            const offset = pixel * channels;
            let ink = false;
            if (channels === 1) ink = decoded[offset] < 245;
            else if (channels === 3) {
              ink =
                decoded[offset] < 245 ||
                decoded[offset + 1] < 245 ||
                decoded[offset + 2] < 245;
            } else {
              ink =
                decoded[offset] < 245 ||
                decoded[offset + 1] < 245 ||
                decoded[offset + 2] < 245 ||
                decoded[offset + 3] < 245;
            }
            if (ink) nonWhite += 1;
          }
          nonWhiteFraction = nonWhite / total;
          if (includePixels) {
            rasterImages.push({
              width,
              height,
              channels,
              data: Buffer.from(decoded.subarray(0, total * channels)),
            });
          }
        }
      }
      images.push({
        width,
        height,
        bits,
        filter: (/\/(?:Filter)\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/.exec(dict) || [])[1] || null,
        streamBytes: rawStream ? rawStream.length : 0,
        decodedBytes,
        nonWhiteFraction,
      });
    } else if (decoded && decoded.length > 0 && decoded.length < 8 * 1024 * 1024) {
      const strings = extractPdfStringLiterals(decoded.toString("latin1"));
      if (strings.length) textParts.push(...strings);
    }
    cursor = endobjPos === -1 ? latin.length : endobjPos + 6;
  }

  const imageFractions = images
    .map((image) => image.nonWhiteFraction)
    .filter((value) => typeof value === "number");
  return {
    bytes: buffer.length,
    magic,
    eof,
    pages,
    text: normalisePdfText(textParts.join(" ")),
    images: images.length,
    imageDetails: images,
    imageMaxNonWhiteFraction: imageFractions.length ? Math.max(...imageFractions) : null,
    ...(includePixels ? { rasterImages } : {}),
  };
}

function analyzePdfFile(file) {
  return parsePdfInfo(fs.readFileSync(file));
}

function analyzePdfFileWithRasters(file) {
  return parsePdfInfo(fs.readFileSync(file), { includePixels: true });
}

/**
 * Minimal dependency-free PNG decoder for Chromium/CDP screenshots (8-bit,
 * non-interlaced RGB/RGBA/gray). Used only by the raster correspondence
 * verification; no OCR or text extraction is claimed for raster PDF pages.
 */
function decodePng(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) throw new Error("invalid PNG buffer");
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buffer.subarray(0, 8).equals(signature)) throw new Error("invalid PNG signature");
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idats = [];
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("latin1", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buffer.length) break;
    if (type === "IHDR") {
      width = buffer.readUInt32BE(dataStart);
      height = buffer.readUInt32BE(dataStart + 4);
      bitDepth = buffer[dataStart + 8];
      colorType = buffer[dataStart + 9];
      interlace = buffer[dataStart + 12];
    } else if (type === "IDAT") {
      idats.push(buffer.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }
  if (!width || !height) throw new Error("PNG missing dimensions");
  if (bitDepth !== 8 || interlace !== 0) throw new Error(`unsupported PNG format (${bitDepth}/${interlace})`);
  const channelsByType = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const channels = channelsByType[colorType];
  if (!channels) throw new Error(`unsupported PNG colour type ${colorType}`);
  const inflated = zlib.inflateSync(Buffer.concat(idats));
  const data = applyPngPredictor(inflated, width, channels, 8);
  if (!data) throw new Error("PNG predictor decode failed");
  return { width, height, channels, data };
}

/** Downsample an 8-bit raster image into a coarse luminance grid. */
function rasterToLumaGrid(image, columns = 64, rows = 90) {
  const { width, height, channels, data } = image || {};
  if (!width || !height || !channels || !data) return null;
  const grid = new Array(columns * rows).fill(0);
  const counts = new Array(columns * rows).fill(0);
  for (let y = 0; y < height; y += 1) {
    const gy = Math.min(rows - 1, Math.floor((y * rows) / height));
    for (let x = 0; x < width; x += 1) {
      const gx = Math.min(columns - 1, Math.floor((x * columns) / width));
      const offset = (y * width + x) * channels;
      let luma;
      if (channels <= 2) luma = data[offset];
      else luma = 0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2];
      const index = gy * columns + gx;
      grid[index] += luma;
      counts[index] += 1;
    }
  }
  return grid.map((sum, index) => (counts[index] ? sum / counts[index] : 255));
}

/** Zero-mean normalised correlation between two equal-length luma grids. */
function lumaGridCorrelation(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return null;
  const n = a.length;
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
 * Compare downloaded raster PDF pages with rendered DOM reference grids.
 * `wrong` (optional) are rendered pages for a different schedule; the match
 * must both correlate with the expected source and discriminate the wrong one.
 */
function evaluateRasterCorrespondence({
  actual = [],
  expected = [],
  wrong = null,
  minCorrelation = 0.8,
  minMargin = 0.02,
} = {}) {
  const failures = [];
  if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length === 0) {
    failures.push("no raster pages to compare");
  } else if (actual.length !== expected.length) {
    failures.push(`raster page count ${actual.length} != ${expected.length}`);
  } else {
    actual.forEach((grid, index) => {
      const correlation = lumaGridCorrelation(grid, expected[index]);
      if (typeof correlation !== "number" || !Number.isFinite(correlation) || correlation < minCorrelation) {
        failures.push(`page ${index + 1} correlation ${correlation} < ${minCorrelation}`);
      }
      if (Array.isArray(wrong) && wrong[index]) {
        const wrongCorrelation = lumaGridCorrelation(grid, wrong[index]);
        if (
          typeof wrongCorrelation === "number" &&
          typeof correlation === "number" &&
          correlation - wrongCorrelation < minMargin
        ) {
          failures.push(
            `page ${index + 1} does not discriminate expected (${correlation}) from wrong (${wrongCorrelation})`
          );
        }
      }
    });
  }
  return { ok: failures.length === 0, failures };
}

function evaluatePdfExpectations(info, expectations = {}) {
  const failures = [];
  const report = info || {};
  if (!report.magic) failures.push("missing %PDF- magic");
  if (!report.eof) failures.push("missing %%EOF");
  if (!(Number(report.bytes) > (expectations.minBytes || 0))) {
    failures.push(`bytes ${report.bytes} <= ${expectations.minBytes || 0}`);
  }
  if (!(Number(report.pages) >= (expectations.minPages || 1))) {
    failures.push(`pages ${report.pages} < ${expectations.minPages || 1}`);
  }
  const text = normalisePdfText(report.text).toLowerCase();
  if (expectations.requireExtractableText && !text) failures.push("no extractable PDF text");
  for (const expected of expectations.expectedTexts || []) {
    if (!text.includes(normalisePdfText(expected).toLowerCase())) {
      failures.push(`missing expected text "${expected}"`);
    }
  }
  for (const forbidden of expectations.forbiddenTexts || []) {
    if (text.includes(normalisePdfText(forbidden).toLowerCase())) {
      failures.push(`unauthorised text "${forbidden}"`);
    }
  }
  if (expectations.minImages !== undefined && !(Number(report.images) >= expectations.minImages)) {
    failures.push(`images ${report.images} < ${expectations.minImages}`);
  }
  if (expectations.minNonWhiteFraction !== undefined) {
    const fraction = report.imageMaxNonWhiteFraction;
    if (typeof fraction !== "number" || fraction < expectations.minNonWhiteFraction) {
      failures.push(
        `raster non-white coverage ${fraction} < ${expectations.minNonWhiteFraction}`
      );
    }
  }
  if (expectations.minEveryImageNonWhiteFraction !== undefined) {
    const details = Array.isArray(report.imageDetails) ? report.imageDetails : [];
    if (details.length === 0) failures.push("no embedded raster image to verify");
    details.forEach((image, index) => {
      const fraction = image && image.nonWhiteFraction;
      if (
        typeof fraction !== "number" ||
        fraction < expectations.minEveryImageNonWhiteFraction
      ) {
        failures.push(
          `raster image ${index + 1} non-white coverage ${fraction} < ${expectations.minEveryImageNonWhiteFraction}`
        );
      }
    });
  }
  return { ok: failures.length === 0, failures };
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function evaluateBusinessInvariants({
  before,
  after,
  changedBookingIds = [],
  changedSlots = [],
  allowedActivityUserIds = [],
} = {}) {
  const failures = [];
  if (!before || !after) {
    return { ok: false, failures: ["before/after snapshot missing"] };
  }
  const changedBookings = new Set(changedBookingIds);
  const allowedActivity = new Set(allowedActivityUserIds);
  const beforeBookingIds = Object.keys(before.bookings || {}).sort();
  const afterBookingIds = Object.keys(after.bookings || {}).sort();
  if (canonicalJson(beforeBookingIds) !== canonicalJson(afterBookingIds)) {
    failures.push("booking document set changed");
  }
  for (const id of beforeBookingIds) {
    const b = before.bookings[id];
    const a = after.bookings[id];
    if (!a) continue;
    const same = canonicalJson(b) === canonicalJson(a);
    if (!changedBookings.has(id) && !same) {
      failures.push(`unrelated booking changed: ${id}`);
    }
    if (changedBookings.has(id) && same) {
      failures.push(`expected changed booking did not change: ${id}`);
    }
  }

  const beforeScheduleIds = Object.keys(before.schedules || {}).sort();
  const afterScheduleIds = Object.keys(after.schedules || {}).sort();
  if (canonicalJson(beforeScheduleIds) !== canonicalJson(afterScheduleIds)) {
    failures.push("schedule document set changed");
  }
  const slotSpecs = new Map(
    changedSlots.map((slot) => [`${slot.scheduleId}:${slot.slotId}`, slot])
  );
  for (const scheduleId of beforeScheduleIds) {
    const b = before.schedules[scheduleId];
    const a = after.schedules[scheduleId];
    if (!a) continue;
    if (b.status !== a.status || b.startDate !== a.startDate) {
      failures.push(`schedule metadata changed: ${scheduleId}`);
    }
    const bSeats = b.seats || {};
    const aSeats = a.seats || {};
    const slotIds = [...new Set([...Object.keys(bSeats), ...Object.keys(aSeats)])].sort();
    for (const slotId of slotIds) {
      const key = `${scheduleId}:${slotId}`;
      const spec = slotSpecs.get(key);
      if (!spec) {
        if (bSeats[slotId] !== aSeats[slotId]) {
          failures.push(`unexpected seat change: ${key} ${bSeats[slotId]} -> ${aSeats[slotId]}`);
        }
      } else {
        if (spec.from !== undefined && bSeats[slotId] !== spec.from) {
          failures.push(`slot baseline mismatch: ${key} expected ${spec.from}, got ${bSeats[slotId]}`);
        }
        if (spec.to !== undefined && aSeats[slotId] !== spec.to) {
          failures.push(`slot result mismatch: ${key} expected ${spec.to}, got ${aSeats[slotId]}`);
        }
        slotSpecs.delete(key);
      }
    }
  }
  for (const leftover of slotSpecs.keys()) {
    failures.push(`expected changed slot absent: ${leftover}`);
  }

  const beforeUserIds = Object.keys(before.users || {}).sort();
  const afterUserIds = Object.keys(after.users || {}).sort();
  if (canonicalJson(beforeUserIds) !== canonicalJson(afterUserIds)) {
    failures.push("user document set changed");
  }
  for (const id of beforeUserIds) {
    if (canonicalJson(before.users[id]) !== canonicalJson(after.users[id])) {
      failures.push(`unrelated user business state changed: ${id}`);
    }
  }
  const beforeActivity = before.activity || {};
  const afterActivity = after.activity || {};
  const activityIds = [...new Set([...Object.keys(beforeActivity), ...Object.keys(afterActivity)])].sort();
  for (const id of activityIds) {
    if (allowedActivity.has(id)) continue;
    if (beforeActivity[id] !== afterActivity[id]) {
      failures.push(`unrelated user activity changed: ${id}`);
    }
  }
  return { ok: failures.length === 0, failures };
}

function validateIdempotencyEvidence({ attempts, committedMutations, expected = {} } = {}) {
  const failures = [];
  const rows = Array.isArray(attempts) ? attempts : [];
  if (rows.length < (expected.attemptsMin || 1)) {
    failures.push(`attempts ${rows.length} < ${expected.attemptsMin || 1}`);
  }
  const patches = rows.filter((row) => row && row.method === "PATCH");
  if (patches.length === 0) failures.push("no PATCH attempts in ledger");
  const keyHashes = [...new Set(patches.map((row) => row.idempotencyKeyHash).filter(Boolean))];
  const bodyHashes = [...new Set(patches.map((row) => row.bodySha256).filter(Boolean))];
  for (const row of patches) {
    if (!row.idempotencyKeyHash) failures.push(`PATCH seq ${row.seq} missing hashed operation key`);
    if (!row.bodySha256) failures.push(`PATCH seq ${row.seq} missing payload hash`);
  }
  if (expected.sameKey !== false && keyHashes.length !== 1) {
    failures.push(`operation key hashes not uniform: ${keyHashes.length}`);
  }
  if (expected.sameBody !== false && bodyHashes.length !== 1) {
    failures.push(`payload hashes not uniform: ${bodyHashes.length}`);
  }
  if (expected.keyHash && !keyHashes.includes(expected.keyHash)) {
    failures.push(`expected key hash ${expected.keyHash} missing`);
  }
  if (expected.differentFromKeyHash && keyHashes.includes(expected.differentFromKeyHash)) {
    failures.push(`operation reused previous key ${expected.differentFromKeyHash}`);
  }
  if (expected.distinctKeyHashes !== undefined && keyHashes.length < expected.distinctKeyHashes) {
    failures.push(`distinct key hashes ${keyHashes.length} < ${expected.distinctKeyHashes}`);
  }
  if (expected.committedMutations !== undefined && committedMutations !== expected.committedMutations) {
    failures.push(
      `committed mutations ${committedMutations} != ${expected.committedMutations}`
    );
  }
  return {
    ok: failures.length === 0,
    failures,
    summary: {
      attempts: rows.length,
      patches: patches.length,
      keyHashes,
      bodyHashes,
      committedMutations: committedMutations === undefined ? null : committedMutations,
    },
  };
}

function validateChartMapping(extracted, expected = {}) {
  const failures = [];
  const candidates = Array.isArray(extracted)
    ? extracted.filter((entry) => entry && Array.isArray(entry.labels) && Array.isArray(entry.datasets))
    : [];
  if (!candidates.length) {
    return { ok: false, failures: ["no chart data metadata extracted"], matched: null };
  }
  let matched = null;
  for (const candidate of candidates) {
    if (canonicalJson(candidate.labels) !== canonicalJson(expected.labels || [])) continue;
    const dataset = candidate.datasets[0];
    if (!dataset) {
      failures.push("chart has no dataset");
      continue;
    }
    const datasetFailures = [];
    if (canonicalJson(dataset.data) !== canonicalJson(expected.data || [])) {
      datasetFailures.push(
        `chart data ${canonicalJson(dataset.data)} != ${canonicalJson(expected.data || [])}`
      );
    }
    if (expected.label !== undefined && dataset.label !== expected.label) {
      datasetFailures.push(`chart label ${dataset.label} != ${expected.label}`);
    }
    if (expected.backgroundColor !== undefined) {
      if (canonicalJson(dataset.backgroundColor) !== canonicalJson(expected.backgroundColor)) {
        datasetFailures.push("chart colours do not match expected palette");
      }
    }
    if (!datasetFailures.length) {
      matched = candidate;
      return { ok: true, failures: [], matched };
    }
    failures.push(...datasetFailures);
  }
  if (!matched) {
    const foundLabels = candidates.map((candidate) => candidate.labels).slice(0, 3);
    failures.unshift(`chart labels ${canonicalJson(foundLabels)} != ${canonicalJson(expected.labels || [])}`);
  }
  return { ok: false, failures: [...new Set(failures)], matched: null };
}

function summariseBrowserReport({ scenarios, expectedIds = MANDATORY_SCENARIO_IDS, enforceAcceptedBaseline = true } = {}) {
  const failures = [];
  const executed = (Array.isArray(scenarios) ? scenarios : []).filter(
    (scenario) => scenario && scenario.status !== "NOT RUN"
  );
  const byId = new Map();
  for (const scenario of executed) {
    if (!byId.has(scenario.id)) byId.set(scenario.id, scenario);
  }
  for (const id of expectedIds) {
    const scenario = byId.get(id);
    if (!scenario) failures.push(`missing mandatory scenario ${id}`);
    else if (scenario.status !== "PASS") failures.push(`scenario ${id} status ${scenario.status}`);
  }
  const acceptedIds = new Set(ACCEPTED_SCENARIO_IDS);
  const supplementaryIds = new Set(SUPPLEMENTARY_SCENARIO_IDS);
  let acceptedScenarios = 0;
  let acceptedChecks = 0;
  let supplementaryScenarios = 0;
  let supplementaryChecks = 0;
  let unexpectedScenarios = 0;
  for (const scenario of executed) {
    const checks = Array.isArray(scenario.checks) ? scenario.checks.length : 0;
    if (acceptedIds.has(scenario.id)) {
      acceptedScenarios += 1;
      acceptedChecks += checks;
    } else if (supplementaryIds.has(scenario.id)) {
      supplementaryScenarios += 1;
      supplementaryChecks += checks;
    } else {
      unexpectedScenarios += 1;
    }
  }
  if (unexpectedScenarios > 0) failures.push(`unexpected scenarios ${unexpectedScenarios}`);
  if (enforceAcceptedBaseline) {
    if (acceptedScenarios !== ACCEPTED_SCENARIO_IDS.length) {
      failures.push(`accepted scenarios ${acceptedScenarios} != ${ACCEPTED_SCENARIO_IDS.length}`);
    }
    if (acceptedChecks !== ACCEPTED_BROWSER_CHECKS) {
      failures.push(`accepted checks ${acceptedChecks} != ${ACCEPTED_BROWSER_CHECKS}`);
    }
  }
  return {
    ok: failures.length === 0,
    failures,
    acceptedScenarios,
    acceptedChecks,
    supplementaryScenarios,
    supplementaryChecks,
  };
}

function frontendSuiteList() {
  return listTracked(FRONTEND_ROOT, "tests").filter((f) => /^tests\/[^/]+\.test\.mjs$/.test(f));
}

function backendSuiteList() {
  return listTracked(BACKEND_DIR, "tests").filter((f) => /^tests\/(hotfix|p1)\/.*\.test\.js$/.test(f));
}

async function stageSyntax() {
  for (const file of ["fixture.cjs", "fault-proxy.cjs", "verify-p2h-browser.js", "verify-p2h-services.cjs", "run.cjs"]) {
    const result = spawnSync(process.execPath, ["--check", path.join(HERE, file)], { encoding: "utf8" });
    if (result.status !== 0) return { ok: false, exit: 11, detail: `syntax ${file}: ${result.stderr}` };
  }
  return { ok: true, detail: "5 files parsed" };
}

async function stageProxySelfTest(root) {
  const logPath = path.join(root, "proxy-self-test.log");
  const result = await runCommand(process.execPath, [PROXY, "--self-test"], { cwd: root, env: baseEnv(), logPath });
  if (result.code !== 0) return { ok: false, exit: 11, detail: `proxy self-test exit ${result.code}` };
  const text = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").trim() : "";
  let detail = "self-test exit 0";
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed.checks)) {
      detail = `${parsed.checks.filter((c) => c.ok).length}/${parsed.checks.length} proxy checks`;
    }
  } catch {
    /* non-JSON self-test output: the exit code is still the result */
  }
  return { ok: true, detail };
}

async function stageCopies(ctx) {
  ctx.frontendCopy = path.join(ctx.root, "frontend");
  ctx.backendCopy = path.join(ctx.root, "backend");
  const frontend = copyTrackedTree(FRONTEND_ROOT, ctx.frontendCopy, ["tests/integration/"]);
  const backend = copyTrackedTree(BACKEND_DIR, ctx.backendCopy);
  ctx.proxyPort = await freePort();
  return { ok: true, detail: `frontend ${frontend}, backend ${backend}, proxy port ${ctx.proxyPort}` };
}

async function stageInstall(ctx) {
  const backend = await npm(["ci", "--no-audit", "--no-fund"], ctx.backendCopy, path.join(ctx.root, "npm-backend.log"));
  if (backend.code !== 0) return { ok: false, exit: 11, detail: `backend npm ci exit ${backend.code}` };
  const frontend = await npm(["ci", "--no-audit", "--no-fund"], ctx.frontendCopy, path.join(ctx.root, "npm-frontend.log"));
  if (frontend.code !== 0) return { ok: false, exit: 11, detail: `frontend npm ci exit ${frontend.code}` };
  return { ok: true, detail: "backend and frontend dependency graphs installed" };
}

async function stageHostedCopy(ctx) {
  ctx.hostedCopy = path.join(ctx.root, "frontend-hosted");
  fs.cpSync(ctx.frontendCopy, ctx.hostedCopy, {
    recursive: true,
    force: true,
    filter: (src) => {
      const base = path.basename(src);
      return base !== ".next" && base !== ".cache";
    },
  });
  return { ok: true, detail: "isolated hosted copy including node_modules" };
}

async function stageBuildLocal(ctx) {
  const origin = `http://127.0.0.1:${ctx.proxyPort}`;
  const built = await buildFrontend({
    root: ctx.root,
    frontendCopy: ctx.frontendCopy,
    env: { NEXT_PUBLIC_API_BASE_URL: origin },
    logName: "build-local.log",
  });
  if (built.code !== 0) return { ok: false, exit: 11, detail: `local build exit ${built.code}` };
  const routes = parseBuildRoutes(built.logPath);
  const scan = countInBuild(path.join(ctx.frontendCopy, ".next"), origin);
  const syntheticLeak = countInBuild(path.join(ctx.frontendCopy, ".next"), "https://api.example.test");
  ctx.localBuild = { origin, routes, scan };
  if (scan.hits === 0) return { ok: false, exit: 11, detail: "loopback API origin absent from local build" };
  if (syntheticLeak.hits > 0) {
    return { ok: false, exit: 11, detail: "hosted synthetic origin leaked into the local build" };
  }
  return {
    ok: true,
    detail: `${routes.total} routes (${routes.staticCount} static, ${routes.dynamicCount} dynamic); origin in ${scan.files} files`,
  };
}

async function stageBuildHosted(ctx) {
  const origin = "https://api.example.test";
  const built = await buildFrontend({
    root: ctx.root,
    frontendCopy: ctx.hostedCopy,
    env: { NETLIFY: "true", NEXT_PUBLIC_API_BASE_URL: origin },
    logName: "build-hosted.log",
  });
  if (built.code !== 0) return { ok: false, exit: 11, detail: `hosted build exit ${built.code}` };
  const routes = parseBuildRoutes(built.logPath);
  const scan = countInBuild(path.join(ctx.hostedCopy, ".next"), origin);
  const hostedOrigin = verifyHostedBuild({ buildDir: path.join(ctx.hostedCopy, ".next"), origin });
  ctx.hostedBuild = { origin, routes, scan, hostedOrigin };
  if (scan.hits === 0) return { ok: false, exit: 11, detail: "synthetic HTTPS origin absent from hosted build" };
  if (!hostedOrigin.ok) return { ok: false, exit: 11, detail: hostedOrigin.detail };
  return { ok: true, detail: `${routes.total} routes; synthetic origin in ${scan.files} files; ${hostedOrigin.configResolvers} verified resolver(s); ${hostedOrigin.inert.length} inert fallback(s); 0 active loopback origins` };
}

async function stageTypecheck(ctx) {
  const tsc = path.join(ctx.frontendCopy, "node_modules", "typescript", "bin", "tsc");
  const result = await runCommand(process.execPath, [tsc, "--noEmit"], {
    cwd: ctx.frontendCopy,
    env: baseEnv(),
    timeoutMs: 600000,
    logPath: path.join(ctx.root, "tsc.log"),
  });
  return { ok: result.code === 0, exit: result.code, detail: `exit ${result.code}` };
}

async function stageLint(ctx) {
  const result = await npm(["run", "lint"], ctx.frontendCopy, path.join(ctx.root, "lint.log"));
  return { ok: result.code === 0, exit: result.code, detail: `exit ${result.code}` };
}

async function stageMongo(ctx) {
  ctx.mongo = await startMongo({ root: ctx.root, label: `main-${Date.now()}` });
  return {
    ok: true,
    detail: `disposable replica set on 127.0.0.1:${ctx.mongo.port} (MongoDB ${ctx.mongo.version})`,
  };
}

async function stageFixture(ctx) {
  ctx.fixtureA = await generateFixture({ root: ctx.root, runKey: "A", backendCopy: ctx.backendCopy, uri: ctx.mongo.uri });
  ctx.fixtureB = await generateFixture({ root: ctx.root, runKey: "B", backendCopy: ctx.backendCopy, uri: ctx.mongo.uri });
  const same = ctx.fixtureA.fingerprint === ctx.fixtureB.fingerprint;
  const checksA = ctx.fixtureA.checks.filter((c) => c.ok).length;
  const checksB = ctx.fixtureB.checks.filter((c) => c.ok).length;
  return {
    ok: same,
    exit: same ? 0 : 11,
    detail: same
      ? `${ctx.fixtureA.fingerprint.slice(0, 16)}.. ${checksA}/${ctx.fixtureA.checks.length} + ${checksB}/${ctx.fixtureB.checks.length}`
      : "fixture A/B fingerprints differ",
  };
}

async function stageFrontendSuites(ctx, serial) {
  const suites = frontendSuiteList();
  const args = ["--test", "--test-reporter=tap"];
  if (serial) args.push("--test-concurrency=1");
  args.push(...suites);
  const logPath = path.join(ctx.root, serial ? "frontend-suites-serial.log" : "frontend-suites.log");
  const result = await runCommand(process.execPath, args, {
    cwd: ctx.frontendCopy,
    env: { ...baseEnv(), NEXT_PUBLIC_API_BASE_URL: "http://127.0.0.1:4998" },
    timeoutMs: 1800000,
    logPath,
  });
  const tap = parseTap(logPath);
  const ok = result.code === 0 && tap.fail === 0 && (tap.pass || 0) > 0;
  return {
    ok,
    exit: result.code,
    detail: `${tap.pass}/${tap.tests} pass, ${tap.fail} fail (${suites.length} files${serial ? ", serial" : ""})`,
  };
}

async function stageBackendSuites(ctx) {
  const suites = backendSuiteList();
  const logPath = path.join(ctx.root, "backend-suites.log");
  const result = await runCommand(process.execPath, ["--test", "--test-reporter=tap", ...suites], {
    cwd: ctx.backendCopy,
    env: { ...baseEnv(), NODE_ENV: "test", HOTFIX_TEST_MONGODB_URI: ctx.mongo.uri },
    timeoutMs: 1800000,
    logPath,
  });
  const tap = parseTap(logPath);
  const ok = result.code === 0 && tap.fail === 0 && (tap.pass || 0) > 0;
  return { ok, exit: result.code, detail: `${tap.pass}/${tap.tests} pass, ${tap.fail} fail (${suites.length} files)` };
}

/**
 * Start the built frontend with the controlled synthetic image transport and
 * the committed outbound guard. The optimizer probe must never reach a real
 * external host; the stub answers only the nine approved URLs and delegates
 * everything else to the guard, which refuses it.
 */
async function startOptimizerFrontend({ root, frontendCopy }) {
  const port = await freePort();
  const stub = writeOptimizerStub(root);
  const child = startProcess(
    process.execPath,
    [path.join(frontendCopy, "node_modules", "next", "dist", "bin", "next"), "start", "-p", String(port), "-H", "127.0.0.1"],
    {
      cwd: frontendCopy,
      env: {
        ...baseEnv(),
        NODE_ENV: "production",
        NODE_OPTIONS: `--require ${GUARD} --require ${stub}`,
        P2H_GUARD_LOG: path.join(root, "guard-optimizer.log"),
        P2H_GUARD_LABEL: "optimizer",
        P2H_OPTIMIZER_ALLOWED: JSON.stringify(APPROVED_IMAGES),
      },
      logPath: path.join(root, "optimizer-frontend.log"),
    }
  );
  try {
    await waitForPort(port, 45000, "optimizer frontend");
    await waitForHttp(`http://127.0.0.1:${port}/`, 30000, "optimizer frontend HTTP", (r) => r.status < 500);
  } catch (error) {
    await stopProcess(child, "optimizer frontend");
    throw error;
  }
  return { child, origin: `http://127.0.0.1:${port}` };
}

async function stageServices(ctx) {
  const started = await startOptimizerFrontend({ root: ctx.root, frontendCopy: ctx.frontendCopy });
  ctx.optimizerFrontend = started.child;
  try {
    const services = await runServices({
      root: ctx.root,
      backendCopy: ctx.backendCopy,
      frontendCopy: ctx.frontendCopy,
      uri: ctx.mongo.uri,
      frontendOrigin: started.origin,
      outName: "services",
    });
    const report = services.report;
    if (!report) return { ok: false, exit: 13, detail: `services produced no report (exit ${services.code})` };
    const cors = report.checks.filter((c) => /^CORS /.test(c.name));
    const corsPassed = cors.filter((c) => c.ok).length;
    const nonCors = report.checks.filter((c) => !/^CORS /.test(c.name));
    const nonCorsPassed = nonCors.filter((c) => c.ok).length;
    const optimizer = report.checks.filter((c) => /^IMG /.test(c.name));
    const optimizerPassed = optimizer.filter((c) => c.ok).length;
    const ok =
      services.code === 0 &&
      report.failed === 0 &&
      nonCors.length === BASELINE_SERVICE_CHECKS &&
      nonCorsPassed === nonCors.length &&
      cors.length > 0 &&
      corsPassed === cors.length &&
      optimizer.length > 0 &&
      optimizerPassed === optimizer.length;
    return {
      ok,
      exit: ok ? 0 : services.code || 13,
      detail: `baseline ${nonCorsPassed}/${nonCors.length} preserved; CORS ${corsPassed}/${cors.length}; optimizer ${optimizerPassed}/${optimizer.length}`,
    };
  } finally {
    await stopProcess(started.child, "optimizer frontend");
    ctx.optimizerFrontend = null;
  }
}

async function stageBrowser(ctx, { smoke = false } = {}) {
  ctx.proxy = createFaultProxy({ upstreamOrigin: "http://127.0.0.1:1", listenPort: ctx.proxyPort, label: "p2h" });
  await ctx.proxy.listen();
  const proxyOrigin = `http://127.0.0.1:${ctx.proxyPort}`;
  const phase = smoke ? "smoke" : "all";
  const runs = smoke ? [["A", ctx.fixtureA]] : [["A", ctx.fixtureA], ["B", ctx.fixtureB]];
  const completed = [];
  for (const [key, fixture] of runs) {
    const result = await runBrowserOnce({
      root: ctx.root,
      runKey: key,
      backendCopy: ctx.backendCopy,
      frontendCopy: ctx.frontendCopy,
      fixture,
      proxyOrigin,
      proxy: ctx.proxy,
      tokenSource: { uri: ctx.mongo.uri },
      phase,
    });
    completed.push({ key, code: result.code, report: result.report });
    summary.runs.push({
      runKey: key,
      exit: result.code,
      report: result.report && {
        ok: result.report.ok,
        executed: result.report.executed,
        passed: result.report.passed,
        failed: result.report.failed,
        notRun: result.report.notRun,
        acceptedScenarios: result.report.acceptedScenarios,
        acceptedChecks: result.report.acceptedChecks,
        supplementaryScenarios: result.report.supplementaryScenarios,
        supplementaryChecks: result.report.supplementaryChecks,
        coverageFailures: result.report.coverageFailures,
      },
    });
    if (result.code !== 0) break;
  }
  const failed = completed.filter((r) => r.code !== 0);
  const detail = completed
    .map((r) =>
      r.report
        ? `${r.key} ${r.report.passed}/${r.report.executed} (accepted ${r.report.acceptedScenarios}/${r.report.acceptedChecks} checks; supplementary ${r.report.supplementaryScenarios}/${r.report.supplementaryChecks} checks)`
        : `${r.key} no report`
    )
    .join(", ");
  const ok = failed.length === 0 && completed.length === runs.length;
  const stageExit = ok ? 0 : 12;
  const result = { ok, exit: stageExit, detail };
  if (!ok) {
    const retained = writeFailureEvidence({
      mode: "browser",
      stageId: "browser",
      stageExit,
      detail,
      runs: completed,
      expectedRuns: runs.map(([key]) => key),
    });
    if (retained.ok) {
      summary.failureEvidence = retained.path;
      log(`failure evidence: ${retained.path}`);
    } else {
      summary.failureEvidence = null;
      logError(`failure evidence write failed: ${retained.error}`);
    }
  }
  return result;
}

async function stageP1(ctx) {
  const logPath = path.join(ctx.root, "p1-admin.log");
  const result = await runCommand(
    process.execPath,
    [path.join(FRONTEND_ROOT, "tests", "integration", "p1-admin-browser", "run.cjs")],
    { cwd: ctx.root, env: baseEnv(), timeoutMs: 45 * 60 * 1000, logPath }
  );
  if (!fs.existsSync(logPath)) return { ok: false, exit: 14, detail: `no P1 log (exit ${result.code})` };
  const text = fs.readFileSync(logPath, "utf8");
  let report = null;
  const marker = text.lastIndexOf('"startedAt"');
  if (marker >= 0) {
    const start = text.lastIndexOf("{", marker);
    try {
      report = JSON.parse(text.slice(start));
    } catch {
      report = null;
    }
  }
  const runs =
    report && Array.isArray(report.runs)
      ? report.runs.map((run) => (run.browser ? `${run.browser.passed}/${run.browser.total}` : "no-browser")).join(" + ")
      : "report unparsed";
  const ok = result.code === 0 && Boolean(report && report.ok === true && report.cleaned === true);
  return { ok, exit: result.code, detail: `exit ${result.code}; ${runs}; cleaned ${report ? report.cleaned : "unknown"}` };
}

async function stageIntegrity(ctx, gate) {
  const facts = collectGateFacts({ expectedRunnerSha: gate.runnerSha });
  const result = evaluateEntryGate(facts);
  if (!result.ok) {
    return {
      ok: false,
      exit: 14,
      detail: result.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join("; "),
    };
  }
  if (!result.finalAcceptance) {
    return { ok: false, exit: 14, detail: `repository is ${result.mode}, not a clean committed state` };
  }
  return {
    ok: true,
    detail: `${result.mode}; ${facts.trackedCount} tracked; runner ${facts.runnerSha.slice(0, 16)}… pinned`,
  };
}

async function runAcceptance({ root, gate }) {
  const ctx = { root, mongo: null, proxy: null, frontendCopy: null, backendCopy: null, hostedCopy: null };
  const stages = [
    { id: "syntax", exitCode: 11, run: () => stageSyntax() },
    { id: "proxy-self-test", exitCode: 11, run: () => stageProxySelfTest(root) },
    { id: "copies", exitCode: 11, run: () => stageCopies(ctx) },
    { id: "install", exitCode: 11, run: () => stageInstall(ctx) },
    { id: "hosted-copy", exitCode: 11, run: () => stageHostedCopy(ctx) },
    { id: "build-local", exitCode: 11, run: () => stageBuildLocal(ctx) },
    { id: "hosted-build", exitCode: 11, run: () => stageBuildHosted(ctx) },
    { id: "typecheck", exitCode: 14, run: () => stageTypecheck(ctx) },
    { id: "lint", exitCode: 14, run: () => stageLint(ctx) },
    { id: "mongo", exitCode: 11, run: () => stageMongo(ctx) },
    { id: "fixture", exitCode: 11, run: () => stageFixture(ctx) },
    { id: "frontend-suites", exitCode: 14, run: () => stageFrontendSuites(ctx, false) },
    { id: "frontend-suites-serial", exitCode: 14, run: () => stageFrontendSuites(ctx, true) },
    { id: "backend-suites", exitCode: 14, run: () => stageBackendSuites(ctx) },
    { id: "services-optimizer", exitCode: 13, run: () => stageServices(ctx) },
    { id: "browser", exitCode: 12, run: () => stageBrowser(ctx) },
    { id: "p1-admin", exitCode: 14, run: () => stageP1(ctx) },
    { id: "artifact-integrity", exitCode: 14, run: () => stageIntegrity(ctx, gate) },
  ];
  const ids = stages.map((stage) => stage.id);
  if (JSON.stringify(ids) !== JSON.stringify(ALL_STAGE_IDS)) {
    throw new Error(`acceptance stage manifest drift: ${ids.join(",")}`);
  }
  return { ctx, result: await runStages(stages) };
}

async function runStandardMode({ root, mode, reuse, args }) {
  const ctx = { root, mongo: null, proxy: null, frontendCopy: null, backendCopy: null };
  const stages = [
    { id: "syntax", exitCode: 11, run: () => stageSyntax() },
    { id: "proxy-self-test", exitCode: 11, run: () => stageProxySelfTest(root) },
  ];
  if (reuse) {
    ctx.frontendCopy = path.join(reuse, "frontend");
    ctx.backendCopy = path.join(reuse, "backend");
    ctx.proxyPort = Number(args["proxy-port"]);
    if (!ctx.proxyPort) throw new Error("--proxy-port is required with --reuse");
    if (!fs.existsSync(path.join(ctx.frontendCopy, "node_modules", "next"))) {
      throw new Error(`reused frontend has no installed next: ${ctx.frontendCopy}`);
    }
    summary.stages.copies = { ok: true, reused: true, frontend: ctx.frontendCopy, backend: ctx.backendCopy };
    summary.stages.install = { ok: true, reused: true };
    summary.stages.build = { ok: true, reused: true };
  } else {
    stages.push({ id: "copies", exitCode: 11, run: () => stageCopies(ctx) });
    stages.push({ id: "install", exitCode: 11, run: () => stageInstall(ctx) });
    stages.push({ id: "build-local", exitCode: 11, run: () => stageBuildLocal(ctx) });
  }
  stages.push({ id: "mongo", exitCode: 11, run: () => stageMongo(ctx) });
  stages.push({ id: "fixture", exitCode: 11, run: () => stageFixture(ctx) });
  stages.push({ id: "services-optimizer", exitCode: 13, run: () => stageServices(ctx) });
  if (mode === "browser") stages.push({ id: "browser", exitCode: 12, run: () => stageBrowser(ctx) });
  if (mode === "self-test") stages.push({ id: "browser-smoke", exitCode: 12, run: () => stageBrowser(ctx, { smoke: true }) });
  return { ctx, result: await runStages(stages) };
}

/* ------------------------------------------------------------------ */
/* Sanitized failure-evidence retention (P2-H-B-C6)                     */
/* ------------------------------------------------------------------ */

const FAILURE_EVIDENCE_SCHEMA = "p2h-failure-evidence-v1";
const SENSITIVE_KEY_RE = /^(?:authorization|cookie|cookies|set-cookie|token|accesstoken|refreshtoken|password|passwd|secret|header|headers|localstorage|sessionstorage)$/i;
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;

function redactFailureString(value) {
  let text = String(value == null ? "" : value);
  text = text.replace(JWT_RE, "[REDACTED_JWT]");
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi, "Bearer [REDACTED]");
  text = text.replace(
    /(password|passwd|secret|accessToken|token|cookie)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
    "$1=[REDACTED]"
  );
  return text.length > 12000 ? `${text.slice(0, 12000)}...[truncated]` : text;
}

function sanitizeFailureValue(value, key = "", depth = 0) {
  if (key && SENSITIVE_KEY_RE.test(key)) return "[REDACTED]";
  if (value == null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return redactFailureString(value);
  if (depth > 12) return "[MAX_DEPTH]";
  if (Array.isArray(value)) {
    const cap = 200;
    const out = value.slice(0, cap).map((entry) => sanitizeFailureValue(entry, "", depth + 1));
    if (value.length > cap) out.push(`[TRUNCATED ${value.length - cap} ITEMS]`);
    return out;
  }
  if (typeof value === "object") {
    const out = {};
    for (const [entryKey, entryValue] of Object.entries(value)) {
      if (entryKey === "screenshotPngBase64") continue;
      if (SENSITIVE_KEY_RE.test(entryKey)) {
        out[entryKey] = "[REDACTED]";
        continue;
      }
      out[entryKey] = sanitizeFailureValue(entryValue, entryKey, depth + 1);
    }
    return out;
  }
  return redactFailureString(value);
}

function sanitizeFailureScenario(scenario, context) {
  const checks = Array.isArray(scenario.checks) ? scenario.checks : [];
  const evidence = sanitizeFailureValue(scenario.evidence || {});
  const rawDiag = scenario.evidence && scenario.evidence.failureDiagnostic;
  if (
    rawDiag &&
    typeof rawDiag.screenshotPngBase64 === "string" &&
    rawDiag.screenshotPngBase64.length >= 32 &&
    /^[A-Za-z0-9+/=]+$/.test(rawDiag.screenshotPngBase64)
  ) {
    const safeId = String(scenario.id || "scenario").replace(/[^A-Za-z0-9_-]/g, "_");
    const file = `${context.prefix}-${context.runKey}-${safeId}.png`;
    context.screenshots.push({ file, data: rawDiag.screenshotPngBase64, runKey: context.runKey, scenario: scenario.id });
    if (evidence.failureDiagnostic && typeof evidence.failureDiagnostic === "object") {
      evidence.failureDiagnostic.screenshotFile = file;
    }
  }
  return {
    id: scenario.id,
    name: scenario.name,
    status: scenario.status,
    failedStep: scenario.failedStep ? redactFailureString(scenario.failedStep) : null,
    error: scenario.error ? redactFailureString(scenario.error) : null,
    errorStack: scenario.errorStack ? redactFailureString(scenario.errorStack) : null,
    checks: checks.map((entry) => ({
      name: redactFailureString(entry.name),
      ok: Boolean(entry.ok),
      detail: sanitizeFailureValue(entry.detail),
    })),
    evidence,
  };
}

function failureRunSummary(run, context) {
  const report = run && run.report ? run.report : null;
  const scenarios = report && Array.isArray(report.scenarios)
    ? report.scenarios.filter((scenario) => scenario && scenario.status !== "NOT RUN")
    : [];
  if (!report) {
    return { runKey: run && run.key, exit: run && run.code, reportMissing: true };
  }
  return {
    runKey: run.key,
    exit: run.code,
    ok: report.ok,
    executed: report.executed,
    passed: report.passed,
    failed: report.failed,
    notRun: report.notRun,
    acceptedScenarios: report.acceptedScenarios,
    acceptedChecks: report.acceptedChecks,
    supplementaryScenarios: report.supplementaryScenarios,
    supplementaryChecks: report.supplementaryChecks,
    coverageFailures: sanitizeFailureValue(report.coverageFailures || []),
    runtime: sanitizeFailureValue(report.runtime || {}),
    scenarios: scenarios.map((scenario) => {
      if (scenario.status === "PASS") {
        return { id: scenario.id, status: scenario.status, checks: Array.isArray(scenario.checks) ? scenario.checks.length : 0 };
      }
      return sanitizeFailureScenario(scenario, { ...context, runKey: run.key });
    }),
  };
}

function writeFailureEvidence({
  mode,
  stageId,
  stageExit,
  detail,
  runs = [],
  expectedRuns = [],
  evidenceDir = DEFAULT_FAILURE_EVIDENCE_DIR,
} = {}) {
  try {
    fs.mkdirSync(evidenceDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const prefix = `p2h-failure-${stageId || "stage"}-${stamp}`;
    const screenshots = [];
    const context = { prefix, screenshots };
    const runSummaries = runs.map((run) => failureRunSummary(run, context));
    const executedKeys = runs.map((run) => run.key);
    const document = {
      schema: FAILURE_EVIDENCE_SCHEMA,
      createdAt: new Date().toISOString(),
      mode: mode || summary.mode || null,
      stage: {
        id: stageId || null,
        exit: Number.isInteger(stageExit) ? stageExit : null,
        detail: redactFailureString(detail || ""),
      },
      failureExitPreserved: {
        stageExit: Number.isInteger(stageExit) ? stageExit : null,
        processExitBeforeCleanup: Number.isInteger(stageExit) ? stageExit : null,
        cleanupFailureMayDominateWith: 20,
      },
      expectedRuns: expectedRuns.map(String),
      executedRuns: executedKeys,
      notExecutedRuns: expectedRuns.map(String).filter((key) => !executedKeys.includes(key)),
      artifacts: [],
      runs: runSummaries,
    };
    for (const shot of screenshots) {
      const bytes = Buffer.from(shot.data, "base64");
      if (bytes.length < 16 || bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") continue;
      const pngPath = path.join(evidenceDir, shot.file);
      fs.writeFileSync(pngPath, bytes);
      document.artifacts.push({
        type: "screenshot",
        runKey: shot.runKey,
        scenario: shot.scenario,
        file: shot.file,
        bytes: bytes.length,
      });
    }
    const jsonPath = path.join(evidenceDir, `${prefix}.json`);
    fs.writeFileSync(jsonPath, JSON.stringify(document, null, 2), "utf8");
    return {
      ok: true,
      path: jsonPath,
      artifacts: document.artifacts.map((artifact) => path.join(evidenceDir, artifact.file)),
    };
  } catch (error) {
    return { ok: false, error: redactFailureString(error && error.message ? error.message : String(error)) };
  }
}

/* ------------------------------------------------------------------ */
/* Cleanup                                                              */
/* ------------------------------------------------------------------ */

function sweepProfiles(before) {
  const dirs = [];
  for (const entry of fs.readdirSync(os.tmpdir())) {
    if (!entry.startsWith("p2h-edge-")) continue;
    if (before && before.has(entry)) continue;
    dirs.push(path.join(os.tmpdir(), entry));
  }
  let removed = 0;
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
      removed += 1;
    } catch {}
  }
  return removed;
}

async function cleanup({ root, mongo, proxy, ownedRoot, profilesBefore, preserveRoot = false }) {
  const detail = [];
  let ok = true;
  if (proxy) {
    await proxy.close().catch(() => {});
    detail.push("proxy closed");
  }
  if (mongo) {
    try {
      const backendRequire = require("node:module").createRequire(path.join(BACKEND_DIR, "package.json"));
      const { MongoClient } = backendRequire("mongodb");
      const client = new MongoClient(mongo.uri, {});
      await client.connect();
      await client.db("admin").command({ listDatabases: 1 }).catch(() => {});
      await client.close();
    } catch {}
    ok = (await stopMongo(mongo)) && ok;
    detail.push(`mongod stopped: ${ok}`);
  }
  const removed = sweepProfiles(profilesBefore);
  detail.push(`browser profiles removed: ${removed}`);
  if (!preserveRoot && root.startsWith(os.tmpdir()) && root.includes("p2h")) {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
      detail.push("temp root removed");
    } catch (error) {
      ok = false;
      detail.push(`temp root remains: ${error.message}`);
    }
  } else if (preserveRoot) {
    detail.push("temp root preserved (--reuse)");
  }
  if (ownedRoot) {
    try {
      fs.rmSync(ownedRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    } catch {}
  }
  summary.cleanup = { ok, detail };
  return ok;
}

/* ------------------------------------------------------------------ */
/* Main                                                                 */
/* ------------------------------------------------------------------ */

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    if (!argv[i].startsWith("--")) continue;
    const key = argv[i].slice(2);
    args[key] = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[(i += 1)] : "true";
  }
  return args;
}

function writeSummary() {
  summary.finishedAt = new Date().toISOString();
  const outPath = path.join(os.tmpdir(), "opencode", "p2h-run-summary.json");
  try {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(summary, null, 2));
    log(`summary: ${outPath}`);
  } catch {}
  log(JSON.stringify(summary, null, 2));
}

/* ------------------------------------------------------------------ */
/* Self-tests (pure predicates / synthetic stages)                      */
/* ------------------------------------------------------------------ */

function syntheticGateFacts(overrides = {}) {
  const clean = { staged: [], unstaged: [], untracked: [] };
  return {
    branch: EXPECTED.frontendBranch,
    head: EXPECTED.baselineHead,
    baselineHead: EXPECTED.baselineHead,
    baselineAncestor: true,
    changed: { net: [], all: [] },
    trackedCount: EXPECTED.tracked,
    pages: EXPECTED.pages,
    suites: EXPECTED.suites,
    support: EXPECTED.support,
    p1Files: EXPECTED.p1Files,
    p2hTracked: [...AUTHORISED_FILES].sort(),
    p2hHashes: { ...P2H_IMMUTABLE_HASHES, "run.cjs": "A".repeat(64), "README.md": "B".repeat(64) },
    trfCorrectiveHashes: { ...TRF_CORRECTIVE_HASHES },
    protectedHashes: PROTECTED_PAIRS.map(([file, expected]) => ({ file, expected, actual: expected })),
    p1Hashes: Object.entries(P1_INTEGRATION_HASHES).map(([file, expected]) => ({ file, expected, actual: expected })),
    guardSha: EXPECTED.guardSha,
    backendHead: EXPECTED.backendHead,
    backendClean: true,
    backendDeps: BACKEND_DEP_PAIRS.map(([file, expected]) => ({ file, expected, actual: expected })),
    referenceHead: EXPECTED.referenceHead,
    referenceClean: true,
    status: clean,
    runnerSha: "A".repeat(64),
    readmeSha: "B".repeat(64),
    expectedRunnerSha: null,
    ...overrides,
  };
}

function runGateSelfTest() {
  const corrective = [...CORRECTIVE_PATHS];
  const cases = [
    { name: "baseline accepted", facts: syntheticGateFacts(), ok: true, mode: "baseline", finalAcceptance: true },
    {
      name: "candidate accepted (authorised unstaged paths)",
      facts: syntheticGateFacts({ status: { staged: [], unstaged: corrective, untracked: [] } }),
      ok: true,
      mode: "candidate",
      finalAcceptance: false,
    },
    {
      name: "committed corrective accepted",
      facts: syntheticGateFacts({
        head: "b".repeat(40),
        changed: { net: corrective, all: corrective },
      }),
      ok: true,
      mode: "committed-corrective",
      finalAcceptance: true,
    },
    {
      name: "candidate accepted on committed corrective with authorised unstaged paths",
      facts: syntheticGateFacts({
        head: "b".repeat(40),
        changed: { net: corrective, all: corrective },
        status: { staged: [], unstaged: corrective, untracked: [] },
      }),
      ok: true,
      mode: "candidate",
      finalAcceptance: false,
    },
    {
      name: "committed corrective with unexpected worktree change rejected",
      facts: syntheticGateFacts({
        head: "b".repeat(40),
        changed: { net: corrective, all: corrective },
        status: { staged: [], unstaged: ["src/lib/http.ts"], untracked: [] },
      }),
      ok: false,
      mode: "invalid",
      finalAcceptance: false,
    },
    {
      name: "unauthorised committed descendant with authorised worktree edit rejected",
      facts: syntheticGateFacts({
        head: "b".repeat(40),
        changed: {
          net: [...corrective, "src/lib/http.ts"],
          all: [...corrective, "src/lib/http.ts"],
        },
        status: { staged: [], unstaged: corrective, untracked: [] },
      }),
      ok: false,
      mode: "invalid",
      finalAcceptance: false,
    },
    {
      name: "wrong branch rejected",
      facts: syntheticGateFacts({ branch: "main" }),
      ok: false,
      mode: "invalid",
      finalAcceptance: false,
    },
    {
      name: "unexpected application modification rejected",
      facts: syntheticGateFacts({ status: { staged: [], unstaged: ["src/lib/http.ts"], untracked: [] } }),
      ok: false,
      mode: "invalid",
      finalAcceptance: false,
    },
    {
      name: "dependency-file drift rejected",
      facts: syntheticGateFacts({
        protectedHashes: PROTECTED_PAIRS.map(([file, expected]) => ({
          file,
          expected,
          actual: file === "package-lock.json" ? "0".repeat(64) : expected,
        })),
      }),
      ok: false,
      mode: "baseline",
      finalAcceptance: true,
    },
    {
      name: "unexpected untracked file rejected",
      facts: syntheticGateFacts({ status: { staged: [], unstaged: [], untracked: ["notes.txt"] } }),
      ok: false,
      mode: "invalid",
      finalAcceptance: false,
    },
    {
      name: "staged unauthorised change rejected",
      facts: syntheticGateFacts({ status: { staged: ["src/lib/http.ts"], unstaged: [], untracked: [] } }),
      ok: false,
      mode: "invalid",
      finalAcceptance: false,
    },
    {
      name: "missing integration file rejected",
      facts: syntheticGateFacts({ p2hTracked: [...AUTHORISED_FILES].sort().slice(0, 5) }),
      ok: false,
      mode: "baseline",
      finalAcceptance: true,
    },
    {
      name: "modified protected P1 infrastructure rejected",
      facts: syntheticGateFacts({
        p1Hashes: Object.entries(P1_INTEGRATION_HASHES).map(([file, expected]) => ({
          file,
          expected,
          actual: file === "outbound-guard.cjs" ? "1".repeat(64) : expected,
        })),
      }),
      ok: false,
      mode: "baseline",
      finalAcceptance: true,
    },
    {
      name: "changed backend revision rejected",
      facts: syntheticGateFacts({ backendHead: "c".repeat(40) }),
      ok: false,
      mode: "baseline",
      finalAcceptance: true,
    },
    {
      name: "verified backend P3-FAST-01 revision accepted",
      facts: syntheticGateFacts({ backendHead: "5f5bfbb149efab4a67ea5b987557a5e563f5f333" }),
      ok: true,
      mode: "baseline",
      finalAcceptance: true,
    },
    {
      name: "previous backend baseline rejected after verified revision update",
      facts: syntheticGateFacts({ backendHead: "d86f5b9a56297ac64d154ca4755d8a64df5318bc" }),
      ok: false,
      mode: "baseline",
      finalAcceptance: true,
    },
    {
      name: "dirty backend repository rejected",
      facts: syntheticGateFacts({ backendClean: false }),
      ok: false,
      mode: "baseline",
      finalAcceptance: true,
    },
    {
      name: "changed frozen reference rejected",
      facts: syntheticGateFacts({ referenceHead: "d".repeat(40) }),
      ok: false,
      mode: "baseline",
      finalAcceptance: true,
    },
    {
      name: "arbitrary descendant rejected",
      facts: syntheticGateFacts({
        head: "b".repeat(40),
        changed: { net: ["src/lib/http.ts"], all: ["src/lib/http.ts"] },
      }),
      ok: false,
      mode: "invalid",
      finalAcceptance: false,
    },
    {
      name: "descendant without baseline ancestry rejected",
      facts: syntheticGateFacts({ head: "b".repeat(40), baselineAncestor: false }),
      ok: false,
      mode: "invalid",
      finalAcceptance: false,
    },
    {
      name: "touched-then-reverted unauthorised path rejected",
      facts: syntheticGateFacts({
        head: "b".repeat(40),
        changed: { net: [...CORRECTIVE_PATHS], all: [...CORRECTIVE_PATHS, "src/lib/http.ts"] },
      }),
      ok: false,
      mode: "invalid",
      finalAcceptance: false,
    },
    {
      name: "empty descendant commit rejected",
      facts: syntheticGateFacts({ head: "b".repeat(40), changed: { net: [], all: [] } }),
      ok: false,
      mode: "invalid",
      finalAcceptance: false,
    },
    {
      name: "dirty committed corrective rejected",
      facts: syntheticGateFacts({
        head: "b".repeat(40),
        changed: { net: [...CORRECTIVE_PATHS], all: [...CORRECTIVE_PATHS] },
        status: { staged: [], unstaged: [], untracked: ["scratch.txt"] },
      }),
      ok: false,
      mode: "invalid",
      finalAcceptance: false,
    },
    {
      name: "reviewed runner hash mismatch rejected",
      facts: syntheticGateFacts({ expectedRunnerSha: "c".repeat(64) }),
      ok: false,
      mode: "baseline",
      finalAcceptance: true,
    },
    {
      name: "immutable P2-H artifact drift rejected",
      facts: syntheticGateFacts({
        p2hHashes: { ...P2H_IMMUTABLE_HASHES, "fixture.cjs": "0".repeat(64), "run.cjs": "A".repeat(64), "README.md": "B".repeat(64) },
      }),
      ok: false,
      mode: "baseline",
      finalAcceptance: true,
    },
    {
      name: "candidate modification to a pinned P2-H harness artifact rejected",
      facts: syntheticGateFacts({
        status: {
          staged: [],
          unstaged: ["tests/integration/p2-h/verify-p2h-browser.js"],
          untracked: [],
        },
        p2hHashes: {
          ...P2H_IMMUTABLE_HASHES,
          "verify-p2h-browser.js": "F".repeat(64),
          "run.cjs": "A".repeat(64),
          "README.md": "B".repeat(64),
        },
      }),
      ok: false,
      mode: "candidate",
      finalAcceptance: false,
    },
    {
      name: "unexpected extra file in integrated P2-H directory rejected",
      facts: syntheticGateFacts({
        p2hTracked: [...AUTHORISED_FILES, "extra-helper.cjs"].sort(),
      }),
      ok: false,
      mode: "baseline",
      finalAcceptance: true,
    },
    {
      name: "modified P1 integration runner hash rejected",
      facts: syntheticGateFacts({
        p1Hashes: Object.entries(P1_INTEGRATION_HASHES).map(([file, expected]) => ({
          file,
          expected,
          actual: file === "run.cjs" ? "2".repeat(64) : expected,
        })),
      }),
      ok: false,
      mode: "baseline",
      finalAcceptance: true,
    },
    {
      name: "authorised TRF application corrective paths accepted in candidate",
      facts: syntheticGateFacts({
        status: {
          staged: [],
          unstaged: [
            "src/app/(withDashboard)/dashboard/trf/page.tsx",
            "tests/phase03a-pdf-stack.test.mjs",
          ],
          untracked: [],
        },
      }),
      ok: true,
      mode: "candidate",
      finalAcceptance: false,
    },
    {
      name: "unrelated TRF-adjacent application modification rejected",
      facts: syntheticGateFacts({
        status: {
          staged: [],
          unstaged: ["src/components/FinalTRFPage.tsx"],
          untracked: [],
        },
      }),
      ok: false,
      mode: "invalid",
      finalAcceptance: false,
    },
    {
      name: "modified authorised TRF application bytes rejected",
      facts: syntheticGateFacts({
        status: {
          staged: [],
          unstaged: ["src/app/(withDashboard)/dashboard/trf/page.tsx"],
          untracked: [],
        },
        trfCorrectiveHashes: {
          ...TRF_CORRECTIVE_HASHES,
          "src/app/(withDashboard)/dashboard/trf/page.tsx": "0".repeat(64),
        },
      }),
      ok: false,
      mode: "candidate",
      finalAcceptance: false,
    },
  ];

  let failed = 0;
  for (const testCase of cases) {
    const result = evaluateEntryGate(testCase.facts);
    const pass =
      result.ok === testCase.ok &&
      result.mode === testCase.mode &&
      result.finalAcceptance === testCase.finalAcceptance;
    if (!pass) {
      failed += 1;
      logError(
        `FAIL ${testCase.name}: expected ok=${testCase.ok} mode=${testCase.mode} final=${testCase.finalAcceptance}; ` +
          `got ok=${result.ok} mode=${result.mode} final=${result.finalAcceptance}`
      );
      for (const check of result.checks.filter((c) => !c.ok)) logError(`       ${check.name}: ${check.detail}`);
    } else {
      log(`PASS ${testCase.name}`);
    }
  }
  log(`gate self-test: ${cases.length - failed}/${cases.length}`);
  return failed ? 1 : 0;
}

async function runOrchestrateSelfTest() {
  const cases = [];
  const record = (name, pass, detail) => {
    cases.push({ name, pass });
    if (pass) log(`PASS ${name}${detail ? ` :: ${detail}` : ""}`);
    else logError(`FAIL ${name}${detail ? ` :: ${detail}` : ""}`);
  };

  let order = [];
  const allPass = await runStages([
    { id: "a", run: async () => { order.push("a"); return { ok: true }; } },
    { id: "b", run: async () => { order.push("b"); return { ok: true }; } },
  ]);
  record("required stages all pass", allPass.ok && allPass.exitCode === 0 && allPass.results.length === 2 && order.join("") === "ab", `exit ${allPass.exitCode}`);

  order = [];
  const requiredFail = await runStages([
    { id: "a", run: async () => { order.push("a"); return { ok: true }; } },
    { id: "b", exitCode: 14, run: async () => { order.push("b"); return { ok: false, exit: 14, detail: "boom" }; } },
    { id: "c", run: async () => { order.push("c"); return { ok: true }; } },
  ]);
  record(
    "required failure stops and propagates",
    !requiredFail.ok && requiredFail.exitCode === 14 && order.join("") === "ab" && requiredFail.results.length === 2,
    `exit ${requiredFail.exitCode}`
  );

  const optionalFail = await runStages([
    { id: "optional", required: false, run: async () => ({ ok: false, exit: 13, detail: "not executed" }) },
    { id: "required", run: async () => ({ ok: true }) },
  ]);
  record(
    "optional failure recorded but not fatal",
    optionalFail.ok && optionalFail.exitCode === 0 && optionalFail.results.length === 2 && optionalFail.results[0].ok === false
  );

  record(
    "cleanup failure dominates the exit code",
    combineExit({ exitCode: 0 }, false) === 20 && combineExit({ exitCode: 14 }, false) === 20 && combineExit({ exitCode: 14 }, true) === 14
  );

  const mandatory = [
    "syntax",
    "proxy-self-test",
    "copies",
    "install",
    "hosted-copy",
    "build-local",
    "hosted-build",
    "typecheck",
    "lint",
    "mongo",
    "fixture",
    "frontend-suites",
    "frontend-suites-serial",
    "backend-suites",
    "services-optimizer",
    "browser",
    "p1-admin",
    "artifact-integrity",
  ];
  record(
    "acceptance manifest declares every mandatory stage",
    JSON.stringify([...ALL_STAGE_IDS]) === JSON.stringify(mandatory),
    `${ALL_STAGE_IDS.length} stages`
  );

  const failed = cases.filter((c) => !c.pass);
  log(`orchestrate self-test: ${cases.length - failed.length}/${cases.length}`);
  return failed.length ? 1 : 0;
}

/* ------------------------------------------------------------------ */
/* Focused infrastructure self-tests (P2-H-B-C3)                       */
/* ------------------------------------------------------------------ */

function compiledConfigFixture(origin) {
  return `97037:(a,b,c)=>{"use strict";c.d(b,{t:()=>d});let d=function(){let a,b="${origin}",c=!!(b&&b.trim()),d=!!(process.env.NETLIFY||process.env.VERCEL||process.env.HOSTED_BUILD);if(!c){if(d||!c)throw Error("Missing required environment variable: NEXT_PUBLIC_API_BASE_URL. A valid HTTPS API origin must be configured for production deployment.");return"http://localhost:5000"}let e=String(b).trim();try{a=new URL(e)}catch{throw Error("Invalid NEXT_PUBLIC_API_BASE_URL")}return a}};`;
}

function writeBuildFixture(root, name, files) {
  const buildDir = path.join(root, name, ".next");
  fs.mkdirSync(buildDir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    const target = path.join(buildDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  return buildDir;
}

function runInfraSelfTest() {
  const ORIGIN = "https://api.example.test";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "p2h-infra-selftest-"));
  const tempFile = path.join(root, "not-a-mongod.tmp");
  fs.writeFileSync(tempFile, "not a mongodb binary\n");
  const isolationRoot = path.join(root, "mongo-isolation");
  fs.mkdirSync(isolationRoot, { recursive: true });

  const cases = [];
  const add = (name, fn, expectedOk = true) => cases.push({ name, fn, expectedOk });
  const verifyCase = (name, files, origin = ORIGIN, expectedOk = true) => {
    add(name, () => {
      const buildDir = writeBuildFixture(root, name.replace(/[^a-z0-9]+/gi, "-").toLowerCase(), files);
      return verifyHostedBuild({ buildDir, origin });
    }, expectedOk);
  };

  verifyCase("valid hosted HTTPS origin with inert compiled development fallback passes", {
    "server/app/login/page.js": compiledConfigFixture(ORIGIN),
  });

  verifyCase("valid hosted build with known inert framework fallbacks passes", {
    "server/app/login/page.js": compiledConfigFixture(ORIGIN),
    "server/app/api/auth/[...nextauth]/route.js":
      'b.default=function(a){var b;let c=new URL("http://localhost:3000/api/auth");return new URL(null!=(b=a)?b:c)}',
    "server/chunks/4790.js":
      'const msg="FormData field is too deeply nested"; const code="ERR_BAD_RESPONSE"; const aR=aN&&window.location.href||"http://localhost"; const M=new URL(L,z?"http://localhost":aS.hasBrowserEnv?aS.origin:void 0);',
    "server/src/middleware.js":
      'async function h(a,b){let c=(0,e.getTestReqInfo)(b,f);if(!c)return a(b);let{testData:h,proxyPort:i}=c;return a(`http://localhost:${i}`,{next:{internal:true}})}',
  });

  verifyCase("active localhost API origin fails", {
    "server/app/login/page.js": compiledConfigFixture("http://localhost:5000"),
  }, ORIGIN, false);

  verifyCase("active 127.0.0.1 API origin fails", {
    "server/app/login/page.js": compiledConfigFixture(ORIGIN),
    "static/chunks/active-app.js": 'const base="http://127.0.0.1:5000";',
  }, ORIGIN, false);

  verifyCase("active localhost API origin outside resolver fails", {
    "server/app/login/page.js": compiledConfigFixture(ORIGIN),
    "static/chunks/active-app.js": 'const base="http://localhost:5000";',
  }, ORIGIN, false);

  for (const badOrigin of [
    "http://[::1]:5000",
    "http://0.0.0.0:5000",
    "http://127.0.0.2:5000",
    "http://localhost.:5000",
    "http://api.localhost:5000",
    "http://foo.local:5000",
  ]) {
    verifyCase(`other prohibited loopback origin fails (${badOrigin})`, {
      "server/app/login/page.js": compiledConfigFixture(ORIGIN),
      "static/chunks/active-app.js": `const base="${badOrigin}";`,
    }, ORIGIN, false);
  }

  verifyCase("missing hosted API origin fails", {
    "server/app/login/page.js": compiledConfigFixture(""),
  }, ORIGIN, false);

  add("empty hosted build fails", () => {
    const buildDir = path.join(root, "empty-build", ".next");
    fs.mkdirSync(buildDir, { recursive: true });
    return verifyHostedBuild({ buildDir, origin: ORIGIN });
  }, false);

  add("invalid hosted API origin (http scheme) fails", () => {
    const buildDir = writeBuildFixture(root, "invalid-scheme", {
      "server/app/login/page.js": compiledConfigFixture(ORIGIN),
    });
    return verifyHostedBuild({ buildDir, origin: "http://api.example.test" });
  }, false);

  add("invalid hosted API origin (malformed) fails", () => {
    const buildDir = writeBuildFixture(root, "invalid-url", {
      "server/app/login/page.js": compiledConfigFixture(ORIGIN),
    });
    return verifyHostedBuild({ buildDir, origin: "not a url" });
  }, false);

  verifyCase("development fallback outside verified dead branch fails", {
    "server/app/login/page.js": compiledConfigFixture(ORIGIN),
    "static/chunks/extra-fallback.js": 'const fallback="http://localhost:5000";',
  }, ORIGIN, false);

  verifyCase("altered NextAuth loopback URL fails", {
    "server/app/login/page.js": compiledConfigFixture(ORIGIN),
    "server/app/api/auth/[...nextauth]/route.js": 'const c=new URL("http://localhost:3000/evil");',
  }, ORIGIN, false);

  verifyCase("active loopback beside valid config resolver in same file fails", {
    "server/app/login/page.js": `${compiledConfigFixture(ORIGIN)}const leak="http://127.0.0.1:5000";`,
  }, ORIGIN, false);

  add("configured MongoDB executable accepted", () => resolveMongoExecutable());
  add("missing MONGOD_BIN rejected", () => resolveMongoExecutable({ env: {} }), false);
  add("empty MONGOD_BIN rejected", () => resolveMongoExecutable({ env: { MONGOD_BIN: "  " } }), false);
  add("relative MONGOD_BIN rejected", () => resolveMongoExecutable({ env: { MONGOD_BIN: "mongod.exe" } }), false);
  add(
    "nonexistent MongoDB executable rejected",
    () => resolveMongoExecutable({ env: { MONGOD_BIN: path.join(root, "missing-mongod.exe") } }),
    false
  );
  add("directory as MONGOD_BIN rejected", () => resolveMongoExecutable({ env: { MONGOD_BIN: root } }), false);
  add("non-MongoDB executable rejected", () => resolveMongoExecutable({ env: { MONGOD_BIN: process.execPath } }), false);
  add("non-executable file as MONGOD_BIN rejected", () => resolveMongoExecutable({ env: { MONGOD_BIN: tempFile } }), false);
  add("isolated loopback Mongo config accepted", () =>
    assertIsolatedMongoConfig({ root: isolationRoot, dbpath: path.join(isolationRoot, "db"), port: 27018 })
  );
  add("MongoDB port 27017 rejected", () =>
    assertIsolatedMongoConfig({ root: isolationRoot, dbpath: path.join(isolationRoot, "db"), port: 27017 }),
    false
  );
  add("non-loopback bind rejected", () =>
    assertIsolatedMongoConfig({ root: isolationRoot, dbpath: path.join(isolationRoot, "db"), port: 27018, bindIp: "0.0.0.0" }),
    false
  );
  add("dbpath outside task root rejected", () =>
    assertIsolatedMongoConfig({
      root: isolationRoot,
      dbpath: path.join(os.tmpdir(), "p2h-outside-db"),
      port: 27018,
    }),
    false
  );
  add("MongoDB args pin loopback, replica set, port and dbpath", () => {
    const args = buildMongoArgs({ dbpath: path.join(isolationRoot, "db"), port: 27018, replSet: "p2h" });
    const ok =
      args.includes("--bind_ip") &&
      args[args.indexOf("--bind_ip") + 1] === "127.0.0.1" &&
      args.includes("--replSet") &&
      args[args.indexOf("--replSet") + 1] === "p2h" &&
      args.includes("--port") &&
      args[args.indexOf("--port") + 1] === "27018" &&
      args.includes("--dbpath");
    return { ok, detail: args.join(" ") };
  });

  let failed = 0;
  try {
    for (const testCase of cases) {
      let pass = false;
      let detail = "";
      try {
        const result = testCase.fn();
        const actualOk = Boolean(result && typeof result === "object" && "ok" in result ? result.ok : result);
        pass = actualOk === testCase.expectedOk;
        if (result && typeof result === "object") {
          if (result.detail) detail = result.detail;
          else if (result.version) detail = `MongoDB ${result.version}`;
        }
      } catch (error) {
        pass = testCase.expectedOk === false;
        detail = error && error.message ? error.message : String(error);
      }
      if (!pass) failed += 1;
      log(`${pass ? "PASS" : "FAIL"} ${testCase.name}${detail ? ` :: ${detail}` : ""}`);
    }
  } finally {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* ignored */
    }
  }
  log(`infra self-test: ${cases.length - failed}/${cases.length}`);
  return failed ? 1 : 0;
}

async function runMongoRuntimeSelfTest() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "p2h-mongo-runtime-selftest-"));
  let mongo = null;
  try {
    const runtime = resolveMongoExecutable();
    log(`configured MongoDB: ${runtime.version} (${MONGOD_BIN_ENV})`);
    mongo = await startMongo({ root, label: "runtime-selftest" });
    const dbpath = mongo.dbpath;
    const backendRequire = require("node:module").createRequire(path.join(BACKEND_DIR, "package.json"));
    const { MongoClient } = backendRequire("mongodb");
    const client = new MongoClient(mongo.uri, { directConnection: true, serverSelectionTimeoutMS: 5000 });
    await client.connect();
    let probeOk = false;
    try {
      const hello = await client.db("admin").command({ hello: 1 });
      const dbName = `lumi_hotfix_test_p2h_selftest_${Date.now()}`;
      const probe = client.db(dbName).collection("_probe");
      await probe.insertOne({ ok: true });
      const count = await probe.countDocuments();
      await client.db(dbName).dropDatabase();
      probeOk = hello.isWritablePrimary === true && count === 1;
    } finally {
      await client.close();
    }
    const port = mongo.port;
    const version = mongo.version;
    const dbpathInsideRoot = path.resolve(dbpath).startsWith(path.resolve(root) + path.sep);
    const stopped = await stopMongo(mongo);
    mongo = null;
    const portClosed = !(await canConnect(port, 300));
    const dbpathRemoved = !fs.existsSync(dbpath);
    const result = {
      ok: probeOk && stopped && portClosed && dbpathRemoved && port !== 27017 && dbpathInsideRoot && version === runtime.version,
      version,
      port,
      loopbackOnly: true,
      disposableReplicaSet: "p2h",
      dbpathInsideTempRoot: dbpathInsideRoot,
      stopped,
      portClosed,
      dbpathRemoved,
    };
    log(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  } finally {
    if (mongo) {
      try {
        await stopMongo(mongo);
      } catch {
        /* ignored */
      }
    }
    const resolved = path.resolve(root);
    if (resolved.startsWith(path.resolve(os.tmpdir()) + path.sep)) {
      try {
        fs.rmSync(resolved, { recursive: true, force: true });
      } catch {
        /* ignored */
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* C4 supplementary validator self-test (controlled negative checks)   */
/* ------------------------------------------------------------------ */

function runSupplementarySelfTest() {
  const results = [];
  const record = (name, pass, detail) => {
    results.push({ name, ok: Boolean(pass), detail: detail === undefined ? null : detail });
    if (pass) log(`PASS ${name}${detail ? ` :: ${detail}` : ""}`);
    else logError(`FAIL ${name}${detail ? ` :: ${detail}` : ""}`);
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "p2h-supp-selftest-"));
  try {
    const rgb = Buffer.from([
      0, 0, 0, 255, 255, 255,
      255, 255, 255, 255, 255, 255,
    ]);
    const imageStream = zlib.deflateSync(rgb);
    const contentStream = Buffer.from("BT (P2H Expected Marker) Tj ET", "latin1");
    const parts = [
      Buffer.from("%PDF-1.4\n", "latin1"),
      Buffer.from("1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n", "latin1"),
      Buffer.from("2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n", "latin1"),
      Buffer.from("3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n", "latin1"),
      Buffer.from(
        `4 0 obj << /Length ${contentStream.length} >> stream\n`,
        "latin1"
      ),
      contentStream,
      Buffer.from("\nendstream endobj\n", "latin1"),
      Buffer.from(
        `5 0 obj << /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${imageStream.length} >> stream\n`,
        "latin1"
      ),
      imageStream,
      Buffer.from("\nendstream endobj\n%%EOF\n", "latin1"),
    ];
    const validPdf = Buffer.concat(parts);
    const validFile = path.join(root, "valid.pdf");
    fs.writeFileSync(validFile, validPdf);
    const valid = analyzePdfFile(validFile);
    record(
      "PDF parser extracts structure, text and raster coverage",
      valid.magic &&
        valid.eof &&
        valid.pages === 1 &&
        valid.text.includes("P2H Expected Marker") &&
        valid.images === 1 &&
        Math.abs((valid.imageMaxNonWhiteFraction ?? 0) - 0.25) < 0.001,
      `${valid.pages}p/${valid.images}img/${valid.imageMaxNonWhiteFraction}`
    );

    const validExpectations = evaluatePdfExpectations(valid, {
      minBytes: 100,
      minPages: 1,
      expectedTexts: ["P2H Expected Marker"],
      forbiddenTexts: ["Unauthorised Person"],
      requireExtractableText: true,
      minImages: 1,
      minNonWhiteFraction: 0.2,
    });
    record("valid PDF expectations pass", validExpectations.ok, validExpectations.failures.join("; "));

    const invalid = parsePdfInfo(Buffer.from("not a pdf", "latin1"));
    record(
      "invalid PDF rejected by structure expectations",
      !evaluatePdfExpectations(invalid, { minBytes: 1, minPages: 1 }).ok
    );
    const emptyPdf = parsePdfInfo(Buffer.alloc(0));
    record(
      "empty PDF rejected by structure expectations",
      !evaluatePdfExpectations(emptyPdf, { minBytes: 100, minPages: 1, requireExtractableText: true }).ok
    );
    record(
      "missing expected PDF text rejected",
      !evaluatePdfExpectations(valid, { expectedTexts: ["Absent Synthetic Name"], requireExtractableText: true }).ok
    );
    record(
      "forbidden/unauthorised PDF text rejected",
      !evaluatePdfExpectations(valid, {
        expectedTexts: ["P2H Expected Marker"],
        forbiddenTexts: ["P2H Expected Marker"],
      }).ok
    );

    const blankStream = zlib.deflateSync(Buffer.alloc(2 * 2 * 3, 255));
    const contentLen = contentStream.length;
    const blankPdf = Buffer.concat([
      Buffer.from("%PDF-1.4\n", "latin1"),
      Buffer.from("1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n", "latin1"),
      Buffer.from("2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n", "latin1"),
      Buffer.from("3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n", "latin1"),
      Buffer.from(`4 0 obj << /Length ${contentLen} >> stream\n`, "latin1"),
      contentStream,
      Buffer.from("\nendstream endobj\n", "latin1"),
      Buffer.from(
        `5 0 obj << /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${blankStream.length} >> stream\n`,
        "latin1"
      ),
      blankStream,
      Buffer.from("\nendstream endobj\n%%EOF\n", "latin1"),
    ]);
    const blankInfo = parsePdfInfo(blankPdf);
    record(
      "blank rasterized PDF image rejected by coverage threshold",
      blankInfo.images === 1 &&
        evaluatePdfExpectations(blankInfo, { minImages: 1, minNonWhiteFraction: 0.05 }).ok === false
    );
    const oneBlankPage = evaluatePdfExpectations(
      {
        ...valid,
        imageDetails: [
          { nonWhiteFraction: 0.25 },
          { nonWhiteFraction: 0 },
        ],
      },
      { minImages: 2, minNonWhiteFraction: 0.1, minEveryImageNonWhiteFraction: 0.05 }
    );
    record(
      "one blank rasterized page rejected when every image must carry content",
      oneBlankPage.ok === false && oneBlankPage.failures.some((item) => /image 2/.test(item)),
      oneBlankPage.failures
    );

    const attempts = [
      { seq: 1, method: "PATCH", idempotencyKeyHash: "AAAA1111AAAA1111", bodySha256: "BBBB2222BBBB2222" },
      { seq: 2, method: "PATCH", idempotencyKeyHash: "AAAA1111AAAA1111", bodySha256: "BBBB2222BBBB2222" },
    ];
    record(
      "same logical operation repeated attempt accepted with one commit",
      validateIdempotencyEvidence({
        attempts,
        committedMutations: 1,
        expected: { attemptsMin: 2, committedMutations: 1 },
      }).ok
    );
    record(
      "duplicate committed mutation evidence rejected",
      !validateIdempotencyEvidence({
        attempts,
        committedMutations: 2,
        expected: { attemptsMin: 2, committedMutations: 1 },
      }).ok
    );
    record(
      "missing idempotency evidence rejected",
      !validateIdempotencyEvidence({
        attempts: [{ seq: 1, method: "PATCH", bodySha256: "BBBB2222BBBB2222" }],
        committedMutations: 1,
        expected: { committedMutations: 1 },
      }).ok
    );
    record(
      "new logical operation must use a distinct key hash",
      validateIdempotencyEvidence({
        attempts: [
          { seq: 1, method: "PATCH", idempotencyKeyHash: "CCCC3333CCCC3333", bodySha256: "DDDD4444DDDD4444" },
        ],
        committedMutations: 1,
        expected: {
          committedMutations: 1,
          differentFromKeyHash: "AAAA1111AAAA1111",
        },
      }).ok
    );
    record(
      "reused key hash rejected for a new logical operation",
      !validateIdempotencyEvidence({
        attempts: [
          { seq: 1, method: "PATCH", idempotencyKeyHash: "AAAA1111AAAA1111", bodySha256: "DDDD4444DDDD4444" },
        ],
        committedMutations: 1,
        expected: {
          committedMutations: 1,
          differentFromKeyHash: "AAAA1111AAAA1111",
        },
      }).ok
    );

    const baseSnapshot = () => ({
      bookings: {
        b1: { scheduleId: "s1", slotId: "slot-1", rescheduleCount: 0, userId: "u1" },
        b2: { scheduleId: "s1", slotId: "slot-2", rescheduleCount: 0, userId: "u2" },
      },
      schedules: {
        s1: { status: "Scheduled", startDate: "2030-01-01", seats: { "slot-1": 4, "slot-2": 3 } },
        s2: { status: "Scheduled", startDate: "2030-01-03", seats: { "slot-1": 4, "slot-2": 3 } },
      },
      users: {
        u1: { mock: 3, totalMock: 3, mocks: [{ transactionId: "T1" }] },
        u2: { mock: 2, totalMock: 2, mocks: [{ transactionId: "T2" }] },
      },
      activity: { u1: "2030-01-01T00:00:00.000Z", u2: "2029-12-30T00:00:00.000Z" },
    });
    const unchangedBefore = baseSnapshot();
    const unchangedAfter = baseSnapshot();
    record(
      "unchanged cross-booking snapshot passes invariants",
      evaluateBusinessInvariants({ before: unchangedBefore, after: unchangedAfter }).ok
    );
    const bookingDrift = baseSnapshot();
    bookingDrift.bookings.b2.rescheduleCount = 1;
    record(
      "unexpected unrelated booking change rejected",
      !evaluateBusinessInvariants({ before: unchangedBefore, after: bookingDrift }).ok
    );
    const creditDrift = baseSnapshot();
    creditDrift.users.u1.mock = 2;
    record(
      "unexpected credit state change rejected",
      !evaluateBusinessInvariants({ before: unchangedBefore, after: creditDrift }).ok
    );
    const capacityDrift = baseSnapshot();
    capacityDrift.schedules.s2.seats["slot-2"] = 2;
    record(
      "unexpected schedule capacity change rejected",
      !evaluateBusinessInvariants({ before: unchangedBefore, after: capacityDrift }).ok
    );
    const moved = baseSnapshot();
    moved.bookings.b1.scheduleId = "s2";
    moved.schedules.s1.seats["slot-1"] = 5;
    moved.schedules.s2.seats["slot-1"] = 3;
    record(
      "expected single-booking move and seat swap accepted",
      evaluateBusinessInvariants({
        before: unchangedBefore,
        after: moved,
        changedBookingIds: ["b1"],
        changedSlots: [
          { scheduleId: "s1", slotId: "slot-1", from: 4, to: 5 },
          { scheduleId: "s2", slotId: "slot-1", from: 4, to: 3 },
        ],
        allowedActivityUserIds: ["u1"],
      }).ok
    );

    const chartExpected = {
      labels: ["Listening", "Reading", "Writing", "Speaking", "Overall"],
      data: [7, 7.5, 6.5, 7, 7],
      label: "IELTS Scores",
      backgroundColor: ["#2563EB", "#16A34A", "#CA8A04", "#DC2626", "#6B7280"],
    };
    const extractedGood = [
      {
        labels: [...chartExpected.labels],
        datasets: [
          {
            label: chartExpected.label,
            data: [...chartExpected.data],
            backgroundColor: [...chartExpected.backgroundColor],
          },
        ],
      },
    ];
    record("correct TRF chart label/score mapping accepted", validateChartMapping(extractedGood, chartExpected).ok);
    const extractedBad = [
      { labels: [...chartExpected.labels], datasets: [{ label: chartExpected.label, data: [6, 7.5, 6.5, 7, 7], backgroundColor: [...chartExpected.backgroundColor] }] },
    ];
    record("incorrect TRF chart data rejected", !validateChartMapping(extractedBad, chartExpected).ok);
    const extractedWrongLabels = [
      { labels: ["Listening", "Reading", "Writing", "Speaking", "Total"], datasets: [{ label: chartExpected.label, data: [...chartExpected.data], backgroundColor: [...chartExpected.backgroundColor] }] },
    ];
    record("incorrect TRF chart labels rejected", !validateChartMapping(extractedWrongLabels, chartExpected).ok);

    const acceptedCounts = [8, 13, 5, 5, 7, 5, 36, 3, 12, 10, 5, 10];
    const syntheticScenario = (id, checks) => ({
      id,
      status: "PASS",
      checks: Array.from({ length: checks }, () => ({ ok: true })),
    });
    const fullScenarios = [
      ...ACCEPTED_SCENARIO_IDS.map((id, index) => syntheticScenario(id, acceptedCounts[index])),
      ...SUPPLEMENTARY_SCENARIO_IDS.map((id) => syntheticScenario(id, 2)),
    ];
    const coverageOk = summariseBrowserReport({ scenarios: fullScenarios, expectedIds: MANDATORY_SCENARIO_IDS });
    record(
      "complete browser scenario coverage accepted (12 accepted/119 checks + supplementary)",
      coverageOk.ok && coverageOk.acceptedChecks === 119 && coverageOk.supplementaryScenarios === SUPPLEMENTARY_SCENARIO_IDS.length,
      `${coverageOk.acceptedChecks}/${coverageOk.supplementaryScenarios}`
    );
    const missing = fullScenarios.filter((scenario) => scenario.id !== "PDF8");
    record(
      "missing mandatory supplementary scenario rejected",
      !summariseBrowserReport({ scenarios: missing, expectedIds: MANDATORY_SCENARIO_IDS }).ok
    );
    const failedScenario = fullScenarios.map((scenario) =>
      scenario.id === "S8A" ? { ...scenario, status: "FAIL" } : scenario
    );
    record(
      "failed supplementary scenario rejected",
      !summariseBrowserReport({ scenarios: failedScenario, expectedIds: MANDATORY_SCENARIO_IDS }).ok
    );
    const acceptedDrift = fullScenarios.map((scenario) =>
      scenario.id === "A2" ? { ...scenario, checks: scenario.checks.slice(0, 3) } : scenario
    );
    record(
      "accepted browser assertion baseline drift rejected",
      !summariseBrowserReport({ scenarios: acceptedDrift, expectedIds: MANDATORY_SCENARIO_IDS }).ok
    );

    const rasterA = Array.from({ length: 64 * 90 }, (_, index) => (index * 13) % 251);
    const rasterB = Array.from({ length: 64 * 90 }, (_, index) => 255 - ((index * 13) % 251));
    record(
      "matching raster pages accepted by correspondence validator",
      evaluateRasterCorrespondence({ actual: [rasterA], expected: [rasterA], minCorrelation: 0.75 }).ok,
      lumaGridCorrelation(rasterA, rasterA)
    );
    record(
      "mismatched raster page rejected by correspondence validator",
      !evaluateRasterCorrespondence({ actual: [rasterA], expected: [rasterB], minCorrelation: 0.75 }).ok
    );
    record(
      "non-discriminating wrong-schedule raster rejected",
      !evaluateRasterCorrespondence({
        actual: [rasterA],
        expected: [rasterA],
        wrong: [rasterA],
        minCorrelation: 0.75,
        minMargin: 0.02,
      }).ok
    );
  } finally {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* ignored */
    }
  }
  const failed = results.filter((result) => !result.ok);
  log(`supplementary self-test: ${results.length - failed.length}/${results.length}`);
  return failed.length ? 1 : 0;
}

function runEvidenceSelfTest() {
  const cases = [];
  const record = (name, pass, detail) => {
    cases.push({ name, pass });
    if (pass) log(`PASS ${name}${detail ? ` :: ${detail}` : ""}`);
    else logError(`FAIL ${name}${detail ? ` :: ${detail}` : ""}`);
  };
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "p2h-evidence-selftest-"));
  try {
    const root = path.join(parent, "temp-root");
    const evidenceDir = path.join(parent, "evidence");
    fs.mkdirSync(path.join(root, "nested"), { recursive: true });
    fs.writeFileSync(path.join(root, "nested", "temporary.log"), "temporary disposable content");
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    const fakeJwt = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJzeW50aGV0aWMifQ.c2VjcmV0c2lnbmF0dXJlMTIzNDU2";
    const fakeSecret = "P2H-SELFTEST-SECRET-DO-NOT-RETAIN";
    const report = {
      ok: false,
      executed: 1,
      passed: 0,
      failed: 1,
      notRun: 29,
      acceptedScenarios: 0,
      acceptedChecks: 0,
      supplementaryScenarios: 1,
      supplementaryChecks: 0,
      coverageFailures: ["scenario TRFB status FAIL"],
      runtime: {
        pageErrors: [],
        consoleErrors: [`Authorization: Bearer ${fakeJwt}`],
        blockedExternal: [],
      },
      scenarios: [
        {
          id: "TRFB",
          name: "TRF Bar chart runtime rendering",
          status: "FAIL",
          error: `controlled synthetic failure Authorization: Bearer ${fakeJwt} password=${fakeSecret}`,
          errorStack: "Error: controlled synthetic failure\n    at trfb (verify-p2h-browser.js:1:1)",
          failedStep: "at trfb (verify-p2h-browser.js:1:1)",
          checks: [
            {
              name: "TRFB synthetic failed assertion",
              ok: false,
              detail: { expected: "x", actual: "y", token: fakeJwt },
            },
          ],
          evidence: {
            failureDiagnostic: {
              scenario: "TRFB",
              error: `Bearer ${fakeJwt}`,
              page: {
                url: "http://127.0.0.1:1/admin/finaltrf?userId=synthetic&scheduleId=s1",
                text: `password=${fakeSecret}`,
                localStorage: `accessToken=${fakeJwt}`,
              },
              proxy: [{ method: "GET", path: "/api/v1/admin/feedback-status/synthetic/s1", status: 200 }],
              headers: { Authorization: `Bearer ${fakeJwt}`, Cookie: `accessToken=${fakeJwt}` },
              screenshotPngBase64: pngBase64,
            },
            sessionStorage: { token: fakeJwt },
            storageToken: fakeJwt,
            password: fakeSecret,
          },
        },
      ],
    };
    const retained = writeFailureEvidence({
      mode: "browser",
      stageId: "browser",
      stageExit: 12,
      detail: "A 0/1 controlled synthetic failure",
      runs: [{ key: "A", code: 1, report }],
      expectedRuns: ["A", "B"],
      evidenceDir,
    });
    record(
      "failure evidence file written outside disposable root",
      retained.ok && fs.existsSync(retained.path) && retained.path.startsWith(evidenceDir),
      retained.ok ? retained.path : retained.error
    );
    const parsed = JSON.parse(fs.readFileSync(retained.path, "utf8"));
    record(
      "original failure exit code retained",
      parsed.stage.exit === 12 &&
        parsed.failureExitPreserved.stageExit === 12 &&
        parsed.failureExitPreserved.processExitBeforeCleanup === 12 &&
        combineExit({ exitCode: 12 }, true) === 12
    );
    const failed = parsed.runs[0].scenarios.find((scenario) => scenario.id === "TRFB");
    record(
      "scenario identity, failed assertion, exception and stack retained",
      Boolean(
        failed &&
          failed.status === "FAIL" &&
          failed.checks[0].name === "TRFB synthetic failed assertion" &&
          failed.checks[0].ok === false &&
          /controlled synthetic failure/.test(failed.error) &&
          /at trfb/.test(failed.errorStack) &&
          /at trfb/.test(failed.failedStep) &&
          failed.checks[0].detail.expected === "x" &&
          failed.evidence.failureDiagnostic.proxy[0].status === 200
      )
    );
    record(
      "unexecuted run recorded separately",
      parsed.expectedRuns.join(",") === "A,B" &&
        parsed.executedRuns.join(",") === "A" &&
        parsed.notExecutedRuns.join(",") === "B"
    );
    const serialized = fs.readFileSync(retained.path, "utf8");
    const secretChecks = {
      jwtAbsent: !serialized.includes(fakeJwt),
      secretAbsent: !serialized.includes(fakeSecret),
      bearerAbsent: !serialized.includes(`Bearer ${fakeJwt}`),
      headersRedacted: parsed.runs[0].scenarios[0].evidence.failureDiagnostic.headers === "[REDACTED]",
      passwordRedacted: parsed.runs[0].scenarios[0].evidence.password === "[REDACTED]",
      sessionStorageRedacted: parsed.runs[0].scenarios[0].evidence.sessionStorage === "[REDACTED]",
      detailTokenRedacted: parsed.runs[0].scenarios[0].checks[0].detail.token === "[REDACTED]",
      markerPresent: serialized.includes("[REDACTED]"),
    };
    const failedSecretChecks = Object.entries(secretChecks)
      .filter(([, ok]) => !ok)
      .map(([name]) => name);
    record(
      "tokens, headers, passwords and storage not retained",
      failedSecretChecks.length === 0,
      failedSecretChecks.length ? failedSecretChecks.join(",") : ""
    );
    const shotFile = parsed.artifacts.find((artifact) => artifact.type === "screenshot");
    const shotBytes = shotFile ? fs.readFileSync(path.join(evidenceDir, shotFile.file)) : null;
    record(
      "sanitized failure screenshot retained as separate PNG",
      Boolean(
        shotFile &&
          shotBytes &&
          shotBytes.length === Buffer.from(pngBase64, "base64").length &&
          shotBytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" &&
          parsed.runs[0].scenarios[0].evidence.failureDiagnostic.screenshotFile === shotFile.file &&
          !("screenshotPngBase64" in parsed.runs[0].scenarios[0].evidence.failureDiagnostic)
      )
    );
    fs.rmSync(root, { recursive: true, force: true });
    record(
      "evidence survives disposable root cleanup",
      Boolean(
        !fs.existsSync(root) &&
          retained.ok &&
          fs.existsSync(retained.path) &&
          shotFile &&
          fs.existsSync(path.join(evidenceDir, shotFile.file))
      )
    );
  } finally {
    fs.rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  const failedCases = cases.filter((entry) => !entry.pass);
  log(`evidence self-test: ${cases.length - failedCases.length}/${cases.length}`);
  return failedCases.length ? 1 : 0;
}

/* ------------------------------------------------------------------ */
/* Main                                                                 */
/* ------------------------------------------------------------------ */

async function main() {
  const args = parseArgs(process.argv);
  const mode = args.mode || "preflight";
  const reuse = args.reuse;
  summary.mode = mode;

  if (mode === "gate-self-test") return runGateSelfTest();
  if (mode === "orchestrate-self-test") return runOrchestrateSelfTest();
  if (mode === "infra-self-test") return runInfraSelfTest();
  if (mode === "supplementary-self-test") return runSupplementarySelfTest();
  if (mode === "mongo-runtime-self-test") return runMongoRuntimeSelfTest();
  if (mode === "evidence-self-test") return runEvidenceSelfTest();

  const gate = preflight({ expectedRunnerSha: args["expect-runner-sha"] });
  if (!gate.ok) return 10;
  if (mode === "preflight") return 0;

  if (mode === "all" && !gate.finalAcceptance) {
    logError(`REFUSING --mode all: repository state is "${gate.mode}", not a clean committed state.`);
    logError("Commit the authorised corrective (run.cjs + README.md), then run --mode preflight and --mode all again.");
    return 10;
  }
  if (mode === "all" && reuse) {
    logError("REFUSING --mode all: --reuse is not authorised for final acceptance.");
    return 10;
  }

  const root = reuse || fs.mkdtempSync(path.join(os.tmpdir(), `p2h-a-${mode}-`));
  const profilesBefore = new Set(fs.readdirSync(os.tmpdir()).filter((e) => e.startsWith("p2h-edge-")));
  let ctx = { root, mongo: null, proxy: null };
  let stageResult = { ok: false, exitCode: 11, results: [] };
  let exitCode = 0;

  try {
    if (mode === "all") {
      const acceptance = await runAcceptance({ root, gate });
      ctx = acceptance.ctx;
      stageResult = acceptance.result;
    } else {
      const standard = await runStandardMode({ root, mode, reuse, args });
      ctx = standard.ctx;
      stageResult = standard.result;
    }
    exitCode = stageResult.exitCode;
  } catch (error) {
    logError(`STAGE FAILED: ${error.stack || error}`);
    summary.error = error.message;
    if (exitCode === 0) exitCode = 11;
  } finally {
    const cleaned = await cleanup({
      root,
      mongo: ctx.mongo,
      proxy: ctx.proxy,
      profilesBefore,
      preserveRoot: Boolean(reuse),
    });
    exitCode = combineExit({ exitCode }, cleaned);
  }

  writeSummary();
  return exitCode;
}

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error("RUN_FAILED", error.stack || error);
      process.exit(11);
    });
}

module.exports = {
  main,
  preflight,
  collectGateFacts,
  evaluateEntryGate,
  runStages,
  combineExit,
  ALL_STAGE_IDS,
  EXPECTED,
  CORRECTIVE_PATHS,
  P2H_IMMUTABLE_HASHES,
  P1_INTEGRATION_HASHES,
  MONGOD_BIN_ENV,
  resolveMongoExecutable,
  buildMongoArgs,
  assertIsolatedMongoConfig,
  startMongo,
  stopMongo,
  verifyHostedBuild,
  runInfraSelfTest,
  runMongoRuntimeSelfTest,
  runSupplementarySelfTest,
  runEvidenceSelfTest,
  writeFailureEvidence,
  DEFAULT_FAILURE_EVIDENCE_DIR,
  ACCEPTED_SCENARIO_IDS,
  SUPPLEMENTARY_SCENARIO_IDS,
  MANDATORY_SCENARIO_IDS,
  ACCEPTED_BROWSER_CHECKS,
  BASELINE_SERVICE_CHECKS,
  TRF_CORRECTIVE_HASHES,
  parsePdfInfo,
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
  summariseBrowserReport,
};
