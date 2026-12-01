/**
 * P2-E-C1 - hosted API-origin validation (LUM-I73 corrective)
 * ---------------------------------------------------------------------------
 * Regression suite for the two production API-origin guards:
 *
 *   - src/lib/config.ts  - the runtime resolver that produces API_BASE
 *   - next.config.js     - the build-time guard that runs at config load
 *
 * Every case runs in a FRESH Node process with a minimal, explicitly built
 * environment, so no module-cache or inherited-variable contamination can make
 * a case pass by accident. The functions under test are the real production
 * implementations: the resolver is transpiled from the repository's own
 * TypeScript source with the project's own `typescript` compiler (the same
 * technique P2-E used), and the build guard is required directly.
 *
 * No validator logic is re-implemented here. Only synthetic origins are used;
 * no DNS lookup, network request or production endpoint is involved.
 *
 * Run from the repository root (or the isolated verification copy):
 *   node --test tests/p2-api-origin-validation.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const CASE_TIMEOUT_MS = 60_000;

/**
 * Child harness. Receives the target ("resolver" | "buildguard" | "both") and
 * returns JSON. It intentionally contains no validation logic of its own: it
 * only loads the production files and reports what they decided.
 */
const CHILD_HARNESS = `
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");

const root = process.env.P2E_ROOT;
const projectRequire = createRequire(path.join(root, "package.json"));
const ts = projectRequire("typescript");

function readSource(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), "utf8");
}

function loadResolver() {
  const source = readSource("src/lib/config.ts");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "src/lib/config.ts",
  }).outputText;
  const mod = { exports: {} };
  new Function("exports", "module", "require", transpiled)(mod.exports, mod, projectRequire);
  return mod.exports.API_BASE;
}

function loadBuildGuard() {
  const config = projectRequire(path.join(root, "next.config.js"));
  return Boolean(config);
}

const target = process.argv[1];
const result = {};

if (target === "resolver" || target === "both") {
  try {
    result.resolver = { accepted: true, value: loadResolver() };
  } catch (error) {
    result.resolver = { accepted: false, message: String(error && error.message) };
  }
}

if (target === "buildguard" || target === "both") {
  try {
    loadBuildGuard();
    result.buildguard = { accepted: true };
  } catch (error) {
    result.buildguard = { accepted: false, message: String(error && error.message) };
  }
}

process.stdout.write(JSON.stringify(result));
`;

/**
 * Runs one case in a fresh process.
 *
 * Only the variables the case names are provided; everything else from the
 * parent process is deliberately withheld so a stale ANTHROPIC/NETLIFY-style
 * variable on the developer machine cannot change an outcome.
 */
function runCase({ env = {}, target = "both" }) {
  const childEnv = {
    SystemRoot: process.env.SystemRoot ?? "",
    PATH: process.env.PATH ?? "",
    P2E_ROOT: ROOT,
    ...env,
  };

  if (childEnv.SystemRoot === "") delete childEnv.SystemRoot;
  if (childEnv.PATH === "") delete childEnv.PATH;

  const child = spawnSync(process.execPath, ["-e", CHILD_HARNESS, target], {
    cwd: ROOT,
    env: childEnv,
    encoding: "utf8",
    timeout: CASE_TIMEOUT_MS,
  });

  assert.equal(
    child.error,
    undefined,
    `child process failed to run: ${child.error && child.error.message}`
  );
  assert.equal(
    child.status,
    0,
    `child process exited ${child.status}: ${child.stderr}`
  );

  let parsed;
  try {
    parsed = JSON.parse(child.stdout);
  } catch {
    throw new Error(`child did not return JSON. stdout=${child.stdout} stderr=${child.stderr}`);
  }
  return parsed;
}

/** Asserts the one implementation the case targets. */
function assertOutcome(targetName, outcome, expectation, label) {
  assert.ok(outcome, `${label}: ${targetName} produced no result`);

  if (expectation.decision === "accept") {
    assert.equal(
      outcome.accepted,
      true,
      `${label}: ${targetName} should ACCEPT this origin but rejected it: ${outcome.message}`
    );
    return;
  }

  assert.equal(
    outcome.accepted,
    false,
    `${label}: ${targetName} should REJECT this origin but accepted it (value: ${outcome.value ?? "n/a"})`
  );

  if (expectation.reason) {
    assert.match(
      outcome.message,
      expectation.reason,
      `${label}: ${targetName} rejected for an unexpected reason: ${outcome.message}`
    );
  }
}

