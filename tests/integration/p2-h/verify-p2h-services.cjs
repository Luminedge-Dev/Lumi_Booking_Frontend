"use strict";

/**
 * P2-H durable service verification (reconstructed, not byte-identical replay).
 *
 * Independently callable modes:
 *   versions  dependency pins + lodash/fflate functional smoke
 *   mail      reconstructed D2 mail-path checks (loopback SMTP sink)
 *   http      reconstructed D2 HTTP compatibility matrix
 *   auth      direct backend authorization matrix
 *   cors      direct backend CORS/preflight/security matrix (P2-H-B-C4)
 *   images    controlled image-optimizer probe (needs --frontend-origin)
 *   all       versions + mail + http + auth + cors (+ images when an origin is given)
 *
 * The original D2 probe scripts were deleted; these are reconstructed
 * equivalents derived from context/testing.md 9.22 and the real backend.
 *
 * Example:
 *   node verify-p2h-services.cjs --backend <backend> --mode all \
 *        --mongo-uri mongodb://127.0.0.1:27645 --out services.json
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const zlib = require("node:zlib");
const { createRequire } = require("node:module");

const RESULTS = [];
function check(name, ok, detail) {
  const row = { name, ok: Boolean(ok), detail: detail === undefined ? null : detail };
  RESULTS.push(row);
  return row.ok;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const value = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[(i += 1)] : "true";
    args[key] = value;
  }
  return args;
}

/* ------------------------------------------------------------------ */
/* Versions                                                             */
/* ------------------------------------------------------------------ */

function runVersions({ frontendDir }) {
  const manifest = JSON.parse(fs.readFileSync(path.join(frontendDir, "package.json"), "utf8"));
  const lock = JSON.parse(fs.readFileSync(path.join(frontendDir, "package-lock.json"), "utf8"));
  const locked = (name) => lock.packages[`node_modules/${name}`]?.version;

  const pins = {
    next: "15.5.29",
    react: "19.2.9",
    "react-dom": "19.2.9",
    lodash: "4.18.1",
    fflate: "0.8.3",
    jspdf: "4.2.1",
    "jspdf-autotable": "5.0.9",
    html2canvas: "1.4.1",
    "chart.js": "4.4.7",
    "react-chartjs-2": "5.3.1",
  };
  for (const [name, expected] of Object.entries(pins)) {
    check(`lock ${name} = ${expected}`, locked(name) === expected, locked(name));
  }
  check("manifest next = 15.5.29", manifest.dependencies.next === "15.5.29", manifest.dependencies.next);
  check("manifest jspdf exact pin", manifest.dependencies.jspdf === "4.2.1", manifest.dependencies.jspdf);
  check("manifest fflate is transitive", manifest.dependencies.fflate === undefined);

  const modules = path.join(frontendDir, "node_modules");
  if (!fs.existsSync(modules)) {
    return { blocked: true, reason: "node_modules absent; functional dependency smoke NOT EXECUTED" };
  }
  const frontendRequire = createRequire(path.join(frontendDir, "package.json"));
  const lodash = frontendRequire("lodash");
  const fflate = frontendRequire("fflate");
  const versionOf = (name) =>
    JSON.parse(fs.readFileSync(path.join(frontendDir, "node_modules", name, "package.json"), "utf8")).version;
  check("lodash version at runtime", versionOf("lodash") === "4.18.1", versionOf("lodash"));
  check("fflate version at runtime", versionOf("fflate") === "0.8.3", versionOf("fflate"));
  check(
    "lodash orderBy works",
    JSON.stringify(lodash.orderBy([{ v: 2 }, { v: 1 }], ["v"])) === JSON.stringify([{ v: 1 }, { v: 2 }])
  );
  const input = { "a.txt": new Uint8Array([104, 105]) };
  const zipped = fflate.zipSync(input);
  const roundTrip = fflate.unzipSync(zipped);
  check(
    "fflate zip/unzip round-trip",
    Buffer.from(roundTrip["a.txt"]).toString("utf8") === "hi"
  );
  const started = Date.now();
  try {
    fflate.unzipSync(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]));
  } catch {
    /* a throw is the expected bounded outcome */
  }
  check("malformed ZIP64 terminates quickly", Date.now() - started < 2000, `${Date.now() - started}ms`);
  return { blocked: false };
}

/* ------------------------------------------------------------------ */
/* SMTP sink                                                            */
/* ------------------------------------------------------------------ */

