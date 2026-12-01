"use strict";

/**
 * P2-H orchestration.
 *
 * Modes:
 *   --mode preflight   read-only entry gate only
 *   --mode fixture     disposable replica set + fixture A/B + fingerprint equality
 *   --mode services    reconstructed service probes (versions/http/auth/mail/images)
 *   --mode browser     two independent browser runs (full S1-S10 + A1-A2)
 *   --mode self-test   Stage A: preflight + syntax + proxy self-test + copies +
 *                      install + build + fixture A/B + services + one smoke run
 *   --mode all         the complete P2-H-B manifest (self-test evidence is NOT
 *                      reused for acceptance; this re-runs everything)
 *
 * Exit codes: 0 ok, 10 entry gate, 11 setup, 12 browser run, 13 services,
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
const MONGOD = "C:\\Program Files\\MongoDB\\Server\\8.0\\bin\\mongod.exe";
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const NPM_CLI = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");

const EXPECTED = Object.freeze({
  frontendBranch: "feat/production-parity-migration",
  frontendHead: "0c6d45a89ff15cfb800da01dd19bf9600b1746e8",
  frontendParent: "7c69d1b76d26d4aa97e53f1407905a5f3eb84083",
  tracked: 157,
  pages: 48,
  suites: 17,
  support: 3,
  p1Files: 5,
  backendHead: "d86f5b9a56297ac64d154ca4755d8a64df5318bc",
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

function preflight() {
  const checks = [];
  const guard = (name, fn) => {
    try {
      checks.push({ name, ok: true, detail: fn() });
    } catch (error) {
      checks.push({ name, ok: false, detail: error.message });
    }
  };

  guard("canonical frontend branch", () => {
    const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], FRONTEND_ROOT);
    if (branch !== EXPECTED.frontendBranch) throw new Error(branch);
    return branch;
  });
  guard("canonical frontend HEAD", () => {
    const head = git(["rev-parse", "HEAD"], FRONTEND_ROOT);
    if (head !== EXPECTED.frontendHead) throw new Error(head);
    return head;
  });
  guard("parent is the IMG1-C1 commit", () => {
    const parent = git(["rev-parse", "HEAD^"], FRONTEND_ROOT);
    if (parent !== EXPECTED.frontendParent) throw new Error(parent);
    return parent;
  });
  guard("tracked file count", () => {
    const count = git(["ls-files"], FRONTEND_ROOT).split("\n").filter(Boolean).length;
    if (count !== EXPECTED.tracked) throw new Error(String(count));
    return count;
  });
  guard("application page.tsx count", () => {
    const pages = git(["ls-files", "src/app"], FRONTEND_ROOT)
      .split("\n")
      .filter((f) => /^src\/app\/.*page\.tsx$/.test(f));
    if (pages.length !== EXPECTED.pages) throw new Error(String(pages.length));
    return pages.length;
  });
  guard("permanent suite count", () => {
    const suites = git(["ls-files", "tests"], FRONTEND_ROOT)
      .split("\n")
      .filter((f) => /^tests\/[^/]+\.test\.mjs$/.test(f));
    if (suites.length !== EXPECTED.suites) throw new Error(String(suites.length));
    return suites.length;
  });
  guard("test support modules", () => {
    const support = git(["ls-files", "tests/support"], FRONTEND_ROOT).split("\n").filter(Boolean);
    if (support.length !== EXPECTED.support) throw new Error(String(support.length));
    return support.length;
  });
  guard("P1 Admin integration files", () => {
    const p1 = git(["ls-files", "tests/integration/p1-admin-browser"], FRONTEND_ROOT)
      .split("\n")
      .filter(Boolean);
    if (p1.length !== EXPECTED.p1Files) throw new Error(String(p1.length));
    return p1.length;
  });
  guard("P2-H directory is absent before delivery", () => {
    const tracked = git(["ls-files", "tests/integration/p2-h"], FRONTEND_ROOT)
      .split("\n")
      .filter(Boolean);
    if (tracked.length) throw new Error(`tracked ${tracked.length}`);
    return "absent";
  });
  guard("protected application and dependency hashes", () => {
    const files = [
      ["next.config.js", EXPECTED.nextConfigSha],
      ["src/lib/config.ts", EXPECTED.configTsSha],
      ["tests/p2-api-origin-validation.test.mjs", EXPECTED.originSuiteSha],
      ["tests/p2-image-host-policy.test.mjs", EXPECTED.imageSuiteSha],
      ["package.json", EXPECTED.frontendPackageSha],
      ["package-lock.json", EXPECTED.frontendLockSha],
    ];
    for (const [file, expected] of files) {
      const actual = sha256File(path.join(FRONTEND_ROOT, file));
      if (actual !== expected) throw new Error(`${file} ${actual}`);
    }
    return `${files.length} hashes`;
  });
  guard("P1 Admin integration hashes", () => {
    const expected = {
      "verify-p1g-browser.js": "7946EC8AFB03DF326DF0CE4050AC1BBA2B674FACF6FB48EEC3A9583889B4DA6B",
      "fixture.cjs": "1C7300E834C81677E9847859B35903CFE45DBBB8EC3D369E7EC6E6BCAB9F3AA4",
      "run.cjs": "3EB74DC7F6DB901E63181DE9D67818FB5946693BF8099D41088A3DFB8EADB678",
      "outbound-guard.cjs": EXPECTED.guardSha,
      "README.md": "C106D82F8BCFAAE042B30E67475295AAAAA3E0E4AB0C357584D0DA9C28406174",
    };
    for (const [file, expectedSha] of Object.entries(expected)) {
      const actual = sha256File(path.join(FRONTEND_ROOT, "tests/integration/p1-admin-browser", file));
      if (actual !== expectedSha) throw new Error(`${file} ${actual}`);
    }
    return "5 hashes";
  });
  guard("backend repository", () => {
    const head = git(["rev-parse", "HEAD"], BACKEND_DIR);
    if (head !== EXPECTED.backendHead) throw new Error(head);
    if (git(["status", "--porcelain", "--untracked-files=all"], BACKEND_DIR)) throw new Error("dirty");
    return head.slice(0, 7);
  });
  guard("backend dependency hashes", () => {
    for (const [file, expected] of [
      ["package.json", EXPECTED.backendPackageSha],
      ["package-lock.json", EXPECTED.backendLockSha],
    ]) {
      const actual = sha256File(path.join(BACKEND_DIR, file));
      if (actual !== expected) throw new Error(`${file} ${actual}`);
    }
    return "2 hashes";
  });
  guard("frozen reference repository", () => {
    const head = git(["rev-parse", "HEAD"], REFERENCE_DIR);
    if (head !== EXPECTED.referenceHead) throw new Error(head);
    if (git(["status", "--porcelain", "--untracked-files=all"], REFERENCE_DIR)) throw new Error("dirty");
    return head.slice(0, 7);
  });
  guard("committed outbound guard is present", () => {
    const actual = sha256File(GUARD);
    if (actual !== EXPECTED.guardSha) throw new Error(actual);
    return actual.slice(0, 16);
  });
  guard("no unexpected frontend worktree changes", () => {
    const status = git(["status", "--porcelain", "--untracked-files=all"], FRONTEND_ROOT)
      .split("\n")
      .filter(Boolean);
    const offending = status.filter(
      (line) => !line.replace(/^..\s+/, "").startsWith("tests/integration/p2-h/")
    );
    if (offending.length) throw new Error(offending.join(" | "));
    return status.length ? `${status.length} P2-H path(s) only` : "clean";
  });
  guard("authorised P2-H inventory", () => {
    if (!fs.existsSync(HERE)) throw new Error("directory absent");
    const present = fs.readdirSync(HERE).sort();
    const unexpected = present.filter((name) => !AUTHORISED_FILES.includes(name));
    if (unexpected.length) throw new Error(`unexpected: ${unexpected.join(",")}`);
    const missing = AUTHORISED_FILES.filter((name) => !fs.existsSync(path.join(HERE, name)));
    if (missing.length) throw new Error(`missing: ${missing.join(",")}`);
    return present.join(", ");
  });

  const failed = checks.filter((c) => !c.ok);
  summary.stages.entryGate = { ok: failed.length === 0, checks };
  log(`entry gate: ${checks.length - failed.length}/${checks.length}`);
  for (const c of failed) logError(`  FAILED ${c.name}: ${c.detail}`);
  return failed.length === 0;
}

/* ------------------------------------------------------------------ */
/* Disposable MongoDB                                                   */
/* ------------------------------------------------------------------ */