/**
 * One matrix entry.
 *
 * decision : "accept" | "reject"
 * reason   : required for "reject"; proves the rejection comes from the
 *            intended guard rather than an unrelated failure
 * target   : "resolver" | "buildguard" | "both"
 */
function caseRunner(entry) {
  const { id, env, target = "both", decision, reason, expectedValue } = entry;
  const label = `${id} [${envDescription(env)}]`;
  const observed = runCase({ env, target });
  const expectation = { decision, reason };

  if (target === "resolver" || target === "both") {
    assertOutcome("resolver", observed.resolver, expectation, label);
    if (decision === "accept" && expectedValue !== undefined) {
      assert.equal(
        observed.resolver.value,
        expectedValue,
        `${label}: resolver returned an unexpected API_BASE`
      );
    }
  }

  if (target === "buildguard" || target === "both") {
    assertOutcome("buildguard", observed.buildguard, expectation, label);
  }
}

function envDescription(env) {
  const keys = Object.keys(env).sort();
  if (keys.length === 0) return "no env";
  return keys
    .map((key) => (key === "NEXT_PUBLIC_API_BASE_URL" ? "origin" : `${key}=${env[key]}`))
    .join(", ");
}

const ORIGIN = "NEXT_PUBLIC_API_BASE_URL";
const HOSTED_REASON = /loopback/i;
const HTTPS_REASON = /https/i;
const CREDENTIALS_REASON = /credential/i;
const PURE_ORIGIN_REASON = /pure origin/i;
const MALFORMED_REASON = /not a valid URL/i;
const MISSING_REASON = /Missing required/i;
const PROTOCOL_REASON = /protocol/i;

// ---------------------------------------------------------------------------
// 1. Reconstructed 60-case P2-E matrix
// ---------------------------------------------------------------------------
//
// P2-E recorded the matrix by group (local development, local production,
// hosted, build-time guard) with per-group expectations, not as a literal
// 60-row table. This is a reconstruction from that record plus the LUM-I73
// evidence list. Case identifiers are new and the reconstruction is stated as
// such in the report; no expected outcome was changed to obtain a pass.