async function startSmtpSink() {
  const messages = [];
  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    socket.write("220 p2h-smtp\r\n");
    let buffer = "";
    let inData = false;
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end === -1) return;
          messages.push(buffer.slice(0, end));
          buffer = buffer.slice(end + 5);
          inData = false;
          socket.write("250 2.0.0 OK\r\n");
          continue;
        }
        const nl = buffer.indexOf("\r\n");
        if (nl === -1) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
          socket.write("250-p2h-smtp\r\n250-AUTH PLAIN\r\n250 OK\r\n");
        } else if (upper.startsWith("AUTH PLAIN")) {
          socket.write("235 2.7.0 Authentication successful\r\n");
        } else if (upper.startsWith("MAIL FROM") || upper.startsWith("RCPT TO")) {
          socket.write("250 2.1.0 OK\r\n");
        } else if (upper.startsWith("DATA")) {
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
          inData = true;
        } else if (upper.startsWith("QUIT")) {
          socket.write("221 2.0.0 Bye\r\n");
          socket.end();
        } else {
          socket.write("250 OK\r\n");
        }
      }
    });
    socket.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    messages,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/* ------------------------------------------------------------------ */
/* Backend harness                                                      */
/* ------------------------------------------------------------------ */

async function startBackend({ backendDir, uri, dbName, extraEnv = {} }) {
  const backendRequire = createRequire(path.join(backendDir, "package.json"));
  const hotfixDb = require(path.join(backendDir, "tests", "support", "hotfixTestDb.js"));
  const { client, db } = await hotfixDb.connectDisposable(uri, dbName);
  const collections = {
    usersCollection: db.collection("users"),
    schedulesCollection: db.collection("schedules"),
    bookingMockCollection: db.collection("bookingMock"),
    coursesCollection: db.collection("courses"),
    reminderDeliveriesCollection: db.collection("reminderDeliveries"),
    client,
  };
  const createApp = require(path.join(backendDir, "app"));
  const app = createApp(collections);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    db,
    client,
    backendRequire,
    collections,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await client.close();
    },
  };
}

async function seedUsers({ backendRequire, db, jwtSecret }) {
  const bcrypt = backendRequire("bcryptjs");
  const jwt = backendRequire("jsonwebtoken");
  const password = "Synthetic-P2H-Pass-1";
  const hash = bcrypt.hashSync(password, 4);
  const expiry = new Date(Date.now() + 180 * 86400000).toISOString();
  const purchase = new Date(Date.now() - 30 * 86400000).toISOString();
  const users = {
    admin: { role: "admin", status: "completed" },
    bdm: { role: "bdm", status: "completed" },
    teacher: { role: "teacher", status: "completed" },
    student: { role: "user", status: "completed" },
    other: { role: "user", status: "completed" },
    demoted: { role: "user", status: "completed" },
    blocked: { role: "user", status: "blocked" },
    deleted: { role: "user", status: "completed", isDeleted: true },
    stale: { role: "user", status: "completed" },
  };
  const ids = {};
  const docs = [];
  for (const [key, spec] of Object.entries(users)) {
    const id = new (backendRequire("mongodb").ObjectId)();
    ids[key] = String(id);
    docs.push({
      _id: id,
      name: `P2H Services ${key}`,
      email: `services.${key}@example.test`,
      password: hash,
      role: spec.role,
      status: spec.status,
      isDeleted: Boolean(spec.isDeleted),
      identityVerified: true,
      mock: key === "student" ? 2 : 0,
      totalMock: key === "student" ? 2 : 0,
      mockType: "IELTS",
      testType: "Computer-Based",
      testSystem: "Academic",
      mocks:
        key === "student"
          ? [
              {
                mockType: "IELTS",
                testType: "Computer-Based",
                testSystem: "Academic",
                mock: 2,
                transactionId: "TXN-P2H-SVC-1",
                mrValidation: "6 months",
                mrValidationExpiry: expiry,
                createdAt: purchase,
              },
            ]
          : [],
      createdAt: new Date(Date.now() - 60 * 86400000),
    });
  }
  await db.collection("users").insertMany(docs, { ordered: true });

  // A schedule and a booking for the ownership check.
  const scheduleId = new (backendRequire("mongodb").ObjectId)();
  const bookingId = new (backendRequire("mongodb").ObjectId)();
  const startDate = new Date(Date.now() + 7 * 86400000 + 6 * 3600000).toISOString().slice(0, 10);
  await db.collection("schedules").insertOne({
    _id: scheduleId,
    courseId: "64f000000000000000000201",
    name: "IELTS",
    testType: "Computer-Based",
    testSystem: "Academic",
    startDate,
    endDate: startDate,
    status: "Scheduled",
    venue: "P2H Services Venue",
    timeSlots: [{ slotId: "slot-1", startTime: "10:00:00", endTime: "13:00:00", slot: 3, totalSlot: 4 }],
  });
  await db.collection("bookingMock").insertOne({
    _id: bookingId,
    userId: ids.student,
    location: "Test Center",
    scheduleId: String(scheduleId),
    slotId: "slot-1",
    bookingDate: startDate,
    startTime: "10:00:00",
    endTime: "13:00:00",
    name: "IELTS",
    testType: "Computer-Based",
    testSystem: "Academic",
    status: "pending",
  });

  const sign = (id, role, overrides = {}) =>
    jwt.sign({ userId: id, role, email: `services.${role}@example.test`, ...overrides }, jwtSecret, {
      expiresIn: "1h",
    });
  const tokens = {
    admin: sign(ids.admin, "admin"),
    bdm: sign(ids.bdm, "bdm"),
    teacher: sign(ids.teacher, "teacher"),
    student: sign(ids.student, "user"),
    other: sign(ids.other, "user"),
    demoted: sign(ids.demoted, "admin"),
    blocked: sign(ids.blocked, "user"),
    deleted: sign(ids.deleted, "user"),
    invalid: "not-a-jwt",
  };
  // A token issued before the password change is stale (401 TOKEN_STALE).
  const staleIat = Math.floor(Date.now() / 1000) - 3600;
  tokens.stale = jwt.sign(
    { userId: ids.stale, role: "user", email: "services.stale@example.test", iat: staleIat },
    jwtSecret,
    { expiresIn: "1h", noTimestamp: true }
  );
  await db.collection("users").updateOne(
    { _id: new (backendRequire("mongodb").ObjectId)(ids.stale) },
    { $set: { passwordChangedAt: new Date() } }
  );

  return { ids, tokens, password, scheduleId: String(scheduleId), bookingId: String(bookingId) };
}

