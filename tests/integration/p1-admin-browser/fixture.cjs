"use strict";

/**
 * P2-H-FIXTURE - deterministic fixture generator for the retained P1-G Admin
 * browser harness (`verify-p1g-browser.js`).
 *
 * Why this file exists
 * --------------------
 * The Phase 1 browser harness was retained, but the disposable database it was
 * written against was not (LUM-I83). This generator reconstructs an equivalent
 * deterministic population - never a copy of a production record - from what
 * the harness source actually requires, and records the result as a fingerprint
 * so two independent runs can be proven to start from the same fixture.
 *
 * The fixture is derived from the harness contract, not from history:
 *   1. 29 students (`role: "user"`) so page size 10 yields exactly 3 pages;
 *   2. exactly two students match "ayesha", one matches "bilal";
 *   3. the named mutation targets and their mock ledgers;
 *   4. ObjectId ordering that satisfies two implicit assumptions:
 *        a. the named students must survive the harness's first pagination
 *           mutation, which deletes the nine HIGHEST ids (so the named records
 *           use low sequence numbers);
 *        b. every fixture id must sort BELOW the harness's own synthetic extras
 *           (`6611...` = 2024-04-06), because the repeated-shortfall scenario
 *           blocks a row that is still visible on page 3 after those extras
 *           have been deleted. If the extras sorted last, page 3 would contain
 *           the already-deleted extras and the scenario could not run.
 *
 * Safety
 * ------
 *   - Synthetic values only; every email is on the reserved `example.test`
 *     domain. No production record is read or copied.
 *   - The target must pass the backend's own `tests/support/hotfixTestDb.js`
 *     guard (bare `mongodb://127.0.0.1:<non-27017>` URI, write the database
 *     name prefix, empty database, loopback socket, writable primary).
 *   - Credentials are generated per run and are never printed, returned in the
 *     summary, or written to disk.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");

const FIXTURE_VERSION = "p1-admin-browser-v1";
/** Declared reference instant for every deterministic fixture value. */
const REFERENCE_DATE = "2026-12-01T00:00:00.000Z";
/** 2023-01-15T00:00:00Z - deliberately older than the harness's 2024 extras. */
const BASE_SECONDS = 1673740800;
const BASE_MS = BASE_SECONDS * 1000;
const STUDENT_COUNT = 29;
const TEST_DB_PREFIX = "lumi_hotfix_test_";
const EMAIL_DOMAIN = "example.test";
/** Timestamp of the harness's own extra rows: new ObjectId("6611" + zeros). */
const HARNESS_EXTRAS_SECONDS = parseInt("66110000", 16);

const MOCK_DEFAULTS = Object.freeze({
  mockType: "IELTS",
  testType: "Paper-Based",
  testSystem: "Academic",
  mrValidation: "6 Months",
  mrValidationExpiry: "2027-06-01T00:00:00.000Z",
  createdAt: "2026-11-20T00:00:00.000Z",
});

function mock(transactionId, count) {
  return { transactionId, mock: count, ...MOCK_DEFAULTS };
}

/** The five records the harness names explicitly. */
const NAMED_STUDENTS = Object.freeze([
  {
    counter: 1,
    name: "Ayesha Rahman",
    email: "ayesha.rahman@example.test",
    passportNumber: "PA0000001",
    contactNo: 1700000001,
    transactionId: "TXN-A1",
    mocks: [mock("TXN-A1", 3)],
    totalMock: 3,
    mock: 3,
  },
  {
    counter: 2,
    name: "Ayesha Rahmann",
    email: "ayesha.rahmann@example.test",
    passportNumber: "PB0000001",
    contactNo: 1700000002,
    transactionId: "TXN-A3",
    mocks: [mock("TXN-A2", 2), mock("TXN-A3", 2)],
    totalMock: 4,
    mock: 4,
  },
  {
    counter: 3,
    name: "Gulshan Kabir",
    email: "gulshan.kabir@example.test",
    passportNumber: "PG0000001",
    contactNo: 1700000003,
    transactionId: "TXN-G1",
    mocks: [mock("TXN-G1", 3)],
    totalMock: 3,
    mock: 3,
  },
  {
    counter: 4,
    name: "Chandni Akter",
    email: "chandni.akter@example.test",
    passportNumber: "PC0000001",
    contactNo: 1700000004,
    transactionId: "TXN-C1",
    mocks: [mock("TXN-C1", 1)],
    totalMock: 1,
    mock: 1,
  },
  {
    counter: 5,
    name: "Bilal Hossain",
    email: "bilal.hossain@example.test",
    passportNumber: "PB0000002",
    contactNo: 1700000005,
    transactionId: "TXN-B1",
    mocks: [],
    totalMock: 0,
    mock: 0,
  },
]);

