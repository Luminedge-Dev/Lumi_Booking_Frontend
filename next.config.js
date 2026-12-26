/** @type {import('next').NextConfig} */

/**
 * Loopback/unspecified classification for a hostname produced by the URL
 * parser. Mirrors the predicate in `src/lib/config.ts` so the build-time guard
 * and the runtime resolver make the same decision for the same origin.
 *
 * The URL parser lower-cases the host, compresses IPv6 literals and normalises
 * shortened IPv4 forms, but it preserves trailing dots and bracketed IPv6
 * literals, so both are normalised here.
 */
function isProhibitedIpv4(hostname) {
  const parts = hostname.split(".");
  if (parts.length !== 4) {
    // Not a dotted-quad, so not an IPv4 literal.
    return false;
  }
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    const value = Number(part);
    if (value > 255) return false;
    octets.push(value);
  }
  // 127.0.0.0/8 is the entire IPv4 loopback range.
  return octets[0] === 127;
}

function parseIpv6Hextets(literal) {
  const inner = literal.slice(1, -1);
  if (!inner) return null;

  const halves = inner.split("::");
  if (halves.length > 2) return null;

  const groupsOf = (part) => (part === "" ? [] : part.split(":"));
  const head = groupsOf(halves[0]);
  const tail = halves.length === 2 ? groupsOf(halves[1]) : [];

  const values = [];
  for (const group of [...head, ...tail]) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    values.push(parseInt(group, 16));
  }

  if (halves.length === 1) {
    return values.length === 8 ? values : null;
  }
  if (values.length > 7) return null;

  const zeros = new Array(8 - values.length).fill(0);
  return [...values.slice(0, head.length), ...zeros, ...values.slice(head.length)];
}

function isProhibitedIpv6(literal) {
  const hextets = parseIpv6Hextets(literal);
  if (!hextets) return false;

  // ::1 (loopback) and :: (unspecified).
  if (hextets.slice(0, 7).every((hextet) => hextet === 0)) {
    return hextets[7] === 0 || hextets[7] === 1;
  }

  // IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d) and the
  // deprecated IPv4-translated (::ffff:0:a.b.c.d, ::ffff:0:0/96) forms are
  // judged by the IPv4 address they embed. The translated form carries 0xffff
  // in hextet 4 with hextet 5 zero, so it is a third arrangement rather than a
  // variant of the mapped form.
  const mapped =
    hextets.slice(0, 5).every((hextet) => hextet === 0) && hextets[5] === 0xffff;
  const compatible = hextets.slice(0, 6).every((hextet) => hextet === 0);
  const translated =
    hextets.slice(0, 4).every((hextet) => hextet === 0) &&
    hextets[4] === 0xffff &&
    hextets[5] === 0;
  if (mapped || compatible || translated) {
    const embedded = [
      hextets[6] >> 8,
      hextets[6] & 0xff,
      hextets[7] >> 8,
      hextets[7] & 0xff,
    ].map((octet) => octet & 0xff);
    return embedded[0] === 127 || embedded.every((octet) => octet === 0);
  }

  return false;
}

function isProhibitedHost(hostname) {
  // Trailing dots are an equivalent spelling of the same name.
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) return false;

  if (host.startsWith("[") && host.endsWith("]")) {
    return isProhibitedIpv6(host);
  }

  // localhost and every subdomain of it.
  if (host === "localhost" || host.endsWith(".localhost")) return true;

  // Retained from the reference guard: the canonical loopback address and the
  // IPv4 wildcard. The range and literal checks below cover the rest.
  if (host === "127.0.0.1" || host === "0.0.0.0") return true;

  // Existing rule: any ".local" hostname.
  if (host.endsWith(".local")) return true;

  return isProhibitedIpv4(host);
}

function validateBuildApiOrigin() {
  const isHosted = Boolean(process.env.NETLIFY || process.env.VERCEL || process.env.HOSTED_BUILD);
  const raw = process.env.NEXT_PUBLIC_API_BASE_URL;

  if (isHosted) {
    if (!raw || !raw.trim()) {
      throw new Error(
        "Build-time validation error: Missing required NEXT_PUBLIC_API_BASE_URL in hosted production environment."
      );
    }
    let url;
    try {
      url = new URL(raw.trim());
    } catch {
      throw new Error(`Build-time validation error: NEXT_PUBLIC_API_BASE_URL is not a valid URL: "${raw}".`);
    }
    if (url.protocol !== "https:") {
      throw new Error(`Build-time validation error: NEXT_PUBLIC_API_BASE_URL must use https://, got "${url.protocol}".`);
    }
    if (isProhibitedHost(url.hostname)) {
      throw new Error("Build-time validation error: NEXT_PUBLIC_API_BASE_URL cannot use a localhost/loopback destination in hosted builds.");
    }
    if (url.username || url.password) {
      throw new Error("Build-time validation error: NEXT_PUBLIC_API_BASE_URL must not contain embedded credentials.");
    }
    if ((url.pathname && url.pathname !== "/") || url.search || url.hash) {
      throw new Error("Build-time validation error: NEXT_PUBLIC_API_BASE_URL must be a pure origin without path, query or fragment.");
    }
  } else if (raw && raw.trim()) {
    let url;
    try {
      url = new URL(raw.trim());
    } catch {
      throw new Error(`Build-time validation error: NEXT_PUBLIC_API_BASE_URL is not a valid URL: "${raw}".`);
    }
    if (url.username || url.password) {
      throw new Error("Build-time validation error: NEXT_PUBLIC_API_BASE_URL must not contain embedded credentials.");
    }
    if ((url.pathname && url.pathname !== "/") || url.search || url.hash) {
      throw new Error("Build-time validation error: NEXT_PUBLIC_API_BASE_URL must be a pure origin without path, query or fragment.");
    }
  }
}

validateBuildApiOrigin();

/**
 * Remote image policy (P2-SEC-IMG1-C1).
 *
 * The application renders exactly five remote images, all of them literal
 * constants in tracked source: the four course thumbnails (each referenced on
 * both imgbb hostnames) and the single 404 illustration. No API response, form
 * field or user input can supply an image URL, so this list is closed.
 *
 * Every pattern pins protocol, hostname, port, pathname and search. No wildcard
 * hostname, wildcard pathname or catch-all entry is permitted: an unrelated
 * HTTPS host must be rejected by `/_next/image` rather than fetched.
 */
const COURSE_IMAGE_HOSTS = ["i.ibb.co", "i.ibb.co.com"];
const COURSE_IMAGE_PATHS = [
  "/MPBCMfb/ielts.webp",
  "/4mrhCkN/pte.webp",
  "/SX7t52h/gre.webp",
  "/vjyL3QC/toefl.webp",
];
const NOT_FOUND_IMAGE = {
  hostname: "getpublii.com",
  pathname: "/docs/media/posts/30/404-error-page.png",
};

const remoteImagePatterns = [
  ...COURSE_IMAGE_HOSTS.flatMap((hostname) =>
    COURSE_IMAGE_PATHS.map((pathname) => ({
      protocol: "https",
      hostname,
      port: "",
      pathname,
      search: "",
    }))
  ),
  {
    protocol: "https",
    hostname: NOT_FOUND_IMAGE.hostname,
    port: "",
    pathname: NOT_FOUND_IMAGE.pathname,
    search: "",
  },
];

const nextConfig = {
  images: {
    remotePatterns: remoteImagePatterns,
  },
};

module.exports = nextConfig;
