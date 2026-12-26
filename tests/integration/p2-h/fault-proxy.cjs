"use strict";

/**
 * P2-H loopback fault proxy.
 *
 * One verified upstream. Default is a transparent pass-through. Faults are
 * controlled only through a token-gated loopback control endpoint (never a
 * public/unauthenticated administration route) or by the orchestrator calling
 * the exported functions in-process.
 *
 * The ledger never stores raw credentials, cookies or bodies: it stores a
 * hashed idempotency key and a body SHA-256 only.
 *
 * Self-test:
 *   node fault-proxy.cjs --self-test
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const CONTROL_PATH = "/__p2h/control";
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 16).toUpperCase();
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("control body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function matches(rule, req) {
  if (!rule || (rule.times !== undefined && rule.times <= 0)) return false;
  if (rule.method && rule.method !== req.method) return false;
  const pathname = String(req.url || "").split("?")[0];
  if (rule.pathIncludes && !pathname.includes(rule.pathIncludes)) return false;
  if (rule.pathExcludes && pathname.includes(rule.pathExcludes)) return false;
  if (rule.pathEquals && pathname !== rule.pathEquals) return false;
  return true;
}

function injectedHeaders(req) {
  const origin = req.headers.origin || "";
  return {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...(origin
      ? {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Credentials": "true",
          Vary: "Origin",
        }
      : {}),
  };
}

function createFaultProxy({
  upstreamOrigin,
  listenPort = 0,
  controlToken = crypto.randomBytes(16).toString("hex"),
  ledgerPath = null,
  label = "proxy",
} = {}) {
  if (!upstreamOrigin) throw new Error("fault-proxy: upstreamOrigin is required");
  const assertUpstream = (value) => {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") {
      throw new Error("fault-proxy: upstream must be http://127.0.0.1:<port>");
    }
    return parsed;
  };
  let upstream = assertUpstream(upstreamOrigin);

  const ledger = [];
  const rules = [];
  let seq = 0;
  let scenario = "pass";
  let ledgerStream = ledgerPath ? fs.createWriteStream(ledgerPath, { flags: "a" }) : null;

  function record(entry) {
    seq += 1;
    const row = { seq, label, at: new Date().toISOString(), ...entry };
    ledger.push(row);
    if (ledgerStream) ledgerStream.write(`${JSON.stringify(row)}\n`);
    return row;
  }

  function setScenario(name) {
    scenario = String(name || "pass");
  }

  function setRules(next) {
    rules.length = 0;
    for (const rule of Array.isArray(next) ? next : []) {
      rules.push({ times: 1, ...rule });
    }
    return rules.length;
  }

  function clearRules() {
    rules.length = 0;
  }

  function takeRule(req) {
    for (const rule of rules) {
      if (matches(rule, req)) {
        if (rule.times !== undefined) rule.times -= 1;
        return rule;
      }
    }
    return null;
  }

  const server = http.createServer(async (req, res) => {
    if (req.url === CONTROL_PATH) {
      if (req.headers["x-p2h-control"] !== controlToken) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "forbidden" }));
        return;
      }
      const raw = await parseBody(req).catch(() => Buffer.alloc(0));
      let payload = {};
      try {
        payload = JSON.parse(raw.toString("utf8") || "{}");
      } catch {
        payload = {};
      }
      if (payload.action === "rules") {
        const count = setRules(payload.rules);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, rules: count }));
        return;
      }
      if (payload.action === "clear") {
        clearRules();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, rules: 0 }));
        return;
      }
      if (payload.action === "scenario") {
        setScenario(payload.name);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, scenario }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ledger, rules: rules.length, scenario }));
      return;
    }

    const startedAt = Date.now();
    const bodyChunks = [];
    let bodySize = 0;
    req.on("data", (chunk) => {
      bodySize += chunk.length;
      if (bodySize <= MAX_BODY_BYTES) bodyChunks.push(chunk);
    });
    await new Promise((resolve) => req.on("end", resolve));
    const body = Buffer.concat(bodyChunks);

    const rule = takeRule(req);
    const mode = rule ? rule.mode || "pass" : "pass";
    const idempotencyKey = String(req.headers["idempotency-key"] || "");
    const base = {
      scenario: (rule && rule.scenario) || scenario,
      method: req.method,
      path: String(req.url || "").split("?")[0],
      mode,
      injected: mode === "respond" || mode === "failBeforeForward",
      idempotencyKeyHash: idempotencyKey ? sha256(idempotencyKey) : null,
      bodySha256: body.length ? sha256(body) : null,
      bodyBytes: body.length,
    };

    if (mode === "failBeforeForward") {
      record({ ...base, status: "transport-reset", upstreamStatus: null, durationMs: Date.now() - startedAt });
      req.socket.destroy();
      return;
    }

    if (mode === "respond") {
      const status = rule.status || 503;
      const payload =
        rule.body === undefined
          ? { message: "Injected response (P2-H fault proxy).", code: "P2H_INJECTED" }
          : rule.body;
      const text = typeof payload === "string" ? payload : JSON.stringify(payload);
      record({ ...base, status, upstreamStatus: null, durationMs: Date.now() - startedAt });
      res.writeHead(status, injectedHeaders(req));
      res.end(text);
      return;
    }

    const headers = { ...req.headers };
    delete headers.host;
    delete headers["content-length"];
    delete headers["accept-encoding"];
    headers.host = upstream.host;
    if (body.length) headers["content-length"] = String(body.length);

    const upstreamReq = http.request(
      {
        protocol: "http:",
        hostname: upstream.hostname,
        port: upstream.port,
        method: req.method,
        path: req.url,
        headers,
      },
      (upstreamRes) => {
        const status = upstreamRes.statusCode || 0;
        const finish = () => {
          record({
            ...base,
            status,
            upstreamStatus: status,
            durationMs: Date.now() - startedAt,
            setCookieCount: Array.isArray(upstreamRes.headers["set-cookie"])
              ? upstreamRes.headers["set-cookie"].length
              : upstreamRes.headers["set-cookie"]
              ? 1
              : 0,
          });
        };

        if (mode === "dropAfterForward") {
          upstreamRes.resume();
          upstreamRes.on("end", () => {
            finish();
            // The backend has handled the request (and may have committed).
            // The client never receives the response: a genuine lost response.
            req.socket.destroy();
          });
          return;
        }

        if (mode === "delay") {
          // Buffer the complete upstream response and release it after the
          // delay. The upstream request was dispatched immediately, so a
          // duplicate-submission test observes one in-flight mutation.
          const chunks = [];
          upstreamRes.on("data", (chunk) => chunks.push(chunk));
          upstreamRes.on("end", () => {
            const delayMs = Math.max(0, Number(rule.delayMs || 1500));
            setTimeout(() => {
              finish();
              res.writeHead(status, upstreamRes.headers);
              res.end(Buffer.concat(chunks));
            }, delayMs);
          });
          return;
        }

        res.writeHead(status, upstreamRes.headers);
        upstreamRes.pipe(res);
        upstreamRes.on("end", finish);
      }
    );

    upstreamReq.on("error", (error) => {
      record({
        ...base,
        status: "upstream-error",
        upstreamStatus: null,
        error: error.code || "error",
        durationMs: Date.now() - startedAt,
      });
      if (!res.headersSent) {
        res.writeHead(502, injectedHeaders(req));
        res.end(JSON.stringify({ message: "P2-H upstream error", code: error.code || "ERROR" }));
      } else {
        res.destroy();
      }
    });

    upstreamReq.end(body);
  });

  return {
    server,
    controlPath: CONTROL_PATH,
    controlToken,
    ledger,
    rules,
    setRules,
    clearRules,
    setScenario,
    setUpstream(origin) {
      upstream = assertUpstream(origin);
      return upstream.origin;
    },
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(listenPort, "127.0.0.1", () => {
          resolve({ port: server.address().port, origin: `http://127.0.0.1:${server.address().port}` });
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => {
          if (ledgerStream) ledgerStream.end(resolve);
          else resolve();
        });
      });
    },
  };
}

/* ------------------------------------------------------------------ */
/* Self-test                                                            */
/* ------------------------------------------------------------------ */