const STAFF = Object.freeze([
  { counter: 9001, name: "P2H Admin", email: `admin.p2h@${EMAIL_DOMAIN}`, role: "admin" },
  { counter: 9002, name: "P2H BDM", email: `bdm.p2h@${EMAIL_DOMAIN}`, role: "bdm" },
]);

function pad(value, width) {
  return String(value).padStart(width, "0");
}

function objectIdHex(counter) {
  return BASE_SECONDS.toString(16).padStart(8, "0") + counter.toString(16).padStart(16, "0");
}

function buildStudents() {
  const docs = NAMED_STUDENTS.map((spec) => ({
    _id: objectIdHex(spec.counter),
    name: spec.name,
    email: spec.email,
    contactNo: spec.contactNo,
    passportNumber: spec.passportNumber,
    transactionId: spec.transactionId,
    status: "active",
    isDeleted: false,
    createdAt: new Date(BASE_MS + spec.counter * 60 * 1000),
    mockType: "IELTS",
    testType: "Paper-Based",
    testSystem: "Academic",
    mocks: spec.mocks,
    totalMock: spec.totalMock,
    mock: spec.mock,
    role: "user",
  }));

  for (let counter = 6; counter <= STUDENT_COUNT; counter += 1) {
    docs.push({
      _id: objectIdHex(counter),
      name: `Fixture Student ${pad(counter, 2)}`,
      email: `fixture.student.${pad(counter, 2)}@${EMAIL_DOMAIN}`,
      contactNo: 1700000000 + counter,
      passportNumber: `PF${pad(counter, 7)}`,
      transactionId: `TXN-F${pad(counter, 2)}`,
      status: "active",
      isDeleted: false,
      createdAt: new Date(BASE_MS + counter * 60 * 1000),
      mockType: "IELTS",
      testType: "Paper-Based",
      testSystem: "Academic",
      mocks: [],
      totalMock: 0,
      mock: 0,
      role: "user",
    });
  }

  if (docs.length !== STUDENT_COUNT) {
    throw new Error(`fixture defect: expected ${STUDENT_COUNT} students, built ${docs.length}`);
  }
  return docs;
}

function buildStaff(passwordHash) {
  return STAFF.map((spec) => ({
    _id: objectIdHex(spec.counter),
    name: spec.name,
    email: spec.email,
    role: spec.role,
    status: "active",
    isDeleted: false,
    createdAt: new Date(BASE_MS),
    password: passwordHash,
  }));
}

function searchFields(doc) {
  return [doc.name, doc.email, doc.transactionId, String(doc.contactNo ?? "")]
    .join("\u0000")
    .toLowerCase();
}

function countMatches(docs, term) {
  const needle = String(term).toLowerCase();
  return docs.filter((doc) => searchFields(doc).includes(needle)).length;
}

const byIdDesc = (a, b) => b._id.localeCompare(a._id);
const byIdAsc = (a, b) => a._id.localeCompare(b._id);

