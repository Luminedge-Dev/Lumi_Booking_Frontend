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
 *                               fixture, services + optimizer, browser A/B, P1 Admin,
 *                               artifact integrity). Final acceptance only: refuses a
 *                               dirty or candidate worktree.
 *   --mode gate-self-test       pure, read-only lifecycle-gate predicate simulations
 *   --mode orchestrate-self-test pure stage-accounting / failure-propagation self-test
 *   --mode infra-self-test      focused hosted-origin and MongoDB-contract self-tests
 *   --mode mongo-runtime-self-test  guarded disposable MongoDB startup/primary/cleanup proof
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

/* The tracked integration infrastructure paths the authorised correctives may change. */
const CORRECTIVE_PATHS = Object.freeze([
  "tests/integration/p1-admin-browser/README.md",
  "tests/integration/p1-admin-browser/run.cjs",
  "tests/integration/p2-h/README.md",
  "tests/integration/p2-h/run.cjs",
]);

/* Immutable P2-H artifacts: the corrective never touches these four. */
const P2H_IMMUTABLE_HASHES = Object.freeze({
  "fixture.cjs": "316712C09650BE08E523FDE30ACE416B6C4890C8E66658C38E144CC7F982AAFB",
  "fault-proxy.cjs": "76456A6AA52B4180A45520FD3751B850CF3A045CF4A4AA6A03737CA1F76292DD",
  "verify-p2h-browser.js": "3DD1D8AD85FF8AB035562B347E6B050DD3E6E94D795609BA118C153FD7CF8D27",
  "verify-p2h-services.cjs": "BD56F39AF8E03B9032BD0B708E166B6A6464DDF339FFE7F978D8084E5D53F330",
});

const P1_INTEGRATION_HASHES = Object.freeze({
  "verify-p1g-browser.js": "7946EC8AFB03DF326DF0CE4050AC1BBA2B674FACF6FB48EEC3A9583889B4DA6B",
  "fixture.cjs": "1C7300E834C81677E9847859B35903CFE45DBBB8EC3D369E7EC6E6BCAB9F3AA4",
  "run.cjs": "4579DE01A65A72A7062F1AB0B43FC576FE896CFB848AA3F87C040BF9078B249B",
  "outbound-guard.cjs": "E9CA93D402890C528066C4B66BF8329434B0AFF3436E4E38D3D12EEC28134F0F",
  "README.md": "D0E07A845B5A13F781E4B2DB439D6E7DBB24FD2748ED76666734D7D83A729106",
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
    // scenario assertions are unchanged and every scenario still executes.
    const groups = process.env.P2H_SCENARIOS
      ? [process.env.P2H_SCENARIOS]
      : phase === "smoke"
      ? ["S4,S9,A1"]
      : ["S1,S2,S3,S4,S5,S6,S7,S8,S9", "S10,A1,A2"];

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

    const allScenarios = sessions.flatMap((s) => (s.report && s.report.scenarios) || []);
    const scenarios = allScenarios.filter((s) => s.status !== "NOT RUN");
    const expectedIds = process.env.P2H_SCENARIOS
      ? process.env.P2H_SCENARIOS.split(",")
      : ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9", "S10", "A1", "A2"];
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
    const report = {
      ok: failed.length === 0 && executed.length > 0,
      phase,
      frontendOrigin: `http://localhost:${frontPort}`,
      apiOrigin: proxyOrigin,
      fixtureFingerprint: fixture.fingerprint,
      executed: executed.length,
      passed: executed.length - failed.length,
      failed: failed.length,
      notRun,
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
    const optimizer = report.checks.filter((c) => /^IMG /.test(c.name));
    const optimizerPassed = optimizer.filter((c) => c.ok).length;
    const ok = services.code === 0 && report.failed === 0 && optimizer.length > 0 && optimizerPassed === optimizer.length;
    return {
      ok,
      exit: ok ? 0 : services.code || 13,
      detail: `${report.passed}/${report.executed} service checks; optimizer ${optimizerPassed}/${optimizer.length}`,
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
      },
    });
    if (result.code !== 0) break;
  }
  const failed = completed.filter((r) => r.code !== 0);
  const detail = completed
    .map((r) => `${r.key} ${r.report ? `${r.report.passed}/${r.report.executed}` : "no report"}`)
    .join(", ");
  const ok = failed.length === 0 && completed.length === runs.length;
  return { ok, exit: ok ? 0 : 12, detail };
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
  if (mode === "mongo-runtime-self-test") return runMongoRuntimeSelfTest();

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
};