async function startMongo({ root, label }) {
  const port = await freePort();
  const dbpath = path.join(root, `mongo-${label}`);
  fs.mkdirSync(dbpath, { recursive: true });
  const child = startProcess(
    MONGOD,
    ["--dbpath", dbpath, "--port", String(port), "--bind_ip", "127.0.0.1", "--replSet", "p2h", "--quiet"],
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
  return { child, port, dbpath, uri: `mongodb://127.0.0.1:${port}` };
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

async function buildFrontend({ root, frontendCopy, proxyOrigin }) {
  const logPath = path.join(root, "frontend-build.log");
  const result = await runCommand(process.execPath, [path.join(frontendCopy, "node_modules", "next", "dist", "bin", "next"), "build"], {
    cwd: frontendCopy,
    env: {
      ...baseEnv(),
      NEXT_PUBLIC_API_BASE_URL: proxyOrigin,
      NODE_ENV: "production",
    },
    timeoutMs: 900000,
    logPath,
  });
  if (result.code !== 0) throw new Error(`frontend build failed (exit ${result.code})`);
  return logPath;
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

async function main() {
  const args = {};
  for (let i = 2; i < process.argv.length; i += 1) {
    if (process.argv[i].startsWith("--")) {
      const key = process.argv[i].slice(2);
      args[key] = process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[(i += 1)] : "true";
    }
  }
  const mode = args.mode || "preflight";
  const reuse = args.reuse;
  summary.mode = mode;

  if (!preflight()) return 10;
  if (mode === "preflight") return 0;

  const root = reuse || fs.mkdtempSync(path.join(os.tmpdir(), `p2h-a-${mode}-`));
  const profilesBefore = new Set(fs.readdirSync(os.tmpdir()).filter((e) => e.startsWith("p2h-edge-")));
  let mongo = null;
  let proxy = null;
  let exitCode = 0;

  try {
    // Syntax and module-load validation.
    for (const file of ["fixture.cjs", "fault-proxy.cjs", "verify-p2h-browser.js", "verify-p2h-services.cjs", "run.cjs"]) {
      const result = spawnSync(process.execPath, ["--check", path.join(HERE, file)], { encoding: "utf8" });
      if (result.status !== 0) throw new Error(`syntax ${file}: ${result.stderr}`);
    }
    summary.stages.syntax = { ok: true, files: 5 };

    const proxySelf = await runCommand(process.execPath, [PROXY, "--self-test"], {
      cwd: root,
      env: baseEnv(),
      logPath: path.join(root, "proxy-self-test.log"),
    });
    const proxyLog = fs.readFileSync(path.join(root, "proxy-self-test.log"), "utf8");
    if (proxySelf.code !== 0) throw new Error("proxy self-test failed");
    summary.stages.proxySelfTest = { ok: true, output: proxyLog.slice(-2000) };

    let frontendCopy;
    let backendCopy;
    let proxyPort;
    if (reuse) {
      frontendCopy = path.join(reuse, "frontend");
      backendCopy = path.join(reuse, "backend");
      proxyPort = Number(args["proxy-port"]);
      if (!proxyPort) throw new Error("--proxy-port is required with --reuse");
      if (!fs.existsSync(path.join(frontendCopy, "node_modules", "next"))) {
        throw new Error(`reused frontend has no installed next: ${frontendCopy}`);
      }
      summary.stages.copies = { ok: true, reused: true, frontend: frontendCopy, backend: backendCopy };
      summary.stages.install = { ok: true, reused: true };
      summary.stages.build = { ok: true, reused: true };
    } else {
      frontendCopy = path.join(root, "frontend");
      backendCopy = path.join(root, "backend");
      const fr = copyTrackedTree(FRONTEND_ROOT, frontendCopy, ["tests/integration/"]);
      const be = copyTrackedTree(BACKEND_DIR, backendCopy);
      summary.stages.copies = { ok: true, frontend: fr, backend: be };

      proxyPort = await freePort();

      const installBackend = await npm(["ci", "--no-audit", "--no-fund"], backendCopy, path.join(root, "npm-backend.log"));
      if (installBackend.code !== 0) throw new Error("backend npm ci failed");
      const installFrontend = await npm(["ci", "--no-audit", "--no-fund"], frontendCopy, path.join(root, "npm-frontend.log"));
      if (installFrontend.code !== 0) throw new Error("frontend npm ci failed");
      summary.stages.install = { ok: true };

      const proxyOriginBuild = `http://127.0.0.1:${proxyPort}`;
      const buildLog = await buildFrontend({ root, frontendCopy, proxyOrigin: proxyOriginBuild });
      summary.stages.build = { ok: true, log: buildLog };
    }
    const proxyOrigin = `http://127.0.0.1:${proxyPort}`;

    // Disposable database + fixture determinism.
    mongo = await startMongo({ root, label: `main-${Date.now()}` });
    const fixtureA = await generateFixture({ root, runKey: "A", backendCopy, uri: mongo.uri });
    const fixtureB = await generateFixture({ root, runKey: "B", backendCopy, uri: mongo.uri });
    summary.stages.fixture = {
      ok: fixtureA.fingerprint === fixtureB.fingerprint,
      fingerprintA: fixtureA.fingerprint,
      fingerprintB: fixtureB.fingerprint,
      counts: fixtureA.counts,
      checksA: fixtureA.checks.filter((c) => c.ok).length,
      checksB: fixtureB.checks.filter((c) => c.ok).length,
    };
    if (!summary.stages.fixture.ok) throw new Error("fixture fingerprints differ");

    // Services (versions/http/auth/mail) against the same disposable instance.
    const services = await runServices({ root, backendCopy, frontendCopy, uri: mongo.uri, outName: "services" });
    summary.stages.services = {
      ok: services.report && services.report.failed === 0,
      executed: services.report?.executed,
      passed: services.report?.passed,
      failed: services.report?.failed,
      blocked: services.report?.blocked,
      limitations: services.report?.limitations,
    };
    if (!summary.stages.services.ok) exitCode = 13;

    if (mode === "fixture" || mode === "services") {
      // Done after the requested stage.
    } else {
      // Browser: one smoke run for self-test/fixture modes, two full runs for
      // browser/all.
      proxy = createFaultProxy({ upstreamOrigin: "http://127.0.0.1:1", listenPort: proxyPort, label: "p2h" });
      await proxy.listen();

      const smoke = mode === "self-test";
      const phase = smoke ? "smoke" : "all";
      const runs = smoke ? [["A", fixtureA, mongo.uri]] : [["A", fixtureA, mongo.uri], ["B", fixtureB, mongo.uri]];
      for (const [key, fixture, uri] of runs) {
        const result = await runBrowserOnce({
          root,
          runKey: key,
          backendCopy,
          frontendCopy,
          fixture,
          proxyOrigin,
          proxy,
          tokenSource: { uri },
          phase,
        });
        summary.runs.push({ runKey: key, exit: result.code, report: result.report && { ok: result.report.ok, executed: result.report.executed, passed: result.report.passed, failed: result.report.failed, notRun: result.report.notRun } });
        if (result.code !== 0) {
          exitCode = 12;
          break;
        }
      }
    }
  } catch (error) {
    logError(`STAGE FAILED: ${error.stack || error}`);
    summary.error = error.message;
    if (exitCode === 0) exitCode = 11;
  } finally {
    const cleaned = await cleanup({ root, mongo, proxy, profilesBefore, preserveRoot: Boolean(reuse) });
    if (!cleaned) exitCode = 20;
  }

  summary.finishedAt = new Date().toISOString();
  const outPath = path.join(os.tmpdir(), "opencode", "p2h-run-summary.json");
  try {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(summary, null, 2));
    log(`summary: ${outPath}`);
  } catch {}
  log(JSON.stringify(summary, null, 2));
  return exitCode;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error("RUN_FAILED", error.stack || error);
    process.exit(11);
  });