function placement(students) {
  const desc = [...students].sort(byIdDesc);
  const asc = [...students].sort(byIdAsc);
  const firstDeletion = desc.slice(0, 9).map((doc) => doc._id);
  const remainingAfterFirst = desc.slice(9);
  const secondDeletion = [...remainingAfterFirst].sort(byIdAsc).slice(0, 10).map((doc) => doc._id);
  return {
    pageOneIds: desc.slice(0, 10).map((doc) => doc._id),
    pageThreeIds: desc.slice(20).map((doc) => doc._id),
    firstPaginationDeletionIds: firstDeletion,
    secondPaginationDeletionIds: secondDeletion,
    survivorsAfterSecondDeletion: remainingAfterFirst
      .filter((doc) => !secondDeletion.includes(doc._id))
      .map((doc) => doc._id),
    lowestId: asc[0]._id,
    highestId: desc[0]._id,
  };
}

function normalisedInventory(studentDocs, staffDocs) {
  return {
    version: FIXTURE_VERSION,
    referenceDate: REFERENCE_DATE,
    baseSeconds: BASE_SECONDS,
    students: [...studentDocs]
      .sort(byIdAsc)
      .map((doc) => ({
        id: doc._id,
        name: doc.name,
        email: doc.email,
        role: doc.role,
        status: doc.status,
        isDeleted: doc.isDeleted === true,
        createdAt: new Date(doc.createdAt).toISOString(),
        contactNo: doc.contactNo,
        passportNumber: doc.passportNumber,
        transactionId: doc.transactionId,
        totalMock: doc.totalMock,
        mock: doc.mock,
        mocks: doc.mocks.map((entry) => ({
          transactionId: entry.transactionId,
          mock: entry.mock,
          mockType: entry.mockType,
          testType: entry.testType,
          testSystem: entry.testSystem,
          mrValidation: entry.mrValidation,
        })),
      })),
    staff: [...staffDocs]
      .sort(byIdAsc)
      .map((doc) => ({
        id: doc._id,
        name: doc.name,
        email: doc.email,
        role: doc.role,
        status: doc.status,
        isDeleted: doc.isDeleted === true,
      })),
    placement: placement(studentDocs),
  };
}

function fingerprintOf(inventory) {
  const canonical = JSON.stringify(inventory);
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex").toUpperCase();
}

/**
 * Build, insert and verify the fixture.
 *
 * @param {{backendDir: string, dbName: string, uri?: string, password?: string}} options
 */