const reconstructedMatrix = [
  // A. Local development - no hosted flag, no production mode (11)
  { id: "A01", env: { NODE_ENV: "development" }, target: "resolver", decision: "accept", expectedValue: "http://localhost:5000" },
  { id: "A02", env: { NODE_ENV: "development", [ORIGIN]: "" }, target: "resolver", decision: "accept", expectedValue: "http://localhost:5000" },
  { id: "A03", env: { NODE_ENV: "development", [ORIGIN]: "   " }, target: "resolver", decision: "accept", expectedValue: "http://localhost:5000" },
  { id: "A04", env: { NODE_ENV: "development", [ORIGIN]: "http://localhost:5000" }, target: "resolver", decision: "accept", expectedValue: "http://localhost:5000" },
  { id: "A05", env: { NODE_ENV: "development", [ORIGIN]: "https://api.example.test" }, target: "resolver", decision: "accept", expectedValue: "https://api.example.test" },
  { id: "A06", env: { NODE_ENV: "development", [ORIGIN]: "not a url" }, target: "resolver", decision: "reject", reason: MALFORMED_REASON },
  { id: "A07", env: { NODE_ENV: "development", [ORIGIN]: "https://user:secret@api.example.test" }, target: "resolver", decision: "reject", reason: CREDENTIALS_REASON },
  { id: "A08", env: { NODE_ENV: "development", [ORIGIN]: "https://api.example.test/v1" }, target: "resolver", decision: "reject", reason: PURE_ORIGIN_REASON },
  { id: "A09", env: { NODE_ENV: "development", [ORIGIN]: "https://api.example.test?tenant=1" }, target: "resolver", decision: "reject", reason: PURE_ORIGIN_REASON },
  { id: "A10", env: { NODE_ENV: "development", [ORIGIN]: "https://api.example.test#fragment" }, target: "resolver", decision: "reject", reason: PURE_ORIGIN_REASON },
  { id: "A11", env: { NODE_ENV: "development", [ORIGIN]: "ftp://api.example.test" }, target: "resolver", decision: "reject", reason: PROTOCOL_REASON },

  // B. Local production build - NODE_ENV=production, no hosted flag (7)
  { id: "B01", env: { NODE_ENV: "production" }, target: "resolver", decision: "reject", reason: MISSING_REASON },
  { id: "B02", env: { NODE_ENV: "production", [ORIGIN]: "" }, target: "resolver", decision: "reject", reason: MISSING_REASON },
  { id: "B03", env: { NODE_ENV: "production", [ORIGIN]: "   " }, target: "resolver", decision: "reject", reason: MISSING_REASON },
  { id: "B04", env: { NODE_ENV: "production", [ORIGIN]: "http://localhost:5000" }, target: "resolver", decision: "accept", expectedValue: "http://localhost:5000" },
  { id: "B05", env: { NODE_ENV: "production", [ORIGIN]: "https://api.example.test" }, target: "resolver", decision: "accept", expectedValue: "https://api.example.test" },
  { id: "B06", env: { NODE_ENV: "production", [ORIGIN]: "ftp://api.example.test" }, target: "resolver", decision: "reject", reason: PROTOCOL_REASON },
  { id: "B07", env: { NODE_ENV: "production", [ORIGIN]: "https://user:secret@api.example.test" }, target: "resolver", decision: "reject", reason: CREDENTIALS_REASON },

  // C. Hosted - NETLIFY=true (17)
  { id: "C01", env: { NETLIFY: "true" }, decision: "reject", reason: MISSING_REASON },
  { id: "C02", env: { NETLIFY: "true", [ORIGIN]: "" }, decision: "reject", reason: MISSING_REASON },
  { id: "C03", env: { NETLIFY: "true", [ORIGIN]: "   " }, decision: "reject", reason: MISSING_REASON },
  { id: "C04", env: { NETLIFY: "true", [ORIGIN]: "not a url" }, decision: "reject", reason: MALFORMED_REASON },
  { id: "C05", env: { NETLIFY: "true", [ORIGIN]: "ftp://api.example.test" }, decision: "reject", reason: HTTPS_REASON },
  { id: "C06", env: { NETLIFY: "true", [ORIGIN]: "http://api.example.test" }, decision: "reject", reason: HTTPS_REASON },
  { id: "C07", env: { NETLIFY: "true", [ORIGIN]: "http://localhost:5000" }, decision: "reject", reason: HTTPS_REASON },
  { id: "C08", env: { NETLIFY: "true", [ORIGIN]: "https://localhost" }, decision: "reject", reason: HOSTED_REASON },
  { id: "C09", env: { NETLIFY: "true", [ORIGIN]: "https://127.0.0.1" }, decision: "reject", reason: HOSTED_REASON },
  { id: "C10", env: { NETLIFY: "true", [ORIGIN]: "https://0.0.0.0" }, decision: "reject", reason: HOSTED_REASON },
  { id: "C11", env: { NETLIFY: "true", [ORIGIN]: "https://api.local" }, decision: "reject", reason: HOSTED_REASON },
  { id: "C12", env: { NETLIFY: "true", [ORIGIN]: "https://user:secret@api.example.test" }, decision: "reject", reason: CREDENTIALS_REASON },
  { id: "C13", env: { NETLIFY: "true", [ORIGIN]: "https://api.example.test/v1" }, decision: "reject", reason: PURE_ORIGIN_REASON },
  { id: "C14", env: { NETLIFY: "true", [ORIGIN]: "https://api.example.test?tenant=1" }, decision: "reject", reason: PURE_ORIGIN_REASON },
  { id: "C15", env: { NETLIFY: "true", [ORIGIN]: "https://api.example.test#fragment" }, decision: "reject", reason: PURE_ORIGIN_REASON },
  { id: "C16", env: { NETLIFY: "true", [ORIGIN]: "https://api.example.test" }, decision: "accept" },
  { id: "C17", env: { NETLIFY: "true", [ORIGIN]: "  https://API.EXAMPLE.TEST  " }, decision: "accept" },

  // D. Hosted - VERCEL=1 (9)
  { id: "D01", env: { VERCEL: "1" }, decision: "reject", reason: MISSING_REASON },
  { id: "D02", env: { VERCEL: "1", [ORIGIN]: "http://api.example.test" }, decision: "reject", reason: HTTPS_REASON },
  { id: "D03", env: { VERCEL: "1", [ORIGIN]: "https://localhost." }, decision: "reject", reason: HOSTED_REASON },
  { id: "D04", env: { VERCEL: "1", [ORIGIN]: "https://[::1]" }, decision: "reject", reason: HOSTED_REASON },
  { id: "D05", env: { VERCEL: "1", [ORIGIN]: "https://[::ffff:127.0.0.1]" }, decision: "reject", reason: HOSTED_REASON },
  { id: "D06", env: { VERCEL: "1", [ORIGIN]: "https://127.0.0.2" }, decision: "reject", reason: HOSTED_REASON },
  { id: "D07", env: { VERCEL: "1", [ORIGIN]: "https://api.example.test" }, decision: "accept" },
  { id: "D08", env: { NETLIFY: "false", [ORIGIN]: "http://api.example.test" }, decision: "reject", reason: HTTPS_REASON },
  { id: "D09", env: { VERCEL: "1", [ORIGIN]: "https://localhost" }, decision: "reject", reason: HOSTED_REASON },

  // E. Build-time guard - NETLIFY=true (10)
  { id: "E01", env: { NETLIFY: "true" }, target: "buildguard", decision: "reject", reason: MISSING_REASON },
  { id: "E02", env: { NETLIFY: "true", [ORIGIN]: "http://api.example.test" }, target: "buildguard", decision: "reject", reason: HTTPS_REASON },
  { id: "E03", env: { NETLIFY: "true", [ORIGIN]: "https://127.0.0.1" }, target: "buildguard", decision: "reject", reason: HOSTED_REASON },
  { id: "E04", env: { NETLIFY: "true", [ORIGIN]: "https://0.0.0.0" }, target: "buildguard", decision: "reject", reason: HOSTED_REASON },
  { id: "E05", env: { NETLIFY: "true", [ORIGIN]: "https://user:secret@api.example.test" }, target: "buildguard", decision: "reject", reason: CREDENTIALS_REASON },
  { id: "E06", env: { NETLIFY: "true", [ORIGIN]: "https://api.example.test/v1" }, target: "buildguard", decision: "reject", reason: PURE_ORIGIN_REASON },
  { id: "E07", env: { NETLIFY: "true", [ORIGIN]: "https://api.example.test?tenant=1" }, target: "buildguard", decision: "reject", reason: PURE_ORIGIN_REASON },
  { id: "E08", env: { NETLIFY: "true", [ORIGIN]: "https://api.example.test#fragment" }, target: "buildguard", decision: "reject", reason: PURE_ORIGIN_REASON },
  { id: "E09", env: { NETLIFY: "true", [ORIGIN]: "https://api.example.test" }, target: "buildguard", decision: "accept" },
  { id: "E10", env: { NETLIFY: "true", [ORIGIN]: "https://localhost" }, target: "buildguard", decision: "reject", reason: HOSTED_REASON },

  // F. Build-time guard - HOSTED_BUILD=1 (3)
  { id: "F01", env: { HOSTED_BUILD: "1" }, target: "buildguard", decision: "reject", reason: MISSING_REASON },
  { id: "F02", env: { HOSTED_BUILD: "1", [ORIGIN]: "https://127.0.0.1" }, target: "buildguard", decision: "reject", reason: HOSTED_REASON },
  { id: "F03", env: { HOSTED_BUILD: "1", [ORIGIN]: "https://api.example.test" }, target: "buildguard", decision: "accept" },

  // G. Build-time guard - VERCEL=1 (2)
  { id: "G01", env: { VERCEL: "1", [ORIGIN]: "https://127.0.0.1" }, target: "buildguard", decision: "reject", reason: HOSTED_REASON },
  { id: "G02", env: { VERCEL: "1", [ORIGIN]: "https://api.example.test" }, target: "buildguard", decision: "accept" },

  // H. Build-time guard - local build, no hosted flag, no origin (1)
  { id: "H01", env: {}, target: "buildguard", decision: "accept" },
];

