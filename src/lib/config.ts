/**
 * Authoritative frontend API origin resolver.
 * Ensures the API base URL is explicitly configured, fail-closed against silent
 * fallback to unintended backends, and strictly validated.
 */

/**
 * Loopback/unspecified classification.
 *
 * The checks below work on the hostname the URL parser produced, never on the
 * raw input string. The parser already lower-cases the host, compresses IPv6
 * literals and normalises shortened IPv4 forms (`127.1`, `2130706433`,
 * `0x7f000001`, `0177.0.0.1` all arrive as `127.0.0.1`), but it keeps trailing
 * dots and bracketed IPv6 literals, so both are handled here explicitly.
 *
 * The rule is deliberately narrow: loopback, unspecified and the existing
 * `.local` suffix. It is an origin guard, not a general SSRF filter - a
 * syntactically valid non-loopback origin is not proof that the host is the
 * intended backend.
 */

function isProhibitedIpv4(hostname: string): boolean {
  const parts = hostname.split(".");
  if (parts.length !== 4) {
    // Not a dotted-quad, so not an IPv4 literal. A name such as
    // "127.example.test" or "1.2.3.4.example.test" stays a hostname.
    return false;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    const value = Number(part);
    if (value > 255) return false;
    octets.push(value);
  }
  // 127.0.0.0/8 is the entire IPv4 loopback range.
  return octets[0] === 127;
}

function parseIpv6Hextets(literal: string): number[] | null {
  const inner = literal.slice(1, -1);
  if (!inner) return null;

  const halves = inner.split("::");
  if (halves.length > 2) return null;

  const groupsOf = (part: string): string[] => (part === "" ? [] : part.split(":"));
  const head = groupsOf(halves[0]);
  const tail = halves.length === 2 ? groupsOf(halves[1]) : [];

  const values: number[] = [];
  for (const group of [...head, ...tail]) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    values.push(parseInt(group, 16));
  }

  if (halves.length === 1) {
    return values.length === 8 ? values : null;
  }
  if (values.length > 7) return null;

  const zeros = new Array<number>(8 - values.length).fill(0);
  return [...values.slice(0, head.length), ...zeros, ...values.slice(head.length)];
}

function isProhibitedIpv6(literal: string): boolean {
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

function isProhibitedHost(hostname: string): boolean {
  // Trailing dots are an equivalent spelling of the same name ("localhost."
  // and "localhost.."), and the URL parser preserves them.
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

function resolveApiBase(): string {
  const raw = process.env.NEXT_PUBLIC_API_BASE_URL;
  const hasOrigin = Boolean(raw && raw.trim());

  // A whitespace-only value is the same as no value: it must not select the
  // development fallback in a production build.
  const isHostedDeployment = Boolean(
    process.env.NETLIFY || process.env.VERCEL || process.env.HOSTED_BUILD
  );
  const isHostedProduction =
    isHostedDeployment || (process.env.NODE_ENV === "production" && !hasOrigin);

  if (!hasOrigin) {
    if (isHostedProduction) {
      throw new Error(
        "Missing required environment variable: NEXT_PUBLIC_API_BASE_URL. A valid HTTPS API origin must be configured for production deployment."
      );
    }
    // Local development fallback only when unconfigured in local dev/test
    return "http://localhost:5000";
  }

  const trimmed = String(raw).trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      `Invalid NEXT_PUBLIC_API_BASE_URL: "${trimmed}" is not a valid URL.`
    );
  }

  // Reject embedded credentials
  if (parsed.username || parsed.password) {
    throw new Error(
      "Invalid NEXT_PUBLIC_API_BASE_URL: Embedded credentials (username/password) are not permitted."
    );
  }

  // Reject unexpected path, query strings, and fragments
  if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
    throw new Error(
      "Invalid NEXT_PUBLIC_API_BASE_URL: Must be a pure origin without path, query parameters, or fragment."
    );
  }

  const isLoopback = isProhibitedHost(parsed.hostname);

  if (isHostedDeployment) {
    if (parsed.protocol !== "https:") {
      throw new Error(
        `Invalid NEXT_PUBLIC_API_BASE_URL for hosted deployment: Must use https://, got "${parsed.protocol}".`
      );
    }
    if (isLoopback) {
      throw new Error(
        "Invalid NEXT_PUBLIC_API_BASE_URL for hosted deployment: Loopback or localhost destinations are not allowed."
      );
    }
  } else {
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(
        `Invalid NEXT_PUBLIC_API_BASE_URL protocol: "${parsed.protocol}". Must be http: or https:.`
      );
    }
  }

  return parsed.origin;
}

export const API_BASE = resolveApiBase();