async function generate({ backendDir, dbName, uri, password }) {
  if (!backendDir || !fs.existsSync(path.join(backendDir, "package.json"))) {
    throw new Error(`refusing: backend directory not found: ${backendDir}`);
  }
  if (typeof dbName !== "string" || !dbName.startsWith(TEST_DB_PREFIX)) {
    throw new Error(`refusing: database name must start with "${TEST_DB_PREFIX}"`);
  }

  const backendRequire = createRequire(path.join(backendDir, "package.json"));
  const { MongoClient, ObjectId } = backendRequire("mongodb");
  const bcrypt = backendRequire("bcryptjs");
  const hotfixDb = require(path.join(backendDir, "tests", "support", "hotfixTestDb.js"));
  const indexDefinitions = require(path.join(backendDir, "config", "indexDefinitions.js"));

  const target = uri || hotfixDb.resolveTestMongoUri();
  hotfixDb.assertDedicatedMongoTarget(target);
  hotfixDb.assertDisposableDbName(dbName);

  const runPassword = password || crypto.randomBytes(24).toString("hex");
  const passwordHash = bcrypt.hashSync(runPassword, 10);

  /* The backend resolves a student by `new ObjectId(id)` (block, status,
   * update-one, update-multiple, details). A stored string _id would never
   * match, so the fixture must persist real ObjectIds - not hex strings. */
  const studentDocs = buildStudents().map((doc) => ({ ...doc, _id: new ObjectId(doc._id) }));
  const staffDocs = buildStaff(passwordHash).map((doc) => ({ ...doc, _id: new ObjectId(doc._id) }));

  const { client, db } = await hotfixDb.connectDisposable(target, dbName);

  const checks = [];
  const check = async (name, fn) => {
    try {
      const detail = await fn();
      checks.push({ name, ok: true, detail: detail === undefined ? null : detail });
    } catch (error) {
      checks.push({ name, ok: false, detail: error && error.message ? error.message : String(error) });
    }
  };

  try {
    /* Production index set, from the backend's own single source of truth. */
    const collections = {
      usersCollection: db.collection("users"),
      bookingMockCollection: db.collection("bookingMock"),
      schedulesCollection: db.collection("schedules"),
      reminderDeliveriesCollection: db.collection("reminderDeliveries"),
    };
    for (const operation of indexDefinitions.getIndexOps(collections)) {
      await operation();
    }

    await db.collection("users").insertMany([...staffDocs, ...studentDocs], { ordered: true });

    const students = await db
      .collection("users")
      .find({ role: "user" })
      .sort({ _id: 1 })
      .toArray();
    const staff = await db
      .collection("users")
      .find({ role: { $in: ["admin", "bdm"] } })
      .sort({ _id: 1 })
      .toArray();

    const ids = (docs) => docs.map((doc) => doc._id.toHexString());
    const desc = [...students].sort((a, b) => b._id.toHexString().localeCompare(a._id.toHexString()));
    const asc = [...students].sort((a, b) => a._id.toHexString().localeCompare(b._id.toHexString()));
    const placed = placement(students.map((doc) => ({ ...doc, _id: doc._id.toHexString() })));

    const named = Object.fromEntries(
      NAMED_STUDENTS.map((spec) => [
        spec.name,
        students.find((doc) => doc.name === spec.name) || null,
      ])
    );

    await check("users collection holds exactly 29 students and 2 staff", async () => {
      const total = await db.collection("users").countDocuments();
      if (total !== 31) throw new Error(`users total ${total}`);
      return `users=${total}, students=${students.length}, staff=${staff.length}`;
    });
    await check("student population is exactly 29", async () => {
      const count = await db.collection("users").countDocuments({ role: "user" });
      if (count !== STUDENT_COUNT) throw new Error(`role=user count ${count}`);
      return String(count);
    });
    await check("admin and bdm identities exist with the expected roles", async () => {
      const roles = staff.map((doc) => doc.role).sort();
      if (roles.join(",") !== "admin,bdm") throw new Error(roles.join(","));
      return roles.join(",");
    });
    await check("student emails are unique and reserved-domain only", async () => {
      const emails = students.map((doc) => doc.email);
      if (new Set(emails).size !== emails.length) throw new Error("duplicate email");
      const foreign = emails.filter((email) => !String(email).endsWith(`@${EMAIL_DOMAIN}`));
      if (foreign.length) throw new Error(foreign.join(","));
      return `${emails.length} unique @${EMAIL_DOMAIN} addresses`;
    });
    await check("student names are unique", async () => {
      const names = students.map((doc) => doc.name);
      if (new Set(names).size !== names.length) throw new Error("duplicate name");
      return `${names.length} names`;
    });
    await check("every student is active and unblocked", async () => {
      const bad = students.filter((doc) => doc.status !== "active" || doc.isDeleted === true);
      if (bad.length) throw new Error(`${bad.length} unexpected record(s)`);
      return "29 active, 0 blocked";
    });
    await check('search "ayesha" matches exactly 2 students', async () => {
      const count = countMatches(students, "ayesha");
      if (count !== 2) throw new Error(`matched ${count}`);
      return "2";
    });
    await check('search "bilal" matches exactly 1 student', async () => {
      const count = countMatches(students, "bilal");
      if (count !== 1) throw new Error(`matched ${count}`);
      return "1";
    });
    await check('search "bilal h" matches exactly 1 student', async () => {
      const count = countMatches(students, "bilal h");
      if (count !== 1) throw new Error(`matched ${count}`);
      return "1";
    });
    await check('search "gulshan" and "chandni" each match exactly 1', async () => {
      const gulshan = countMatches(students, "gulshan");
      const chandni = countMatches(students, "chandni");
      if (gulshan !== 1 || chandni !== 1) throw new Error(`gulshan=${gulshan} chandni=${chandni}`);
      return `gulshan=1, chandni=1`;
    });
    await check("page 1 at pageSize 10 holds the 10 highest ids", async () => {
      const expected = desc.slice(0, 10).map((doc) => doc._id.toHexString());
      if (expected.join(",") !== placed.pageOneIds.join(",")) throw new Error("page 1 mismatch");
      return expected[0];
    });
    await check("page 3 at pageSize 10 holds the 9 lowest ids", async () => {
      const expected = desc.slice(20).map((doc) => doc._id.toHexString());
      if (expected.join(",") !== placed.pageThreeIds.join(",")) throw new Error("page 3 mismatch");
      if (expected.length !== 9) throw new Error(`page 3 length ${expected.length}`);
      return `${expected.length} rows`;
    });
    await check("named students survive the first pagination deletion", async () => {
      const deleted = new Set(placed.firstPaginationDeletionIds);
      const lost = Object.values(named)
        .filter(Boolean)
        .filter((doc) => deleted.has(doc._id.toHexString()));
      if (lost.length) throw new Error(`${lost.length} named student(s) in the first deletion`);
      return "0 named students deleted";
    });
    await check("every fixture id sorts below the harness's 2024 extras", async () => {
      const offenders = students.filter((doc) => doc._id.getTimestamp().getTime() >= HARNESS_EXTRAS_SECONDS * 1000);
      if (offenders.length) throw new Error(offenders.map((doc) => doc.name).join(","));
      return `highest ${placed.highestId} < 66110000`;
    });
    await check("mock ledgers agree with their totals", async () => {
      for (const doc of students) {
        const sum = doc.mocks.reduce((total, entry) => total + Number(entry.mock || 0), 0);
        if (sum !== doc.totalMock) throw new Error(`${doc.name}: mocks ${sum} != totalMock ${doc.totalMock}`);
        if (doc.mock > doc.totalMock) throw new Error(`${doc.name}: remaining > total`);
      }
      return "29 ledgers consistent";
    });
    await check("named mutation targets carry their exact ledger", async () => {
      const expectations = [
        ["Ayesha Rahman", "TXN-A1", 3, 3, 3],
        ["Ayesha Rahmann", "TXN-A3", 4, 4, 2],
        ["Gulshan Kabir", "TXN-G1", 3, 3, 3],
        ["Chandni Akter", "TXN-C1", 1, 1, 1],
        ["Bilal Hossain", "TXN-B1", 0, 0, 0],
      ];
      for (const [name, txn, totalMock, remaining, mockCount] of expectations) {
        const doc = named[name];
        if (!doc) throw new Error(`${name} missing`);
        if (doc.totalMock !== totalMock) throw new Error(`${name} totalMock ${doc.totalMock}`);
        if (doc.mock !== remaining) throw new Error(`${name} remaining ${doc.mock}`);
        if (doc.transactionId !== txn) throw new Error(`${name} transactionId ${doc.transactionId}`);
        const entry = doc.mocks.find((candidate) => candidate.transactionId === txn);
        if ((entry ? entry.mock : 0) !== mockCount) {
          throw new Error(`${name} ${txn} mock ${entry ? entry.mock : "missing"}`);
        }
      }
      return "5 targets exact";
    });
    await check("named passports are distinct and match the harness literals", async () => {
      const ayesha = named["Ayesha Rahman"];
      const other = named["Ayesha Rahmann"];
      if (ayesha.passportNumber !== "PA0000001") throw new Error(ayesha.passportNumber);
      if (other.passportNumber === "PA0000001") throw new Error("passport collision");
      return "PA0000001 unique";
    });
    await check("mock transaction ids are unique across the population", async () => {
      const seen = new Set();
      for (const doc of students) {
        for (const entry of doc.mocks) {
          if (seen.has(entry.transactionId)) throw new Error(`duplicate ${entry.transactionId}`);
          seen.add(entry.transactionId);
        }
      }
      return `${seen.size} distinct mock transaction ids`;
    });
    await check("staff credentials satisfy the backend password contract", async () => {
      for (const doc of staff) {
        if (doc.isDeleted === true) throw new Error(`${doc.email} blocked`);
        if (!bcrypt.compareSync(runPassword, doc.password)) throw new Error(`${doc.email} hash mismatch`);
      }
      return "2 bcrypt hashes verified";
    });
    await check("the production index set exists on the disposable database", async () => {
      const usersIndexes = await db.collection("users").indexes();
      const names = usersIndexes.map((index) => index.name);
      for (const required of ["_id_", "email_1", "role_1", "status_1", "createdAt_-1"]) {
        if (!names.includes(required)) throw new Error(`missing ${required}`);
      }
      return `${names.length} users indexes`;
    });

    const failed = checks.filter((entry) => !entry.ok);
    if (failed.length) {
      throw new Error(
        `fixture preconditions failed: ${failed.map((entry) => `${entry.name} (${entry.detail})`).join("; ")}`
      );
    }

    const inventory = normalisedInventory(
      students.map((doc) => ({ ...doc, _id: doc._id.toHexString() })),
      staff.map((doc) => ({ ...doc, _id: doc._id.toHexString() }))
    );
    const fingerprint = fingerprintOf(inventory);

    return {
      dbName,
      fixtureVersion: FIXTURE_VERSION,
      referenceDate: REFERENCE_DATE,
      baseSeconds: BASE_SECONDS,
      counts: {
        users: 31,
        students: students.length,
        staff: staff.length,
        mocks: students.reduce((total, doc) => total + doc.mocks.length, 0),
      },
      staffIds: Object.fromEntries(staff.map((doc) => [doc.role, doc._id.toHexString()])),
      placement: placed,
      fingerprint,
      inventory,
      checks,
      passwordUsed: undefined,
    };
  } finally {
    await client.close();
  }
}