test("P2-E-C1: reconstructed 60-case API-origin matrix", async (t) => {
  assert.equal(
    reconstructedMatrix.length,
    60,
    "the reconstructed matrix must contain exactly 60 cases"
  );

  for (const entry of reconstructedMatrix) {
    await t.test(`${entry.id} rejects/accepted as recorded`, () => {
      caseRunner(entry);
    });
  }
});

// ---------------------------------------------------------------------------
// 2. Expanded loopback-normalisation matrix (the LUM-I73 forms)
// ---------------------------------------------------------------------------

const loopbackNormalisationOrigins = [
  // Hostname forms
  { origin: "https://localhost", note: "bare localhost" },
  { origin: "https://localhost.", note: "single trailing dot" },
  { origin: "https://localhost..", note: "double trailing dot" },
  { origin: "https://LOCALHOST.", note: "uppercase with trailing dot" },
  { origin: "https://sub.localhost", note: "subdomain of localhost" },
  { origin: "https://sub.localhost.", note: "subdomain with trailing dot" },
  { origin: "https://api.localhost.", note: "subdomain with trailing dot" },
  { origin: "https://my.local", note: "existing .local rule" },
  { origin: "https://my.local.", note: ".local with trailing dot" },

  // IPv4 loopback range and parser-normalised equivalents
  { origin: "https://127.0.0.1", note: "canonical IPv4 loopback" },
  { origin: "https://127.0.0.1.", note: "IPv4 loopback with trailing dot" },
  { origin: "https://127.0.0.2", note: "127/8 host" },
  { origin: "https://127.1", note: "short IPv4 loopback" },
  { origin: "https://127.255.255.255", note: "top of 127/8" },
  { origin: "https://2130706433", note: "decimal-encoded loopback" },
  { origin: "https://0x7f000001", note: "hex-encoded loopback" },
  { origin: "https://0177.0.0.1", note: "octal-encoded loopback" },
  { origin: "https://0.0.0.0", note: "IPv4 wildcard" },

  // IPv6 forms (the URL parser compresses and lower-cases these)
  { origin: "https://[::1]", note: "IPv6 loopback" },
  { origin: "https://[0:0:0:0:0:0:0:1]", note: "expanded IPv6 loopback" },
  { origin: "https://[::]", note: "IPv6 unspecified" },
  { origin: "https://[0:0:0:0:0:0:0:0]", note: "expanded IPv6 unspecified" },
  { origin: "https://[::ffff:127.0.0.1]", note: "IPv4-mapped IPv6 loopback (dotted)" },
  { origin: "https://[::ffff:7f00:1]", note: "IPv4-mapped IPv6 loopback (hex)" },
  { origin: "https://[::127.0.0.1]", note: "IPv4-compatible IPv6 loopback" },
];