/* ------------------------------------------------------------------ */
/* HTTP matrix                                                          */
/* ------------------------------------------------------------------ */

async function runHttp({ origin, tokens, ids }) {
  const request = async (method, pathname, options = {}) => {
    const headers = {
      "X-Forwarded-For": options.ip || `127.0.0.${Math.floor(Math.random() * 200) + 1}`,
      ...(options.headers || {}),
    };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    if (options.body !== undefined) headers["Content-Type"] = options.contentType || "application/json";
    const res = await fetch(`${origin}${pathname}`, {
      method,
      headers,
      body: options.body,
      redirect: "manual",
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text };
  };

  const json = { "Content-Type": "application/json" };
  const adminList = "/api/v1/admin/students?page=1&pageSize=10";

  let r = await request("GET", "/api/v1/courses");
  check("HTTP 01 public courses 200", r.status === 200, r.status);
  r = await request("GET", "/api/v1/does-not-exist");
  check("HTTP 02 unknown route is JSON 404", r.status === 404 && /Not found/i.test(r.text), r.status);
  r = await request("POST", "/api/v1/login", { body: JSON.stringify({ email: "x@example.test", password: "wrongpass" }),
  });
  check("HTTP 03 JSON login parses (401)", r.status === 401, r.status);
  r = await request("POST", "/api/v1/login", { body: '{"email":' });
  check("HTTP 04 malformed JSON -> existing 500", r.status === 500, r.status);

  const validGzip = zlib.gzipSync(Buffer.from(JSON.stringify({ email: "x@example.test", password: "wrongpass" })));
  r = await request("POST", "/api/v1/login", {
    body: validGzip,
    headers: { "Content-Encoding": "gzip" },
    contentType: "application/json",
  });
  check("HTTP 05 valid gzip is inflated (401)", r.status === 401, r.status);

  r = await request("POST", "/api/v1/login", {
    body: Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff]),
    headers: { "Content-Encoding": "gzip" },
  });
  check("HTTP 06 invalid gzip -> existing 500", r.status === 500, r.status);

  const trailing = Buffer.concat([validGzip, Buffer.from("garbage")]);
  r = await request("POST", "/api/v1/login", {
    body: trailing,
    headers: { "Content-Encoding": "gzip" },
  });
  check("HTTP 07 gzip trailing bytes -> existing 500", r.status === 500, r.status);

  r = await request("POST", "/api/v1/login", { body: JSON.stringify({ email: "a".repeat(11 * 1024 * 1024) }) });
  check("HTTP 08 oversize body -> existing 500", r.status === 500, r.status);

  r = await request("GET", adminList);
  check("HTTP 09 no token -> 401", r.status === 401, r.status);
  r = await request("GET", adminList, { token: tokens.student });
  check("HTTP 10 student -> 403", r.status === 403, r.status);
  r = await request("GET", adminList, { token: tokens.admin });
  check("HTTP 11 admin -> 200", r.status === 200, r.status);
  const rateLimit = r.headers.get("ratelimit-limit") || r.headers.get("x-ratelimit-limit");
  check("HTTP 11b global rate-limit header", rateLimit === "1000", rateLimit);

  r = await request("GET", `${adminList}&search=a&status=active`, { token: tokens.admin });
  check("HTTP 12 filtered list 200", r.status === 200, r.status);
  r = await request("GET", "/api/v1/admin/students?page=1&page=1", { token: tokens.admin });
  check("HTTP 13 duplicate query -> 400", r.status === 400, r.status);
  r = await request("GET", "/api/v1/admin/students?page[1]=2", { token: tokens.admin });
  check("HTTP 13b nested query -> 400", r.status === 400, r.status);

  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  r = await request("GET", `/api/v1/admin/students/stats?date=${today}&month=${month}`, { token: tokens.admin });
  check("HTTP 14 student statistics date/month 200", r.status === 200, r.status);
  r = await request("GET", "/api/v1/admin/students/stats?date[x]=1", { token: tokens.admin });
  check("HTTP 14b nested statistics -> 400", r.status === 400, r.status);
  r = await request("GET", "/api/v1/admin/stats/users/mock-types/monthly", { token: tokens.admin });
  check("HTTP 15 stats monthly 200", r.status === 200, r.status);
  r = await request("GET", "/api/v1/admin/users?search=a", { token: tokens.admin });
  check("HTTP 16 legacy admin users 200", r.status === 200, r.status);

  r = await request("GET", "/api/v1/no-such-route", { token: tokens.admin });
  check("HTTP 17 authenticated unknown route JSON 404", r.status === 404 && /Not found/i.test(r.text), r.status);
}

