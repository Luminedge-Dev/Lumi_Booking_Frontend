/**
 * P2-SEC-IMG1-C1 - remote image-host policy (image-optimizer allowlist)
 * ---------------------------------------------------------------------------
 * Regression suite for `images.remotePatterns` in `next.config.js`.
 *
 * The application renders five remote images, all literal constants in tracked
 * source: four course thumbnails referenced on two imgbb hostnames (eight URLs)
 * plus one 404 illustration. The policy must permit exactly those nine URLs and
 * nothing else - no wildcard hostname, no wildcard pathname, no catch-all.
 *
 * The oracle is the framework's own implementation: `matchRemotePattern` and
 * `hasRemoteMatch` from the installed Next.js version (the same functions the
 * image optimizer uses to accept or reject an `url` query parameter). No
 * matcher is re-implemented here, and the expected policy is defined
 * independently below rather than read back from the file under test.
 *
 * Every assertion is pure computation over URL strings. Nothing is fetched:
 * no DNS lookup, no socket, no request to imgbb, getpublii or any other host.
 *
 * Run from the repository root (or an isolated verification copy):
 *   node --test tests/p2-image-host-policy.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const projectRequire = createRequire(path.join(ROOT, "package.json"));

// `next.config.js` validates NEXT_PUBLIC_API_BASE_URL when it loads. This suite
// is about images, so hosted-build detection is cleared first: a developer
// shell that happens to export NETLIFY must not turn a config load into an
// unrelated build-time failure. Only this test process is affected.
for (const key of ["NETLIFY", "VERCEL", "HOSTED_BUILD"]) {
  delete process.env[key];
}

const nextConfig = projectRequire(path.join(ROOT, "next.config.js"));
const { matchRemotePattern, hasRemoteMatch } = projectRequire(
  "next/dist/shared/lib/match-remote-pattern"
);

const patterns = nextConfig?.images?.remotePatterns;

// ---------------------------------------------------------------------------
// Independently defined expected policy and inventory.
// ---------------------------------------------------------------------------
const EXPECTED_HOSTS = ["i.ibb.co", "i.ibb.co.com"];
const EXPECTED_COURSE_PATHS = [
  "/MPBCMfb/ielts.webp",
  "/4mrhCkN/pte.webp",
  "/SX7t52h/gre.webp",
  "/vjyL3QC/toefl.webp",
];
const EXPECTED_NOT_FOUND = {
  hostname: "getpublii.com",
  pathname: "/docs/media/posts/30/404-error-page.png",
};

const APPROVED_URLS = [
  ...EXPECTED_HOSTS.flatMap((hostname) =>
    EXPECTED_COURSE_PATHS.map((pathname) => `https://${hostname}${pathname}`)
  ),
  `https://${EXPECTED_NOT_FOUND.hostname}${EXPECTED_NOT_FOUND.pathname}`,
];

const EXPECTED_PATTERN_KEYS = [
  ...EXPECTED_HOSTS.flatMap((hostname) =>
    EXPECTED_COURSE_PATHS.map(
      (pathname) => `https|${hostname}|${pathname}|""`
    )
  ),
  `https|${EXPECTED_NOT_FOUND.hostname}|${EXPECTED_NOT_FOUND.pathname}|""`,
];

// Source files that hold the image literals actually rendered by the app.
const IMAGE_SOURCE_FILES = [
  "src/app/(withDashboard)/dashboard/courses/page.tsx",
  "src/app/(withDashboard)/dashboard/mockType/page.tsx",
  "src/app/not-found.tsx",
  "src/data/courses2.ts",
  "src/components/courses.ts",
];

const IMAGE_URL_RE =
  /https:\/\/[^\s"'`<>()]+\.(?:webp|png|jpg|jpeg|gif|svg|avif)/gi;

const asUrl = (value) => new URL(value);
const matchesAnyPattern = (value) =>
  patterns.some((pattern) => matchRemotePattern(pattern, asUrl(value)));
const keyOf = (pattern) =>
  `${String(pattern.protocol).replace(/:$/, "")}|${pattern.hostname}|${pattern.pathname}|${JSON.stringify(pattern.search)}`;

// Preconditions: if the config has no usable pattern array every test below
// fails loudly rather than silently passing on an empty list.
assert.ok(Array.isArray(patterns), "images.remotePatterns must be an array");

// ---------------------------------------------------------------------------
// 1. Policy shape - drift detection.
// ---------------------------------------------------------------------------
test("next.config.js keeps an images.remotePatterns array", () => {
  assert.ok(Array.isArray(patterns));
  assert.equal(patterns.length > 0, true);
});

test("policy contains exactly nine remote patterns", () => {
  assert.equal(
    patterns.length,
    9,
    `expected 9 patterns (8 course + 1 not-found), found ${patterns.length}`
  );
});

test("every pattern uses the https protocol", () => {
  for (const pattern of patterns) {
    assert.equal(
      String(pattern.protocol).replace(/:$/, ""),
      "https",
      `pattern ${keyOf(pattern)} does not pin https`
    );
  }
});

test("every pattern pins the default HTTPS port", () => {
  for (const pattern of patterns) {
    assert.equal(
      pattern.port,
      "",
      `pattern ${keyOf(pattern)} must declare port: "" (default 443 only)`
    );
  }
});

test("every pattern forbids query strings", () => {
  for (const pattern of patterns) {
    assert.equal(
      pattern.search,
      "",
      `pattern ${keyOf(pattern)} must declare search: "" (no query string)`
    );
  }
});

test("every pattern declares an exact, non-wildcard hostname", () => {
  for (const pattern of patterns) {
    assert.equal(typeof pattern.hostname, "string");
    assert.equal(pattern.hostname.length > 0, true);
    assert.equal(
      pattern.hostname.includes("*"),
      false,
      `wildcard hostname reintroduced: ${pattern.hostname}`
    );
  }
});

test("every pattern declares an exact, non-wildcard pathname", () => {
  for (const pattern of patterns) {
    assert.equal(typeof pattern.pathname, "string");
    assert.equal(pattern.pathname.startsWith("/"), true);
    assert.equal(
      pattern.pathname.includes("*"),
      false,
      `wildcard pathname reintroduced: ${pattern.pathname}`
    );
  }
});

test("no pattern permits arbitrary subdomains of an approved host", () => {
  const approved = new Set([...EXPECTED_HOSTS, EXPECTED_NOT_FOUND.hostname]);
  for (const pattern of patterns) {
    assert.equal(
      approved.has(pattern.hostname),
      true,
      `unexpected hostname in policy: ${pattern.hostname}`
    );
    assert.equal(
      pattern.hostname.startsWith("."),
      false,
      `subdomain wildcard form reintroduced: ${pattern.hostname}`
    );
  }
});

test("approved hostnames are exactly the three tracked image hosts", () => {
  const actual = [...new Set(patterns.map((pattern) => pattern.hostname))].sort();
  const expected = [...EXPECTED_HOSTS, EXPECTED_NOT_FOUND.hostname].sort();
  assert.deepEqual(actual, expected);
});

test("each imgbb host covers exactly the four course-image paths", () => {
  for (const hostname of EXPECTED_HOSTS) {
    const paths = patterns
      .filter((pattern) => pattern.hostname === hostname)
      .map((pattern) => pattern.pathname)
      .sort();
    assert.deepEqual(paths, [...EXPECTED_COURSE_PATHS].sort(), hostname);
  }
});

test("the exact nine expected patterns are present with no duplicates", () => {
  const actual = patterns.map(keyOf).sort();
  assert.deepEqual(actual, [...EXPECTED_PATTERN_KEYS].sort());
});

test("unrelated image options remain unchanged", () => {
  const images = nextConfig.images;
  assert.notEqual(images.dangerouslyAllowSVG, true, "SVG optimisation must stay disabled");
  assert.equal(images.unoptimized, undefined);
  assert.equal(images.loader, undefined);
  assert.equal(images.localPatterns, undefined);
  assert.equal(images.domains, undefined);
});

// ---------------------------------------------------------------------------
// 2. Every approved URL is permitted by the real matcher.
// ---------------------------------------------------------------------------
for (const url of APPROVED_URLS) {
  test(`approved image URL is permitted: ${url}`, () => {
    assert.equal(matchesAnyPattern(url), true, `${url} is no longer permitted`);
    assert.equal(hasRemoteMatch([], patterns, asUrl(url)), true);
  });
}

// ---------------------------------------------------------------------------
// 3. Unapproved URLs are rejected by the real matcher.
// ---------------------------------------------------------------------------
test("rejects an unapproved hostname", () => {
  assert.equal(matchesAnyPattern("https://images.example.test/MPBCMfb/ielts.webp"), false);
});

test("rejects a similar-looking hostname (suffix attack)", () => {
  assert.equal(matchesAnyPattern("https://i.ibb.co.example.test/MPBCMfb/ielts.webp"), false);
  assert.equal(matchesAnyPattern("https://i.ibb.coo/MPBCMfb/ielts.webp"), false);
});

test("rejects a lookalike registrable domain", () => {
  assert.equal(matchesAnyPattern("https://noti.ibb.co/MPBCMfb/ielts.webp"), false);
  assert.equal(matchesAnyPattern("https://i.ibb.com/MPBCMfb/ielts.webp"), false);
});

test("rejects an unapproved subdomain of an approved hostname", () => {
  assert.equal(matchesAnyPattern("https://cdn.i.ibb.co/MPBCMfb/ielts.webp"), false);
  assert.equal(matchesAnyPattern("https://a.i.ibb.co.com/MPBCMfb/ielts.webp"), false);
});

test("rejects the http protocol on an approved host and path", () => {
  assert.equal(matchesAnyPattern("http://i.ibb.co/MPBCMfb/ielts.webp"), false);
  assert.equal(hasRemoteMatch([], patterns, new URL("http://i.ibb.co/MPBCMfb/ielts.webp")), false);
});

test("rejects a custom HTTPS port on an approved host and path", () => {
  assert.equal(matchesAnyPattern("https://i.ibb.co:8443/MPBCMfb/ielts.webp"), false);
});

test("rejects an unapproved path on an approved host", () => {
  assert.equal(matchesAnyPattern("https://i.ibb.co/MPBCMfb/other.webp"), false);
  assert.equal(matchesAnyPattern("https://i.ibb.co/"), false);
});

test("rejects a nested path appended to an approved path", () => {
  assert.equal(matchesAnyPattern("https://i.ibb.co/MPBCMfb/ielts.webp/extra"), false);
  assert.equal(matchesAnyPattern("https://i.ibb.co/vjyL3QC/ielts.webp"), false);
});

test("path case is not silently broadened", () => {
  const exact = patterns.find(
    (pattern) =>
      pattern.hostname === "i.ibb.co" && pattern.pathname === "/MPBCMfb/ielts.webp"
  );
  assert.ok(exact, "the i.ibb.co/ielts.webp pattern must exist");
  const variant = "https://i.ibb.co/MPBCMfb/IELTS.webp";
  // Derive the installed matcher's case behaviour from the matcher itself,
  // then require the aggregate decision to agree with it.
  const caseSensitive = !matchRemotePattern(exact, asUrl(variant));
  assert.equal(
    matchesAnyPattern(variant),
    !caseSensitive,
    "aggregate decision disagrees with the framework matcher's case behaviour"
  );
});

test("rejects an unexpected query string on an approved URL", () => {
  assert.equal(matchesAnyPattern("https://i.ibb.co/MPBCMfb/ielts.webp?v=2"), false);
  assert.equal(matchesAnyPattern(`https://${EXPECTED_NOT_FOUND.hostname}${EXPECTED_NOT_FOUND.pathname}?v=2`), false);
});

test("rejects a non-approved path on getpublii.com", () => {
  assert.equal(matchesAnyPattern("https://getpublii.com/docs/media/posts/30/other.png"), false);
  assert.equal(matchesAnyPattern("https://getpublii.com/"), false);
});

test("still accepts the approved URL with an explicit default port", () => {
  // WHATWG URL normalises :443 away, so this must remain permitted.
  const url = asUrl("https://i.ibb.co:443/MPBCMfb/ielts.webp");
  assert.equal(url.port, "");
  assert.equal(matchesAnyPattern("https://i.ibb.co:443/MPBCMfb/ielts.webp"), true);
});

test("still accepts a host-case variant normalised by the URL parser", () => {
  const url = asUrl("https://I.IBB.CO/MPBCMfb/ielts.webp");
  assert.equal(url.hostname, "i.ibb.co");
  assert.equal(matchesAnyPattern("https://I.IBB.CO/MPBCMfb/ielts.webp"), true);
});

// ---------------------------------------------------------------------------
// 4. Source coverage - the rendered literals stay inside the policy.
// ---------------------------------------------------------------------------
test("every remote image literal in tracked source is permitted", () => {
  const found = new Set();
  for (const relativePath of IMAGE_SOURCE_FILES) {
    const source = fs.readFileSync(path.join(ROOT, relativePath), "utf8");
    for (const match of source.match(IMAGE_URL_RE) ?? []) {
      found.add(match);
    }
  }
  assert.equal(
    found.size >= APPROVED_URLS.length,
    true,
    `expected at least ${APPROVED_URLS.length} source literals, found ${found.size}`
  );
  for (const url of found) {
    assert.equal(matchesAnyPattern(url), true, `source image URL is not permitted: ${url}`);
  }
});