test("P2-E-C1: expanded loopback-normalisation matrix is rejected by both guards", async (t) => {
  for (const { origin, note } of loopbackNormalisationOrigins) {
    await t.test(`${origin} (${note})`, () => {
      caseRunner({
        id: `N-${origin}`,
        env: { NETLIFY: "true", [ORIGIN]: origin },
        target: "both",
        decision: "reject",
        reason: HOSTED_REASON,
      });
    });
  }
});

// ---------------------------------------------------------------------------
// 3. The correction must not be excessively broad
// ---------------------------------------------------------------------------

const legitimateOrigins = [
  { origin: "https://api.example.test", note: "plain HTTPS origin" },
  { origin: "https://backend.luminedge.example", note: "multi-label HTTPS origin" },
  { origin: "https://127.example.test", note: "hostname that merely starts with 127" },
  { origin: "https://localhost-api.example.test", note: "hostname that merely starts with localhost" },
  { origin: "https://local.example.test", note: "hostname whose label resembles .local" },
  { origin: "https://api.example.test.", note: "FQDN with a trailing dot" },
  { origin: "https://1.2.3.4", note: "routable IPv4 address" },
  { origin: "https://10.0.0.5", note: "private but not loopback" },
  { origin: "https://[::ffff:0a00:1]", note: "IPv4-mapped IPv6 of a non-loopback host" },
  { origin: "https://api.example.test:8443", note: "explicit port" },
];

test("P2-E-C1: legitimate non-loopback hosted origins remain accepted", async (t) => {
  for (const { origin, note } of legitimateOrigins) {
    await t.test(`${origin} (${note})`, () => {
      caseRunner({
        id: `L-${origin}`,
        env: { NETLIFY: "true", [ORIGIN]: origin },
        target: "both",
        decision: "accept",
      });
    });
  }
});

// ---------------------------------------------------------------------------
// 4. Local development keeps working
// ---------------------------------------------------------------------------