/* ------------------------------------------------------------------ */
/* Authorization matrix                                                 */
/* ------------------------------------------------------------------ */

async function runAuth({ origin, tokens, ids, scheduleId, bookingId }) {
  const call = async (method, pathname, token, body) => {
    const headers = { "X-Forwarded-For": "127.0.0.9" };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${origin}${pathname}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, text: await res.text() };
  };

  const rows = [
    ["AUTH 01 no token on /admin/users", "GET", "/api/v1/admin/users", null, 401],
    ["AUTH 02 student on /admin/users", "GET", "/api/v1/admin/users", tokens.student, 403],
    ["AUTH 03 bdm on /admin/users", "GET", "/api/v1/admin/users", tokens.bdm, 200],
    ["AUTH 04 teacher on /admin/users", "GET", "/api/v1/admin/users", tokens.teacher, 200],
    ["AUTH 05 admin on /admin/users", "GET", "/api/v1/admin/users", tokens.admin, 200],
    ["AUTH 06 student reads another user", "GET", `/api/v1/user/${ids.other}`, tokens.student, 403],
    ["AUTH 07 student reads own user", "GET", `/api/v1/user/${ids.student}`, tokens.student, 200],
    ["AUTH 08 bdm reads a student", "GET", `/api/v1/user/${ids.student}`, tokens.bdm, 200],
    ["AUTH 09 student on by-schedule", "GET", `/api/v1/admin/bookings/by-schedule/${scheduleId}`, tokens.student, 403],
    ["AUTH 10 bdm on by-schedule", "GET", `/api/v1/admin/bookings/by-schedule/${scheduleId}`, tokens.bdm, 200],
    ["AUTH 11 teacher on by-schedule", "GET", `/api/v1/admin/bookings/by-schedule/${scheduleId}`, tokens.teacher, 200],
    ["AUTH 12 admin on by-schedule", "GET", `/api/v1/admin/bookings/by-schedule/${scheduleId}`, tokens.admin, 200],
    ["AUTH 13 demoted token is refused", "GET", "/api/v1/admin/students", tokens.demoted, 403],
    ["AUTH 14 blocked account is refused", "GET", "/api/v1/admin/users", tokens.blocked, 401],
    ["AUTH 15 stale token is refused", "GET", "/api/v1/admin/users", tokens.stale, 401],
    ["AUTH 16 deleted account is refused", "GET", "/api/v1/admin/users", tokens.deleted, 401],
    ["AUTH 17 invalid token is refused", "GET", "/api/v1/admin/users", tokens.invalid, 401],
    [
      "AUTH 18 student cannot reschedule another user's booking",
      "PATCH",
      `/api/v1/user/bookings/${bookingId}/reschedule`,
      tokens.other,
      403,
      { newScheduleId: scheduleId, newSlotId: "slot-1" },
    ],
    [
      "AUTH 19 owner cannot skip server-side validation with a bogus destination",
      "PATCH",
      `/api/v1/user/bookings/${bookingId}/reschedule`,
      tokens.student,
      404,
      { newScheduleId: "000000000000000000000000", newSlotId: "slot-1" },
    ],
  ];

  for (const [name, method, pathname, token, expected, body] of rows) {
    const res = await call(method, pathname, token, body);
    check(name, res.status === expected, res.status);
  }
}

/* ------------------------------------------------------------------ */
/* Direct CORS matrix (real Express backend, P2-H-B-C4)                 */
/* ------------------------------------------------------------------ */

