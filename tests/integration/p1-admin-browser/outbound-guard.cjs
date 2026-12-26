"use strict";

/**
 * P2-H-FIXTURE - reusable outbound-network safeguard for Node processes.
 *
 * Scope and honesty:
 *   This is a PROCESS-LEVEL JavaScript guard. It replaces the small set of
 *   Node APIs through which an application process can open a connection
 *   (`dns.*`, `net.Socket.prototype.connect`, `tls.connect`, global `fetch`).
 *   It is NOT operating-system isolation: a child process that is not started
 *   with this preload (for example the browser) is not covered, and a native
 *   addon that bypasses the Node networking stack would not be covered.
 *
 *   It is used for the backend, the frontend server and the browser driver, so
 *   that server-side image optimisation, SMTP, telemetry and any accidental
 *   application fetch cannot leave the machine during the isolated run.
 *
 * Behaviour:
 *   - loopback destinations (127.0.0.0/8, localhost, *.localhost, ::1) pass;
 *   - every other host is refused with an error whose code is `EP2HGUARD`;
 *   - every decision is appended, as one JSON line, to `P2H_GUARD_LOG` when
 *     that variable is set. Nothing is written when it is unset.
 *
 * Load it with:  NODE_OPTIONS=--require <absolute-path-to-this-file>
 */

const fs = require("node:fs");
const net = require("node:net");
const tls = require("node:tls");
const dns = require("node:dns");

const LOG_PATH = process.env.P2H_GUARD_LOG || "";
const LABEL = process.env.P2H_GUARD_LABEL || `pid${process.pid}`;

function record(entry) {
  if (!LOG_PATH) return;
  try {
    fs.appendFileSync(
      LOG_PATH,
      `${JSON.stringify({ t: new Date().toISOString(), pid: process.pid, label: LABEL, ...entry })}\n`
    );
  } catch {
    /* logging must never change behaviour */
  }
}

function bareHost(host) {
  if (typeof host !== "string") return "";
  let value = host.trim().toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  return value.replace(/\.+$/, "");
}

function isLoopback(host) {
  const value = bareHost(host);
  if (!value) return false;
  if (value === "localhost" || value.endsWith(".localhost")) return true;
  if (value === "::1" || value === "0:0:0:0:0:0:0:1") return true;
  if (value === "127.0.0.1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value);
}

function refusal(kind, host, port) {
  record({ action: "block", kind, host: String(host), port: port ?? null });
  const error = new Error(
    `EP2HGUARD: outbound ${kind} to ${host}${port ? `:${port}` : ""} is blocked by the P2-H-FIXTURE guard`
  );
  error.code = "EP2HGUARD";
  return error;
}

function allow(kind, host, port) {
  record({ action: "allow", kind, host: String(host), port: port ?? null });
}

/* ------------------------------------------------------------------ */
/* DNS                                                                 */
/* ------------------------------------------------------------------ */

const originalLookup = dns.lookup;
dns.lookup = function guardedLookup(hostname, options, callback) {
  let opts = options;
  let cb = callback;
  if (typeof options === "function") {
    cb = options;
    opts = {};
  }
  if (!isLoopback(hostname)) {
    const error = refusal("dns.lookup", hostname);
    process.nextTick(() => cb(error));
    return undefined;
  }
  allow("dns.lookup", hostname);
  return originalLookup.call(this, hostname, opts, cb);
};

const originalPromisesLookup = dns.promises.lookup;
dns.promises.lookup = async function guardedPromisesLookup(hostname, options) {
  if (!isLoopback(hostname)) throw refusal("dns.promises.lookup", hostname);
  allow("dns.promises.lookup", hostname);
  return originalPromisesLookup.call(this, hostname, options);
};

for (const name of [
  "resolve",
  "resolve4",
  "resolve6",
  "resolveAny",
  "resolveCaa",
  "resolveCname",
  "resolveMx",
  "resolveNaptr",
  "resolveNs",
  "resolvePtr",
  "resolveSoa",
  "resolveSrv",
  "resolveTxt",
  "reverse",
]) {
  const original = dns[name];
  if (typeof original !== "function") continue;
  dns[name] = function guardedResolve(hostname, ...rest) {
    const cb = rest[rest.length - 1];
    if (!isLoopback(hostname)) {
      const error = refusal(`dns.${name}`, hostname);
      if (typeof cb === "function") {
        process.nextTick(() => cb(error));
        return undefined;
      }
      throw error;
    }
    allow(`dns.${name}`, hostname);
    return original.call(this, hostname, ...rest);
  };
}

/* ------------------------------------------------------------------ */
/* TCP / TLS                                                           */
/* ------------------------------------------------------------------ */

function connectTarget(args) {
  if (args.length === 0) return null;
  const first = args[0];

  if (typeof first === "object" && first !== null) {
    if (first.path) return { host: null, port: null };
    const port = first.port ?? null;
    if (typeof first.host === "string" && first.host) return { host: first.host, port };
    return { host: "localhost", port };
  }

  if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
    const port = Number(first);
    const host = typeof args[1] === "string" && args[1] ? args[1] : "localhost";
    return { host, port };
  }

  /* Unix socket / Windows named pipe: no network host involved. */
  return { host: null, port: null };
}

const originalSocketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedSocketConnect(...args) {
  const target = connectTarget(args);
  if (target && target.host && !isLoopback(target.host)) {
    const error = refusal("socket.connect", target.host, target.port);
    process.nextTick(() => this.destroy(error));
    return this;
  }
  if (target && target.host) allow("socket.connect", target.host, target.port);
  return originalSocketConnect.apply(this, args);
};

const originalTlsConnect = tls.connect;
tls.connect = function guardedTlsConnect(...args) {
  const target = connectTarget(args);
  if (target && target.host && !isLoopback(target.host)) {
    const error = refusal("tls.connect", target.host, target.port);
    const socket = new tls.TLSSocket(new net.Socket());
    process.nextTick(() => socket.destroy(error));
    return socket;
  }
  if (target && target.host) allow("tls.connect", target.host, target.port);
  return originalTlsConnect.apply(this, args);
};

/* ------------------------------------------------------------------ */
/* fetch                                                               */
/* ------------------------------------------------------------------ */

const originalFetch = globalThis.fetch;
if (typeof originalFetch === "function") {
  globalThis.fetch = function guardedFetch(input, init) {
    let host = "";
    try {
      const raw =
        typeof input === "string" || input instanceof URL
          ? String(input)
          : input && typeof input.url === "string"
            ? input.url
            : "";
      if (raw) host = new URL(raw).hostname;
    } catch {
      host = "";
    }
    if (host && !isLoopback(host)) return Promise.reject(refusal("fetch", host));
    if (host) allow("fetch", host);
    return originalFetch.call(this, input, init);
  };
}

record({ action: "installed", kind: "guard", host: null, port: null });