test("P2-E-C1: local development keeps its documented behaviour", async (t) => {
  await t.test("absent origin falls back to http://localhost:5000", () => {
    caseRunner({
      id: "DEV-fallback",
      env: { NODE_ENV: "development" },
      target: "resolver",
      decision: "accept",
      expectedValue: "http://localhost:5000",
    });
  });

  await t.test("explicit local loopback origin is usable", () => {
    caseRunner({
      id: "DEV-explicit-loopback",
      env: { NODE_ENV: "development", [ORIGIN]: "http://localhost:5000" },
      target: "resolver",
      decision: "accept",
      expectedValue: "http://localhost:5000",
    });
  });

  await t.test("explicit local 127.0.0.1 origin is usable", () => {
    caseRunner({
      id: "DEV-explicit-127",
      env: { NODE_ENV: "development", [ORIGIN]: "http://127.0.0.1:5000" },
      target: "resolver",
      decision: "accept",
      expectedValue: "http://127.0.0.1:5000",
    });
  });

  await t.test("local production build with an explicit loopback origin is usable", () => {
    caseRunner({
      id: "LOCALPROD-loopback",
      env: { NODE_ENV: "production", [ORIGIN]: "http://localhost:5000" },
      target: "resolver",
      decision: "accept",
      expectedValue: "http://localhost:5000",
    });
  });
});

// ---------------------------------------------------------------------------
// 5. Both guards must agree, including for HOSTED_BUILD-only execution
// ---------------------------------------------------------------------------

const parityEnvGroups = [
  { name: "NETLIFY=true", env: { NETLIFY: "true" } },
  { name: "VERCEL=1", env: { VERCEL: "1" } },
  { name: "HOSTED_BUILD=1", env: { HOSTED_BUILD: "1" } },
];

const parityOrigins = [
  "https://localhost",
  "https://localhost.",
  "https://sub.localhost",
  "https://127.0.0.2",
  "https://[::1]",
  "https://[::ffff:127.0.0.1]",
];

test("P2-E-C1: build-time guard and runtime resolver agree on prohibited hosts", async (t) => {
  for (const group of parityEnvGroups) {
    for (const origin of parityOrigins) {
      await t.test(`${group.name} + ${origin}`, () => {
        const observed = runCase({ env: { ...group.env, [ORIGIN]: origin }, target: "both" });
        assert.equal(
          observed.resolver.accepted,
          observed.buildguard.accepted,
          `${group.name} + ${origin}: resolver accepted=${observed.resolver.accepted} but guard accepted=${observed.buildguard.accepted}`
        );
        assert.equal(
          observed.resolver.accepted,
          false,
          `${group.name} + ${origin}: both guards must reject a loopback origin`
        );
      });
    }
  }

  await t.test("HOSTED_BUILD=1 alone must not bypass the hosted resolver contract", () => {
    const observed = runCase({
      env: { HOSTED_BUILD: "1", [ORIGIN]: "http://api.example.test" },
      target: "both",
    });
    assert.equal(observed.buildguard.accepted, false, "build guard must reject http in a hosted build");
    assert.equal(observed.resolver.accepted, false, "resolver must reject http when only HOSTED_BUILD is set");
  });
});

// ---------------------------------------------------------------------------
// 6. Source-level contracts preserved (cheap structural guards)
// ---------------------------------------------------------------------------