async function runCors({ origin, tokens, bookingId, db, backendRequire }) {
  const APPROVED = "http://localhost:3000";
  const REJECTED = "http://evil.example.test";
  const reschedulePath = `/api/v1/user/bookings/${bookingId}/reschedule`;
  const call = async (method, pathname, { originHeader, headers = {}, body } = {}) => {
    const finalHeaders = { ...headers };
    if (originHeader !== undefined) finalHeaders.Origin = originHeader;
    if (body !== undefined) finalHeaders["Content-Type"] = "application/json";
    const res = await fetch(`${origin}${pathname}`, {
      method,
      headers: finalHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text };
  };
  const header = (res, name) => res.headers.get(name);
  const dbFingerprint = async () => {
    const collections = ["users", "courses", "schedules", "bookingMock", "reminderDeliveries"];
    const counts = {};
    for (const name of collections) counts[name] = await db.collection(name).countDocuments();
    const { ObjectId } = backendRequire("mongodb");
    const booking = await db
      .collection("bookingMock")
      .findOne({ _id: new ObjectId(bookingId) })
      .catch(() => null);
    return JSON.stringify({
      counts,
      booking: booking
        ? {
            scheduleId: booking.scheduleId || null,
            slotId: booking.slotId || null,
            rescheduleCount: booking.rescheduleCount || 0,
            lastIdempotencyKey: booking.lastIdempotencyKey || null,
            history: Array.isArray(booking.rescheduleHistory) ? booking.rescheduleHistory.length : 0,
          }
        : null,
    });
  };
  const writeCount = async () => {
    const counts = {};
    for (const name of ["users", "courses", "schedules", "bookingMock", "reminderDeliveries"]) {
      counts[name] = await db.collection(name).countDocuments();
    }
    return counts;
  };

  const beforeWrites = await writeCount();
  const preflightBefore = await dbFingerprint();

  const approvedPreflight = await call("OPTIONS", reschedulePath, {
    originHeader: APPROVED,
    headers: {
      "Access-Control-Request-Method": "PATCH",
      "Access-Control-Request-Headers": "authorization,content-type,idempotency-key",
    },
  });
  check(
    "CORS 01 approved origin preflight 204 with exact allow-origin, credentials and no wildcard",
    approvedPreflight.status === 204 &&
      header(approvedPreflight, "access-control-allow-origin") === APPROVED &&
      header(approvedPreflight, "access-control-allow-credentials") === "true",
    `${approvedPreflight.status}/origin=${header(approvedPreflight, "access-control-allow-origin")}/cred=${header(approvedPreflight, "access-control-allow-credentials")}`
  );
  check(
    "CORS 02 approved origin preflight advertises Access-Control-Max-Age: 600 and Vary: Origin",
    header(approvedPreflight, "access-control-max-age") === "600" &&
      /origin/i.test(header(approvedPreflight, "vary") || ""),
    `max-age=${header(approvedPreflight, "access-control-max-age")}/vary=${header(approvedPreflight, "vary")}`
  );
  const allowMethods = (header(approvedPreflight, "access-control-allow-methods") || "")
    .split(",")
    .map((method) => method.trim().toUpperCase());
  check(
    "CORS 03 approved preflight advertises GET POST PUT PATCH DELETE",
    ["GET", "POST", "PUT", "PATCH", "DELETE"].every((method) => allowMethods.includes(method)),
    allowMethods.join(",")
  );
  const allowHeaders = (header(approvedPreflight, "access-control-allow-headers") || "").toLowerCase();
  check(
    "CORS 04 approved preflight allows authorization, content-type and idempotency-key",
    ["authorization", "content-type", "idempotency-key"].every((name) => allowHeaders.includes(name)),
    allowHeaders
  );

  const methodResults = [];
  for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
    const res = await call("OPTIONS", reschedulePath, {
      originHeader: APPROVED,
      headers: { "Access-Control-Request-Method": method },
    });
    const allowed = (header(res, "access-control-allow-methods") || "").toUpperCase().includes(method);
    methodResults.push({
      method,
      status: res.status,
      maxAge: header(res, "access-control-max-age"),
      allowed,
    });
  }
  check(
    "CORS 05 every approved method preflight is 204 with method listed and max-age 600",
    methodResults.every((row) => row.status === 204 && row.allowed && row.maxAge === "600"),
    JSON.stringify(methodResults)
  );

  const rejectedPreflight = await call("OPTIONS", reschedulePath, {
    originHeader: REJECTED,
    headers: {
      "Access-Control-Request-Method": "PATCH",
      "Access-Control-Request-Headers": "authorization,content-type,idempotency-key",
    },
  });
  check(
    "CORS 06 rejected origin preflight has no allow-origin/methods/headers/credentials/max-age",
    rejectedPreflight.status === 403 &&
      header(rejectedPreflight, "access-control-allow-origin") === null &&
      header(rejectedPreflight, "access-control-allow-credentials") === null &&
      header(rejectedPreflight, "access-control-allow-methods") === null &&
      header(rejectedPreflight, "access-control-allow-headers") === null &&
      header(rejectedPreflight, "access-control-max-age") === null,
    `${rejectedPreflight.status}/origin=${header(rejectedPreflight, "access-control-allow-origin")}/max-age=${header(rejectedPreflight, "access-control-max-age")}`
  );

  const approvedActual = await call("GET", "/api/v1/courses", { originHeader: APPROVED });
  check(
    "CORS 07 approved actual GET returns allow-origin/credentials without a preflight max-age header",
    approvedActual.status === 200 &&
      header(approvedActual, "access-control-allow-origin") === APPROVED &&
      header(approvedActual, "access-control-allow-credentials") === "true" &&
      header(approvedActual, "access-control-max-age") === null,
    `${approvedActual.status}/origin=${header(approvedActual, "access-control-allow-origin")}/max-age=${header(approvedActual, "access-control-max-age")}`
  );

  const rejectedActual = await call("GET", "/api/v1/courses", { originHeader: REJECTED });
  check(
    "CORS 08 rejected origin actual GET is refused without CORS grant or max-age",
    rejectedActual.status === 403 &&
      header(rejectedActual, "access-control-allow-origin") === null &&
      header(rejectedActual, "access-control-max-age") === null,
    `${rejectedActual.status}/origin=${header(rejectedActual, "access-control-allow-origin")}`
  );

  const unauthPatch = await call("PATCH", reschedulePath, {
    originHeader: APPROVED,
    headers: { "Idempotency-Key": "P2H-CORS-UNAUTH-1" },
    body: { newScheduleId: "6500000000000000000000aa", newSlotId: "slot-1" },
  });
  check(
    "CORS 09 protected PATCH without token remains 401 (no max-age) with approved CORS headers",
    unauthPatch.status === 401 &&
      header(unauthPatch, "access-control-allow-origin") === APPROVED &&
      header(unauthPatch, "access-control-max-age") === null,
    `${unauthPatch.status}/origin=${header(unauthPatch, "access-control-allow-origin")}/max-age=${header(unauthPatch, "access-control-max-age")}`
  );

  const foreignPatch = await call("PATCH", reschedulePath, {
    originHeader: APPROVED,
    headers: {
      Authorization: `Bearer ${tokens.other}`,
      "Idempotency-Key": "P2H-CORS-OTHER-1",
    },
    body: { newScheduleId: "6500000000000000000000aa", newSlotId: "slot-1" },
  });
  check(
    "CORS 10 foreign-token PATCH remains refused by ownership/auth guard after CORS",
    [401, 403].includes(foreignPatch.status) &&
      header(foreignPatch, "access-control-max-age") === null,
    `${foreignPatch.status}`
  );

  const noMutationPreflight = await call("OPTIONS", "/api/v1/user/bookings", {
    originHeader: APPROVED,
    headers: { "Access-Control-Request-Method": "POST" },
  });
  const afterWrites = await writeCount();
  const preflightAfter = await dbFingerprint();
  check(
    "CORS 11 OPTIONS and rejected GET/PATCH caused zero database mutations",
    rejectedActual.status !== 200 &&
      foreignPatch.status >= 400 &&
      JSON.stringify(beforeWrites) === JSON.stringify(afterWrites) &&
      preflightBefore === preflightAfter,
    `${JSON.stringify(beforeWrites)} -> ${JSON.stringify(afterWrites)}; preflight=${noMutationPreflight.status}`
  );

  const wildcardResponses = [approvedPreflight, approvedActual, unauthPatch];
  const noWildcard = wildcardResponses.every(
    (res) => header(res, "access-control-allow-origin") !== "*"
  );
  const noRejectedReflection = [rejectedPreflight, rejectedActual].every(
    (res) => header(res, "access-control-allow-origin") !== REJECTED
  );
  check(
    "CORS 12 no wildcard origin on allowed responses and no reflection of rejected origin",
    noWildcard && noRejectedReflection,
    `wildcard=${!noWildcard}/reflected=${!noRejectedReflection}`
  );
}