async function selfTest() {
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });

  let hits = 0;
  const upstream = http.createServer((req, res) => {
    hits += 1;
    if (req.url === "/slow") {
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, slow: true }));
      }, 100);
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, hits }));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;

  const proxy = createFaultProxy({
    upstreamOrigin: `http://127.0.0.1:${upstreamPort}`,
    controlToken: "selftest",
    label: "selftest",
  });
  const { port } = await proxy.listen();
  const origin = `http://127.0.0.1:${port}`;

  const call = async (method, pathname, options = {}) => {
    const res = await fetch(`${origin}${pathname}`, {
      method,
      headers: options.headers || {},
      body: options.body,
    }).catch((error) => ({ error }));
    if (res.error) return { error: res.error.code || res.error.name };
    const text = await res.text();
    return { status: res.status, text };
  };

  try {
    const pass = await call("GET", "/pass");
    check("pass-through returns upstream 200", pass.status === 200 && /"ok":true/.test(pass.text));

    proxy.setRules([{ method: "GET", pathEquals: "/injected", mode: "respond", status: 503, body: { code: "P2H_INJECTED" } }]);
    const injected = await call("GET", "/injected");
    check("injected response is 503", injected.status === 503 && /P2H_INJECTED/.test(injected.text));
    check("injection did not reach upstream", (await call("GET", "/pass")).status === 200 && hits === 2);

    proxy.setRules([{ method: "GET", pathEquals: "/slow", mode: "delay", delayMs: 350 }]);
    const started = Date.now();
    const delayed = await call("GET", "/slow");
    const elapsed = Date.now() - started;
    check("delayed response >= 300ms", delayed.status === 200 && elapsed >= 300, elapsed);

    proxy.setRules([{ method: "PATCH", pathIncludes: "/commit", mode: "dropAfterForward" }]);
    const beforeHits = hits;
    const dropped = await call("PATCH", "/commit", { body: "{}" });
    check("lost response looks like a transport error", Boolean(dropped.error));
    check("lost response still reached upstream", hits === beforeHits + 1);

    proxy.setRules([{ method: "POST", pathEquals: "/blocked", mode: "failBeforeForward" }]);
    const beforeFail = hits;
    const failed = await call("POST", "/blocked", { body: "{}" });
    check("pre-forward failure is a transport error", Boolean(failed.error));
    check("pre-forward failure did not reach upstream", hits === beforeFail);

    const ledger = proxy.ledger;
    check("ledger records every attempt", ledger.length >= 6, ledger.length);
    check(
      "ledger distinguishes injected from real responses",
      ledger.some((r) => r.injected === true) && ledger.some((r) => r.injected === false && r.upstreamStatus === 200)
    );
    check(
      "ledger stores no raw idempotency key",
      ledger.every((r) => !("idempotencyKey" in r))
    );
    const controlForbidden = await fetch(`${origin}${CONTROL_PATH}`).then((r) => r.status);
    check("control endpoint rejects missing token", controlForbidden === 403);

    const failures = checks.filter((c) => !c.ok);
    console.log(JSON.stringify({ ok: failures.length === 0, checks, ledger: ledger.length }, null, 2));
    return failures.length === 0 ? 0 : 1;
  } finally {
    await proxy.close();
    await new Promise((resolve) => upstream.close(resolve));
  }
}

module.exports = { createFaultProxy, CONTROL_PATH };

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes("--self-test")) {
    selfTest()
      .then((code) => process.exit(code))
      .catch((error) => {
        console.error("SELFTEST_FAILED", error);
        process.exit(1);
      });
  } else {
    console.error("usage: node fault-proxy.cjs --self-test");
    process.exit(2);
  }
}