test("P2-E-C1: guards keep their existing contracts and add no dependency", async (t) => {
  const { readFileSync } = await import("node:fs");
  const resolverSource = readFileSync(path.join(ROOT, "src/lib/config.ts"), "utf8");
  const guardSource = readFileSync(path.join(ROOT, "next.config.js"), "utf8");
  const packageJson = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));

  await t.test("resolver still returns a bare origin and rejects credentials/path/query/fragment", () => {
    assert.match(resolverSource, /parsed\.username\s*\|\|\s*parsed\.password/);
    assert.match(resolverSource, /parsed\.pathname/);
    assert.match(resolverSource, /parsed\.search\s*\|\|\s*parsed\.hash/);
    assert.match(resolverSource, /parsed\.protocol\s*!==\s*["']https:["']/);
    assert.match(resolverSource, /return parsed\.origin/);
  });

  await t.test("guard still validates NEXT_PUBLIC_API_BASE_URL at config load", () => {
    assert.match(guardSource, /validateBuildApiOrigin/);
    assert.match(guardSource, /NEXT_PUBLIC_API_BASE_URL/);
    assert.match(guardSource, /https:/);
  });

  await t.test("validation performs no DNS resolution or network access", () => {
    for (const source of [resolverSource, guardSource]) {
      assert.doesNotMatch(source, /node:dns|require\(["']dns["']\)|from ["']dns["']/);
      assert.doesNotMatch(source, /\bfetch\(/);
      assert.doesNotMatch(source, /node:net\b/);
    }
  });

  await t.test("no runtime dependency was added for this correction", () => {
    const dependencies = Object.keys(packageJson.dependencies ?? {});
    assert.deepEqual(
      dependencies.sort(),
      [
        "axios",
        "chart.js",
        "date-fns-tz",
        "framer-motion",
        "html2canvas",
        "js-cookie",
        "jspdf",
        "jspdf-autotable",
        "jwt-decode",
        "next",
        "next-auth",
        "react",
        "react-calendar",
        "react-chartjs-2",
        "react-datepicker",
        "react-dom",
        "react-hook-form",
        "react-hot-toast",
        "react-icons",
        "react-multi-date-picker",
        "recharts",
      ].sort(),
      "the runtime dependency set must match the accepted P2-B manifest"
    );
  });
});

// ---------------------------------------------------------------------------
// 7. IPv4-translated IPv6 (::ffff:0:0/96) - LUM-I76
// ---------------------------------------------------------------------------
//
// `::ffff:0:a.b.c.d` is the deprecated IPv4-translated prefix. The URL parser
// normalises it to `[::ffff:0:hhhh:hhhh]`, whose hextets are
// [0, 0, 0, 0, 0xffff, 0, hi, lo] - distinct from the mapped form
// (hextet 5 = 0xffff). Both guards must judge it by the IPv4 address it embeds,
// while non-prohibited embedded addresses and local development stay accepted.

const translatedIpv6Cases = [
  { origin: "https://[::ffff:0:127.0.0.1]", decision: "reject", note: "translated loopback (dotted-decimal spelling)" },
  { origin: "https://[::ffff:0:7f00:1]", decision: "reject", note: "translated loopback (normalised hex)" },
  { origin: "https://[::ffff:0:127.0.0.2]", decision: "reject", note: "translated address elsewhere in 127/8" },
  { origin: "https://[::ffff:0:7f00:ff]", decision: "reject", note: "translated 127/8 address in hex" },
  { origin: "https://[::ffff:0:0.0.0.0]", decision: "reject", note: "translated embedded unspecified IPv4" },
  { origin: "https://[::ffff:0:0:0]", decision: "reject", note: "translated embedded unspecified in hex" },
  { origin: "https://[::ffff:0:192.0.2.1]", decision: "accept", note: "translated non-prohibited IPv4 (TEST-NET-1)" },
  { origin: "https://[::ffff:0:c000:201]", decision: "accept", note: "translated non-prohibited IPv4 in hex" },
  { origin: "https://[::ffff:127.0.0.1]", decision: "reject", note: "existing mapped loopback control" },
  { origin: "https://[::ffff:7f00:1]", decision: "reject", note: "existing mapped loopback control in hex" },
  { origin: "https://[::127.0.0.1]", decision: "reject", note: "existing compatible loopback control" },
  { origin: "https://api.c1.example.test", decision: "accept", note: "legitimate synthetic HTTPS hostname" },
];

test("P2-SEC-C1: IPv4-translated IPv6 is judged by its embedded address in both guards", async (t) => {
  for (const { origin, decision, note } of translatedIpv6Cases) {
    await t.test(`${origin} (${note})`, () => {
      caseRunner({
        id: `TRANSLATED-${origin}`,
        env: { NETLIFY: "true", [ORIGIN]: origin },
        target: "both",
        decision,
        ...(decision === "reject" ? { reason: HOSTED_REASON } : {}),
      });
    });
  }

  await t.test("local development keeps accepting an explicit translated loopback origin", () => {
    caseRunner({
      id: "DEV-translated-loopback",
      env: { NODE_ENV: "development", [ORIGIN]: "http://[::ffff:0:7f00:1]:5000" },
      target: "resolver",
      decision: "accept",
      expectedValue: "http://[::ffff:0:7f00:1]:5000",
    });
  });
});