module.exports = {
  FIXTURE_VERSION,
  REFERENCE_DATE,
  BASE_SECONDS,
  STUDENT_COUNT,
  TEST_DB_PREFIX,
  HARNESS_EXTRAS_SECONDS,
  NAMED_STUDENTS,
  buildStudents,
  buildStaff,
  placement,
  normalisedInventory,
  fingerprintOf,
  generate,
};

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

function parseArgs(argv) {
  const args = { backend: "", db: "", out: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--backend") args.backend = argv[++index];
    else if (flag === "--db") args.db = argv[++index];
    else if (flag === "--out") args.out = argv[++index];
  }
  return args;
}

if (require.main === module) {
  (async () => {
    const args = parseArgs(process.argv.slice(2));
    if (!args.backend || !args.db) {
      console.error("usage: node fixture.cjs --backend <backendDir> --db <lumi_hotfix_test_...> [--out <file>]");
      process.exit(2);
    }
    const summary = await generate({ backendDir: args.backend, dbName: args.db });
    const payload = {
      dbName: summary.dbName,
      fixtureVersion: summary.fixtureVersion,
      referenceDate: summary.referenceDate,
      baseSeconds: summary.baseSeconds,
      counts: summary.counts,
      staffIds: summary.staffIds,
      placement: summary.placement,
      fingerprint: summary.fingerprint,
      checks: summary.checks,
      inventory: summary.inventory,
    };
    if (args.out) fs.writeFileSync(args.out, JSON.stringify(payload, null, 2));
    console.log(`FIXTURE_OK ${summary.fingerprint} students=${summary.counts.students}`);
  })().catch((error) => {
    console.error("FIXTURE_FAILED", error && error.message ? error.message : error);
    process.exit(1);
  });
}