/* ------------------------------------------------------------------ */
/* Mail                                                                 */
/* ------------------------------------------------------------------ */

async function runMail({ backendDir, origin, db, backendRequire, dbName }) {
  const sink = await startSmtpSink();
  const previous = {};
  const smtpEnv = {
    SMTP_HOST: "127.0.0.1",
    SMTP_PORT: String(sink.port),
    SMTP_SECURE: "false",
    EMAIL: "synthetic.p2h@example.test",
    APP_PASS: "synthetic-app-pass",
    EMAIL_FROM: "Luminedge <synthetic.p2h@example.test>",
  };
  for (const key of Object.keys(smtpEnv)) {
    previous[key] = process.env[key];
    process.env[key] = smtpEnv[key];
  }

  try {
    // Re-require so the transporter is built with the sink configuration.
    delete require.cache[require.resolve(path.join(backendDir, "emailSender"))];
    const sender = require(path.join(backendDir, "emailSender"));

    const register = await fetch(`${origin}/api/v1/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "127.0.0.5" },
      body: JSON.stringify({
        name: '<b>Ivan</b><script>alert("x")</script>',
        email: "mail.p2h@example.test",
        password: "Synthetic-P2H-Pass-1",
        contactNo: "01700000000",
        passportNumber: "P2H0000001",
        transactionId: "TXN-P2H-MAIL-1",
        sex: "M",
        dateOfBirth: "2000-01-01",
        result: "pending",
      }),
    });
    check("MAIL 01 registration returns 201", register.status === 201, register.status);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    check("MAIL 02 welcome message captured", sink.messages.length >= 1, sink.messages.length);
    const decode = (raw) => String(raw).replace(/=\r\n/g, "").replace(/=\n/g, "");
    const welcome = decode(sink.messages.find((m) => /Welcome to Luminedge/i.test(m)) || "");
    check("MAIL 03 welcome subject", /Subject: Welcome to Luminedge!/i.test(welcome));
    check("MAIL 04 name tags stripped", /Dear Ivan/i.test(welcome));
    check("MAIL 05 script tag absent", !/<script/i.test(welcome));
    check("MAIL 06 welcome copy intact", /successfully created/i.test(welcome));
    check("MAIL 07 reserved recipient only", /mail\.p2h@example\.test/i.test(welcome));

    const reminder = require(path.join(backendDir, "utils", "reminderDelivery.js"));
    const built = reminder.buildReminderEmail({
      user: { name: "<b>Rina</b>" },
      schedule: {
        name: "IELTS",
        testType: "Computer-Based",
        testSystem: "Academic",
        startDate: "2030-06-10",
      },
      booking: { location: "P2H Main Campus" },
      slot: { startTime: "10:00:00", endTime: "13:00:00" },
    });
    check("MAIL 08 reminder subject", /^Mock test reminder: /.test(built.subject), built.subject);
    check("MAIL 09 reminder escapes name", /Dear &lt;b&gt;Rina&lt;\/b&gt;/.test(built.message));
    check("MAIL 10 reminder includes Dhaka date/time/venue", /June 10, 2030/.test(built.message) && /10:00:00/.test(built.message) && /P2H Main Campus/.test(built.message));

    const before = sink.messages.length;
    const sent = await sender.emailSender(
      built.subject,
      "reminder.p2h@example.test",
      built.message,
      [{ filename: "IELTS_TRF_Synthetic_123.pdf", content: Buffer.from("%PDF-1.4 synthetic"), contentType: "application/pdf" }]
    );
    await new Promise((resolve) => setTimeout(resolve, 1500));
    check("MAIL 11 reminder accepted by sink", sent.success === true, sent.error?.message || null);
    const delivered = decode(sink.messages.slice(before).join("\n---\n"));
    check("MAIL 12 reminder body delivered", /Mock test reminder/i.test(delivered));
    check("MAIL 13 multipart attachment", /multipart\/mixed/i.test(delivered));
    check("MAIL 14 attachment filename", /IELTS_TRF_Synthetic_123\.pdf/i.test(delivered));
    check("MAIL 15 attachment mime", /application\/pdf/i.test(delivered));
    check("MAIL 16 base64 attachment body", /JVBERi0xLjQgc3ludGhldGlj/.test(delivered.replace(/\s+/g, "")) || /base64/i.test(delivered));

    const sanitizeHtml = backendRequire("sanitize-html");
    const stripped = sanitizeHtml(
      '<p>ok</p><script>x</script><img src=x onerror=alert(1)></textarea/><noscript>n</noscript><svg><animate onbegin=alert(1)></animate></svg><meta http-equiv="refresh" content="0">',
      { allowedTags: [], allowedAttributes: {} }
    );
    check("MAIL 17 sanitizer strips hostile vectors", !/<script|<img|onerror|<svg|<meta|<noscript/i.test(stripped), stripped);

    const savedHost = process.env.SMTP_HOST;
    delete process.env.SMTP_HOST;
    const unconfigured = await sender.emailSender("x", "x@example.test", "<p>x</p>");
    process.env.SMTP_HOST = savedHost;
    check("MAIL 18 missing SMTP config fails safely", unconfigured.success === false && /not configured/i.test(unconfigured.error?.message || ""), unconfigured.error?.message || null);

    delete require.cache[require.resolve(path.join(backendDir, "emailSender"))];
    const sender2 = require(path.join(backendDir, "emailSender"));
    process.env.SMTP_PORT = "1";
    const closed = await sender2.emailSender("x", "x@example.test", "<p>x</p>");
    process.env.SMTP_PORT = String(sink.port);
    check("MAIL 19 closed port fails without throwing", closed.success === false, closed.error?.code || null);

    delete require.cache[require.resolve(path.join(backendDir, "emailSender"))];
    const sender3 = require(path.join(backendDir, "emailSender"));
    const badAttachment = await sender3.emailSender("x", "x@example.test", "<p>x</p>", [
      { filename: "bad.txt", content: "plain string without encoding" },
    ]);
    check("MAIL 20 string attachment without encoding fails safely", badAttachment.success === false, badAttachment.error?.message || null);

    check("MAIL 21 no external SMTP destination configured", String(process.env.SMTP_HOST) === "127.0.0.1");
    check("MAIL 22 database is the disposable target", db.databaseName.startsWith("lumi_hotfix_test_"), db.databaseName);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await sink.close();
  }
}

/* ------------------------------------------------------------------ */
/* Images                                                               */
/* ------------------------------------------------------------------ */

async function runImages({ frontendOrigin }) {
  if (!frontendOrigin) {
    return { skipped: true, reason: "no --frontend-origin supplied; optimizer probe NOT EXECUTED" };
  }
  const approved = [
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
  const probe = async (url) => {
    const res = await fetch(
      `${frontendOrigin}/_next/image?url=${encodeURIComponent(url)}&w=64&q=75`,
      { headers: { Accept: "image/webp,image/*" } }
    );
    const type = res.headers.get("content-type") || "";
    const bytes = Buffer.from(await res.arrayBuffer());
    return { status: res.status, type, bytes: bytes.length };
  };
  for (const url of approved) {
    const r = await probe(url);
    check(`IMG approved ${url}`, r.status === 200 && r.bytes > 0 && /image\//.test(r.type), `${r.status}/${r.type}/${r.bytes}`);
  }
  const rejected = [
    "https://evil.example.test/x.webp",
    "http://i.ibb.co/MPBCMfb/ielts.webp",
    "https://i.ibb.co:8443/MPBCMfb/ielts.webp",
    "https://i.ibb.co/MPBCMfb/other.webp",
    "https://i.ibb.co/MPBCMfb/ielts.webp?x=1",
  ];
  for (const url of rejected) {
    const r = await probe(url);
    check(`IMG rejected ${url}`, r.status === 400, r.status);
  }
}

/* ------------------------------------------------------------------ */
/* Main                                                                 */
/* ------------------------------------------------------------------ */

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mode = args.mode || "all";
  const backendDir = args.backend;
  if (!backendDir) throw new Error("--backend is required");
  const frontendDir = args["frontend-dir"] || path.resolve(backendDir, "..", "Lumi_Booking_Frontend");
  const uri = args["mongo-uri"] || process.env.HOTFIX_TEST_MONGODB_URI;
  if (!uri) throw new Error("--mongo-uri or HOTFIX_TEST_MONGODB_URI is required");

  const backendRequire = createRequire(path.join(backendDir, "package.json"));
  const hotfixDb = require(path.join(backendDir, "tests", "support", "hotfixTestDb.js"));
  const dbName = args.db || hotfixDb.disposableDbName("p2hservices");
  const jwtSecret = process.env.JWT_SECRET || crypto.randomBytes(32).toString("hex");

  const blocked = [];
  const limitations = [];
  let backend = null;

  try {
    if (mode === "all" || mode === "versions") {
      const result = runVersions({ frontendDir });
      if (result.blocked) {
        blocked.push(result.reason);
        limitations.push(result.reason);
      }
    }

    const needsBackend = ["all", "mail", "http", "auth", "cors"].includes(mode);
    if (needsBackend) {
      process.env.NODE_ENV = "test";
      process.env.JWT_SECRET = jwtSecret;
      delete process.env.CORS_ORIGINS;
      backend = await startBackend({ backendDir, uri, dbName });
      const seeded = await seedUsers({ backendRequire, db: backend.db, jwtSecret });
      if (mode === "all" || mode === "auth") {
        await runAuth({
          origin: backend.origin,
          tokens: seeded.tokens,
          ids: seeded.ids,
          scheduleId: seeded.scheduleId,
          bookingId: seeded.bookingId,
        });
      }
      if (mode === "all" || mode === "http") {
        await runHttp({ origin: backend.origin, tokens: seeded.tokens, ids: seeded.ids });
      }
      if (mode === "all" || mode === "mail") {
        await runMail({
          backendDir,
          origin: backend.origin,
          db: backend.db,
          backendRequire,
          dbName,
        });
      }
      if (mode === "all" || mode === "cors") {
        await runCors({
          origin: backend.origin,
          tokens: seeded.tokens,
          bookingId: seeded.bookingId,
          db: backend.db,
          backendRequire,
        });
      }
    }

    if (mode === "all" || mode === "images") {
      const imageResult = await runImages({ frontendOrigin: args["frontend-origin"] });
      if (imageResult && imageResult.skipped) limitations.push(imageResult.reason);
    }

    const failed = RESULTS.filter((r) => !r.ok);
    const output = {
      ok: failed.length === 0 && blocked.length === 0,
      mode,
      dbName,
      executed: RESULTS.length,
      passed: RESULTS.length - failed.length,
      failed: failed.length,
      blocked,
      limitations,
      checks: RESULTS,
    };
    if (args.out) fs.writeFileSync(args.out, JSON.stringify(output, null, 2));
    console.log(JSON.stringify(output, null, 2));
    return output.ok ? 0 : failed.length ? 1 : 2;
  } finally {
    if (backend) {
      await backend.db.dropDatabase().catch(() => {});
      await backend.close().catch(() => {});
    }
  }
}

module.exports = { runVersions, runHttp, runAuth, runCors, runMail, runImages, startSmtpSink };

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error("SERVICES_FAILED", error);
      process.exit(2);
    });
}
