"use strict";

/**
 * P2-H deterministic browser/service fixture (version p2-h-browser-v1).
 *
 * Source-derived from:
 *   - routes/booking.routes.js        (reschedule contract, seat swap, 24h rule)
 *   - routes/schedule.routes.js       (course/month/day discovery)
 *   - routes/user.routes.js           (detail + bookings read)
 *   - utils/bookingEligibility.js     (entitlement evaluator)
 *   - tests/hotfix/fix-reschedule.test.js (canonical document shapes)
 *   - the frontend reschedule page and rescheduleRecovery.ts (sessionStorage)
 *
 * The P1 Admin fixture (tests/integration/p1-admin-browser/fixture.cjs) is
 * intentionally NOT modified or extended. This is a separate fixture.
 *
 * Standalone:
 *   node fixture.cjs --backend <backend-dir> --db <name> --out <json>
 * Requires HOTFIX_TEST_MONGODB_URI (loopback, non-27017, disposable).
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");

const FIXTURE_VERSION = "p2-h-browser-v1";
const TEST_DB_PREFIX = "lumi_hotfix_test_";
const EMAIL_DOMAIN = "example.test";
const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/* ------------------------------------------------------------------ */
/* Deterministic ids                                                    */
/* ------------------------------------------------------------------ */

function oid(group, index) {
  const head = "64f0" + group.toString(16).padStart(2, "0") + index.toString(16).padStart(4, "0");
  return head.padEnd(24, "0");
}

const USER = {
  eligible: oid(1, 1),
  home: oid(1, 2),
  ineligible: oid(1, 3),
  stale: oid(1, 4),
  other: oid(1, 5),
  noreg: oid(1, 6),
  admin: oid(1, 7),
  bdm: oid(1, 8),
  teacher: oid(1, 9),
};

// The frontend hardcodes these two course ids in /dashboard/mockType and
// /dashboard/booking/[bookingId] (the dynamic segment is a COURSE id). The
// backend schedule lookup matches the schedule's courseId, so the fixture must
// use the same ids or the real API returns no schedules.
const COURSE = { ielts: "67337c880794d577cd982b75", pte: "67337c880794d577cd982b76" };
const SCHEDULE = { s1: oid(3, 1), s2: oid(3, 2), s3: oid(3, 3), s4: oid(3, 4), s5: oid(3, 5) };
const BOOKING = {
  b1: oid(4, 1),
  b2: oid(4, 2),
  b3: oid(4, 3),
  b4: oid(4, 4),
  b4b: oid(4, 5),
  b5: oid(4, 6),
  b6: oid(4, 7),
  b7: oid(4, 8),
  b8: oid(4, 9),
};

/* ------------------------------------------------------------------ */
/* Dhaka date helpers                                                   */
/* ------------------------------------------------------------------ */

function dhakaDateString(ms) {
  return new Date(ms + DHAKA_OFFSET_MS).toISOString().slice(0, 10);
}

function dhakaClock(ms) {
  return new Date(ms + DHAKA_OFFSET_MS).toISOString().slice(11, 16) + ":00";
}

function dayNumber(dateString) {
  const [y, m, d] = dateString.split("-").map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / DAY_MS);
}

/* ------------------------------------------------------------------ */
/* Fixture plan                                                         */
/* ------------------------------------------------------------------ */

function buildPlan(referenceMs) {
  const refDay = dhakaDateString(referenceMs);
  const at = (days) => dhakaDateString(referenceMs + days * DAY_MS);

  const ineligibleMs = referenceMs + 12 * 60 * 60 * 1000;
  const ineligibleDate = dhakaDateString(ineligibleMs);
  const ineligibleTime = dhakaClock(ineligibleMs);

  const purchase = new Date(referenceMs - 30 * DAY_MS).toISOString();
  const expiry = new Date(referenceMs + 5 * 365 * DAY_MS).toISOString();

  const mockRow = (mockType, testType, quantity, transactionId) => ({
    mockType,
    testType,
    testSystem: "Academic",
    mock: quantity,
    transactionId,
    mrValidation: "6 months",
    mrValidationExpiry: expiry,
    createdAt: purchase,
  });

  const users = [
    {
      key: "eligible",
      _id: USER.eligible,
      name: "P2H Eligible Student",
      email: `eligible.${"p2h"}@${EMAIL_DOMAIN}`,
      role: "user",
      status: "completed",
      isDeleted: false,
      identityVerified: true,
      mock: 3,
      totalMock: 3,
      mockType: "IELTS",
      testType: "Computer-Based",
      testSystem: "Academic",
      mocks: [mockRow("IELTS", "Computer-Based", 3, "TXN-P2H-E1")],
    },
    {
      key: "home",
      _id: USER.home,
      name: "P2H Home Student",
      email: `home.${"p2h"}@${EMAIL_DOMAIN}`,
      role: "user",
      status: "completed",
      isDeleted: false,
      identityVerified: true,
      mock: 2,
      totalMock: 2,
      mockType: "IELTS",
      testType: "Computer-Based",
      testSystem: "Academic",
      mocks: [mockRow("IELTS", "Computer-Based", 2, "TXN-P2H-H1")],
    },
    {
      key: "ineligible",
      _id: USER.ineligible,
      name: "P2H Ineligible Student",
      email: `ineligible.${"p2h"}@${EMAIL_DOMAIN}`,
      role: "user",
      status: "completed",
      isDeleted: false,
      identityVerified: true,
      mock: 2,
      totalMock: 2,
      mockType: "IELTS",
      testType: "Computer-Based",
      testSystem: "Academic",
      mocks: [mockRow("IELTS", "Computer-Based", 2, "TXN-P2H-I1")],
    },
    {
      key: "stale",
      _id: USER.stale,
      name: "P2H Stale Student",
      email: `stale.${"p2h"}@${EMAIL_DOMAIN}`,
      role: "user",
      status: "completed",
      isDeleted: false,
      identityVerified: true,
      mock: 1,
      totalMock: 1,
      mockType: "IELTS",
      testType: "Computer-Based",
      testSystem: "Academic",
      mocks: [mockRow("IELTS", "Computer-Based", 1, "TXN-P2H-S1")],
    },
    {
      key: "other",
      _id: USER.other,
      name: "P2H Other Student",
      email: `other.${"p2h"}@${EMAIL_DOMAIN}`,
      role: "user",
      status: "completed",
      isDeleted: false,
      identityVerified: true,
      mock: 1,
      totalMock: 1,
      mockType: "IELTS",
      testType: "Computer-Based",
      testSystem: "Academic",
      mocks: [mockRow("IELTS", "Computer-Based", 1, "TXN-P2H-O1")],
    },
    {
      key: "noreg",
      _id: USER.noreg,
      name: "P2H Unregistered Student",
      email: `noreg.${"p2h"}@${EMAIL_DOMAIN}`,
      role: "user",
      status: "completed",
      isDeleted: false,
      identityVerified: true,
      mock: 0,
      totalMock: 0,
      mockType: "N/A",
      testType: "",
      testSystem: "",
      mocks: [],
    },
    {
      key: "admin",
      _id: USER.admin,
      name: "P2H Admin",
      email: `admin.${"p2h"}@${EMAIL_DOMAIN}`,
      role: "admin",
      status: "completed",
      isDeleted: false,
      identityVerified: true,
      mock: 0,
      totalMock: 0,
      mockType: "",
      testType: "",
      testSystem: "",
      mocks: [],
    },
    {
      key: "bdm",
      _id: USER.bdm,
      name: "P2H BDM",
      email: `bdm.${"p2h"}@${EMAIL_DOMAIN}`,
      role: "bdm",
      status: "completed",
      isDeleted: false,
      identityVerified: true,
      mock: 0,
      totalMock: 0,
      mockType: "",
      testType: "",
      testSystem: "",
      mocks: [],
    },
    {
      key: "teacher",
      _id: USER.teacher,
      name: "P2H Teacher",
      email: `teacher.${"p2h"}@${EMAIL_DOMAIN}`,
      role: "teacher",
      status: "completed",
      isDeleted: false,
      identityVerified: true,
      mock: 0,
      totalMock: 0,
      mockType: "",
      testType: "",
      testSystem: "",
      mocks: [],
    },
  ];

  // Supplementary synthetic identity fields for the C4 PDF/TRF verification
  // surfaces. They are deterministic, use only example.test synthetic data and
  // are deliberately excluded from the existing fixture inventory/fingerprint
  // so the accepted P2-H fixture contract remains unchanged.
  users.forEach((user, index) => {
    const serial = String(index + 1).padStart(2, "0");
    user.contactNo = `+88017000000${serial}`;
    user.passportNumber = `P2H-PASS-${serial}`;
    user.transactionId =
      (user.mocks && user.mocks[0] && user.mocks[0].transactionId) ||
      `TXN-P2H-${user.key.toUpperCase()}`;
  });

  // Supplementary TRF feedback/admin data for the eligible student's s1
  // schedule. Consumed only by the TRF surface and Bar-chart scenario.
  const eligibleUser = users.find((user) => user.key === "eligible");
  eligibleUser.dateOfBirth = "2001-05-15";
  eligibleUser.sex = "M";
  eligibleUser.resultsBySchedule = {
    [SCHEDULE.s1]: [
      {
        segment: "listening",
        marks: "7",
        feedback: "Synthetic P2H listening feedback.",
        timestamp: new Date(referenceMs - 2 * DAY_MS).toISOString(),
      },
      {
        segment: "reading",
        marks: "7.5",
        feedback: "Synthetic P2H reading feedback.",
        timestamp: new Date(referenceMs - 2 * DAY_MS).toISOString(),
      },
      {
        segment: "writing",
        marks: {
          task1_overall: "6.0",
          task1_TA: "6",
          task1_CC: "6",
          task1_LR: "6",
          task1_GRA: "6",
          task2_overall: "7.0",
          task2_TR: "7",
          task2_CC: "7",
          task2_LR: "7",
          task2_GRA: "7",
        },
        feedback: {
          writingTask1: ["Synthetic P2H Task 1 note."],
          writingTask2: ["Synthetic P2H Task 2 note."],
          task1Notes: ["Synthetic TA note", "", "", "", ""],
          task2Notes: ["Synthetic TR note", "", "", "", ""],
        },
        admin: "Synthetic P2H Writing Sign",
        timestamp: new Date(referenceMs - 2 * DAY_MS).toISOString(),
      },
      {
        segment: "speaking",
        marks: { FC: "7", LR: "7", GRA: "7", PRO: "7", Total: "7" },
        feedback: "Synthetic P2H speaking feedback.",
        admin: "Synthetic P2H Speaking Sign",
        timestamp: new Date(referenceMs - 2 * DAY_MS).toISOString(),
      },
    ],
  };
  eligibleUser.feedbackStatusBySchedule = {
    [SCHEDULE.s1]: { listening: true, reading: true, writing: true, speaking: true },
  };
  eligibleUser.adminSectionBySchedule = {
    [SCHEDULE.s1]: {
      adminComments: "Synthetic P2H Admin Comment",
      schemeCode: "P2H-SCHEME",
      resultDate: new Date(referenceMs + 1000).toISOString().slice(0, 10),
      adminSignature: "Synthetic P2H Admin Sign",
      overallScore: "7.0",
      proficiencyLevel: "Good User",
      centreName: "P2H Synthetic Centre",
      testDate: dhakaDateString(referenceMs + 5 * DAY_MS),
    },
  };

  // Distinguishable second result for the same student on schedule s2
  // (booking b8). Supplementary fields are excluded from the fixture
  // inventory/fingerprint so the accepted P2-H fixture contract is unchanged.
  eligibleUser.resultsBySchedule[SCHEDULE.s2] = [
    {
      segment: "listening",
      marks: "6",
      feedback: "Synthetic P2H S2 listening feedback.",
      timestamp: new Date(referenceMs - 1 * DAY_MS).toISOString(),
    },
    {
      segment: "reading",
      marks: "6.5",
      feedback: "Synthetic P2H S2 reading feedback.",
      timestamp: new Date(referenceMs - 1 * DAY_MS).toISOString(),
    },
    {
      segment: "writing",
      marks: {
        task1_overall: "5.0",
        task1_TA: "5",
        task1_CC: "5",
        task1_LR: "5",
        task1_GRA: "5",
        task2_overall: "6.0",
        task2_TR: "6",
        task2_CC: "6",
        task2_LR: "6",
        task2_GRA: "6",
      },
      feedback: {
        writingTask1: ["Synthetic P2H S2 Task 1 note."],
        writingTask2: ["Synthetic P2H S2 Task 2 note."],
        task1Notes: ["Synthetic S2 TA note", "", "", "", ""],
        task2Notes: ["Synthetic S2 TR note", "", "", "", ""],
      },
      admin: "Synthetic P2H S2 Writing Sign",
      timestamp: new Date(referenceMs - 1 * DAY_MS).toISOString(),
    },
    {
      segment: "speaking",
      marks: { FC: "5.5", LR: "5.5", GRA: "5.5", PRO: "5.5", Total: "5.5" },
      feedback: "Synthetic P2H S2 speaking feedback.",
      admin: "Synthetic P2H S2 Speaking Sign",
      timestamp: new Date(referenceMs - 1 * DAY_MS).toISOString(),
    },
  ];
  eligibleUser.feedbackStatusBySchedule[SCHEDULE.s2] = {
    listening: true,
    reading: true,
    writing: true,
    speaking: true,
  };
  eligibleUser.adminSectionBySchedule[SCHEDULE.s2] = {
    adminComments: "Synthetic P2H S2 Admin Comment",
    schemeCode: "P2H-SCHEME-S2",
    // Keep the synthetic publishing date clearly distinct from s1 for any
    // current calendar date so field-level raster discrimination is not
    // degraded by visually similar day glyphs (P2-H-B-C6 / LUM-I96).
    resultDate: dhakaDateString(referenceMs + 30 * DAY_MS),
    adminSignature: "Synthetic P2H S2 Admin Sign",
    overallScore: "6.0",
    proficiencyLevel: "Competent User",
    centreName: "P2H Synthetic Centre S2",
    testDate: dhakaDateString(referenceMs + 7 * DAY_MS),
  };

  // Home booking (keyed by booking id, per the Home TRF contract) with a
  // legitimate zero Listening band and a derived Overall score (no stored
  // admin overallScore): distinguishes zero from unavailable data.
  const homeUser = users.find((user) => user.key === "home");
  homeUser.dateOfBirth = "1999-11-30";
  homeUser.sex = "F";
  homeUser.resultsBySchedule = {
    [BOOKING.b2]: [
      {
        segment: "listening",
        marks: "0",
        feedback: "Synthetic P2H Home listening feedback.",
        timestamp: new Date(referenceMs - 1 * DAY_MS).toISOString(),
      },
      {
        segment: "reading",
        marks: "6",
        feedback: "Synthetic P2H Home reading feedback.",
        timestamp: new Date(referenceMs - 1 * DAY_MS).toISOString(),
      },
      {
        segment: "writing",
        marks: {
          task1_overall: "6.0",
          task1_TA: "6",
          task1_CC: "6",
          task1_LR: "6",
          task1_GRA: "6",
          task2_overall: "6.0",
          task2_TR: "6",
          task2_CC: "6",
          task2_LR: "6",
          task2_GRA: "6",
        },
        feedback: {
          writingTask1: ["Synthetic P2H Home Task 1 note."],
          writingTask2: ["Synthetic P2H Home Task 2 note."],
          task1Notes: ["Synthetic Home TA note", "", "", "", ""],
          task2Notes: ["Synthetic Home TR note", "", "", "", ""],
        },
        admin: "Synthetic P2H Home Writing Sign",
        timestamp: new Date(referenceMs - 1 * DAY_MS).toISOString(),
      },
      {
        segment: "speaking",
        marks: { FC: "6", LR: "6", GRA: "6", PRO: "6", Total: "6" },
        feedback: "Synthetic P2H Home speaking feedback.",
        admin: "Synthetic P2H Home Speaking Sign",
        timestamp: new Date(referenceMs - 1 * DAY_MS).toISOString(),
      },
    ],
  };
  homeUser.feedbackStatusBySchedule = {
    [BOOKING.b2]: { listening: true, reading: true, writing: true, speaking: true },
  };
  homeUser.adminSectionBySchedule = {
    [BOOKING.b2]: {
      adminComments: "Synthetic P2H Home Admin Comment",
      schemeCode: "P2H-SCHEME-HOME",
      resultDate: dhakaDateString(referenceMs + 7 * DAY_MS),
      adminSignature: "Synthetic P2H Home Admin Sign",
      overallScore: null,
      proficiencyLevel: "Modest User",
      centreName: "P2H Synthetic Home Centre",
      testDate: dhakaDateString(referenceMs + 6 * DAY_MS),
    },
  };

  // Complete marks with missing feedback for Reading/Writing/Speaking
  // (other user's s2 result): verifies truthful feedback availability without
  // fabricating feedback values.
  const otherUser = users.find((user) => user.key === "other");
  otherUser.dateOfBirth = "1998-07-04";
  otherUser.sex = "M";
  otherUser.resultsBySchedule = {
    [SCHEDULE.s2]: [
      {
        segment: "listening",
        marks: "5.5",
        feedback: "Synthetic P2H Other listening feedback.",
        timestamp: new Date(referenceMs - 1 * DAY_MS).toISOString(),
      },
      {
        segment: "reading",
        marks: "5.5",
        feedback: "",
        timestamp: new Date(referenceMs - 1 * DAY_MS).toISOString(),
      },
      {
        segment: "writing",
        marks: {
          task1_overall: "5.5",
          task1_TA: "5.5",
          task1_CC: "5.5",
          task1_LR: "5.5",
          task1_GRA: "5.5",
          task2_overall: "5.5",
          task2_TR: "5.5",
          task2_CC: "5.5",
          task2_LR: "5.5",
          task2_GRA: "5.5",
        },
        feedback: {
          writingTask1: [],
          writingTask2: [],
          task1Notes: [],
          task2Notes: [],
        },
        admin: "Synthetic P2H Other Writing Sign",
        timestamp: new Date(referenceMs - 1 * DAY_MS).toISOString(),
      },
      {
        segment: "speaking",
        marks: { FC: "5.5", LR: "5.5", GRA: "5.5", PRO: "5.5", Total: "5.5" },
        feedback: "",
        admin: "Synthetic P2H Other Speaking Sign",
        timestamp: new Date(referenceMs - 1 * DAY_MS).toISOString(),
      },
    ],
  };
  otherUser.feedbackStatusBySchedule = {
    [SCHEDULE.s2]: { listening: true, reading: false, writing: false, speaking: false },
  };
  otherUser.adminSectionBySchedule = {
    [SCHEDULE.s2]: {
      adminComments: "Synthetic P2H Other Admin Comment",
      schemeCode: "P2H-SCHEME-OTHER",
      resultDate: dhakaDateString(referenceMs + 8 * DAY_MS),
      adminSignature: "Synthetic P2H Other Admin Sign",
      overallScore: "5.5",
      proficiencyLevel: "Competent User",
      centreName: "P2H Synthetic Centre Other",
      testDate: dhakaDateString(referenceMs + 7 * DAY_MS),
    },
  };

  // Partial result with missing modules/score/final admin section: must never
  // present a downloadable completed TRF.
  const staleUser = users.find((user) => user.key === "stale");
  staleUser.dateOfBirth = "2000-01-02";
  staleUser.sex = "M";
  staleUser.resultsBySchedule = {
    [SCHEDULE.s2]: [
      {
        segment: "listening",
        marks: "6",
        feedback: "",
        timestamp: new Date(referenceMs - 1 * DAY_MS).toISOString(),
      },
      {
        segment: "reading",
        marks: "6.5",
        feedback: "Synthetic P2H Stale reading feedback.",
        timestamp: new Date(referenceMs - 1 * DAY_MS).toISOString(),
      },
    ],
  };
  staleUser.feedbackStatusBySchedule = {
    [SCHEDULE.s2]: { listening: true, reading: true },
  };

  const courses = [
    { key: "ielts", _id: COURSE.ielts, name: "IELTS", homeBasedSystems: ["Computer-Based"] },
    { key: "pte", _id: COURSE.pte, name: "Pearson PTE", homeBasedSystems: [] },
  ];

  const slot = (slotId, startTime, endTime, totalSlot, remaining) => ({
    slotId,
    startTime,
    endTime,
    slot: remaining === undefined ? totalSlot : remaining,
    totalSlot,
  });

  // S5 is a dedicated <24h schedule so the ineligible booking is internally
  // consistent (its bookingDate really is its schedule date).
  const schedules = [
    {
      key: "s1",
      _id: SCHEDULE.s1,
      courseId: COURSE.ielts,
      name: "IELTS",
      testType: "Computer-Based",
      testSystem: "Academic",
      startDate: at(5),
      endDate: at(5),
      status: "Scheduled",
      venue: "P2H Main Campus",
      timeSlots: [
        slot("slot-1", "10:00:00", "13:00:00", 5),
        slot("slot-2", "14:00:00", "17:00:00", 4),
        // A genuinely full slot: capacity 2, zero remaining (pre-sold).
        slot("slot-3", "18:00:00", "21:00:00", 2, 0),
      ],
    },
    {
      key: "s2",
      _id: SCHEDULE.s2,
      courseId: COURSE.ielts,
      name: "IELTS",
      testType: "Computer-Based",
      testSystem: "Academic",
      startDate: at(7),
      endDate: at(7),
      status: "Scheduled",
      venue: "P2H Main Campus",
      timeSlots: [
        slot("slot-1", "10:00:00", "13:00:00", 5),
        slot("slot-2", "14:00:00", "17:00:00", 3),
      ],
    },
    {
      key: "s3",
      _id: SCHEDULE.s3,
      courseId: COURSE.pte,
      name: "Pearson PTE",
      testType: "Computer-Based",
      testSystem: "Academic",
      startDate: at(6),
      endDate: at(6),
      status: "Scheduled",
      venue: "P2H PTE Lab",
      timeSlots: [slot("slot-1", "10:00:00", "13:00:00", 4)],
    },
    {
      key: "s4",
      _id: SCHEDULE.s4,
      courseId: COURSE.ielts,
      name: "IELTS",
      testType: "Computer-Based",
      testSystem: "Academic",
      startDate: at(9),
      endDate: at(9),
      status: "Scheduled",
      venue: "P2H Main Campus",
      // Exactly one seat: the stale-availability scenario claims it and then
      // makes it unavailable before submission.
      timeSlots: [slot("slot-1", "10:00:00", "13:00:00", 1)],
    },
    {
      key: "s5",
      _id: SCHEDULE.s5,
      courseId: COURSE.ielts,
      name: "IELTS",
      testType: "Computer-Based",
      testSystem: "Academic",
      startDate: ineligibleDate,
      endDate: ineligibleDate,
      status: "Scheduled",
      venue: "P2H Main Campus",
      timeSlots: [slot("slot-1", ineligibleTime, ineligibleTime, 5)],
    },
  ];

  const bookings = [
    {
      key: "b1",
      _id: BOOKING.b1,
      userId: USER.eligible,
      location: "Test Center",
      scheduleId: SCHEDULE.s1,
      slotId: "slot-1",
      bookingDate: at(5),
      startTime: "10:00:00",
      endTime: "13:00:00",
      name: "IELTS",
      testType: "Computer-Based",
      testSystem: "Academic",
      status: "pending",
    },
    {
      key: "b2",
      _id: BOOKING.b2,
      userId: USER.home,
      location: "Home",
      bookingDate: at(6),
      testTime: "10:00",
      name: "IELTS",
      testType: "Computer-Based",
      testSystem: "Academic",
      status: "pending",
    },
    {
      key: "b3",
      _id: BOOKING.b3,
      userId: USER.ineligible,
      location: "Test Center",
      scheduleId: SCHEDULE.s5,
      slotId: "slot-1",
      bookingDate: ineligibleDate,
      startTime: ineligibleTime,
      endTime: ineligibleTime,
      name: "IELTS",
      testType: "Computer-Based",
      testSystem: "Academic",
      status: "pending",
    },
    {
      key: "b4",
      _id: BOOKING.b4,
      userId: USER.ineligible,
      location: "Test Center",
      scheduleId: SCHEDULE.s1,
      slotId: "slot-2",
      bookingDate: at(5),
      startTime: "14:00:00",
      endTime: "17:00:00",
      name: "IELTS",
      testType: "Computer-Based",
      testSystem: "Academic",
      status: "completed",
      attendance: "present",
    },
    {
      key: "b4b",
      _id: BOOKING.b4b,
      userId: USER.ineligible,
      location: "Test Center",
      scheduleId: SCHEDULE.s2,
      slotId: "slot-2",
      bookingDate: at(7),
      startTime: "14:00:00",
      endTime: "17:00:00",
      name: "IELTS",
      testType: "Computer-Based",
      testSystem: "Academic",
      status: "pending",
      attendance: "present",
    },
    {
      key: "b5",
      _id: BOOKING.b5,
      userId: USER.ineligible,
      location: "Test Center",
      scheduleId: SCHEDULE.s1,
      slotId: "slot-2",
      bookingDate: at(5),
      startTime: "14:00:00",
      endTime: "17:00:00",
      name: "IELTS",
      testType: "Computer-Based",
      testSystem: "Academic",
      status: "cancelled",
    },
    {
      key: "b6",
      _id: BOOKING.b6,
      userId: USER.stale,
      location: "Test Center",
      scheduleId: SCHEDULE.s2,
      slotId: "slot-1",
      bookingDate: at(7),
      startTime: "10:00:00",
      endTime: "13:00:00",
      name: "IELTS",
      testType: "Computer-Based",
      testSystem: "Academic",
      status: "pending",
    },
    {
      key: "b7",
      _id: BOOKING.b7,
      userId: USER.other,
      location: "Test Center",
      scheduleId: SCHEDULE.s2,
      slotId: "slot-2",
      bookingDate: at(7),
      startTime: "14:00:00",
      endTime: "17:00:00",
      name: "IELTS",
      testType: "Computer-Based",
      testSystem: "Academic",
      status: "pending",
    },
    {
      // Second booking for the eligible student, used only by the S5
      // stale-response identity check so the same token owns both bookings.
      key: "b8",
      _id: BOOKING.b8,
      userId: USER.eligible,
      location: "Test Center",
      scheduleId: SCHEDULE.s2,
      slotId: "slot-2",
      bookingDate: at(7),
      startTime: "14:00:00",
      endTime: "17:00:00",
      name: "IELTS",
      testType: "Computer-Based",
      testSystem: "Academic",
      status: "pending",
    },
  ];

  // Consume one seat for every non-cancelled Test Center booking, so the
  // fixture's counters are consistent with the rows we assert on.
  for (const booking of bookings) {
    if (booking.location !== "Test Center" || /cancelled/i.test(booking.status)) continue;
    const schedule = schedules.find((s) => s._id === booking.scheduleId);
    const target = schedule && schedule.timeSlots.find((s) => s.slotId === booking.slotId);
    if (!target) throw new Error(`fixture: booking ${booking.key} has no matching slot`);
    target.slot = Math.max(0, target.slot - 1);
  }

  return {
    referenceMs,
    refDay,
    ineligibleMs,
    users,
    courses,
    schedules,
    bookings,
  };
}

/* ------------------------------------------------------------------ */
/* Fingerprint                                                          */
/* ------------------------------------------------------------------ */

function offsetLabel(dateString, refDay) {
  const diff = dayNumber(dateString) - dayNumber(refDay);
  return `D${diff >= 0 ? "+" : ""}${diff}`;
}

function inventory(plan) {
  const userKey = new Map(plan.users.map((u) => [u._id, u.email]));
  const courseKey = new Map(plan.courses.map((c) => [c._id, c.name]));
  const scheduleKey = new Map(plan.schedules.map((s) => [s._id, s.key]));

  return {
    version: FIXTURE_VERSION,
    users: plan.users.map((u) => ({
      key: u.key,
      id: u._id,
      name: u.name,
      email: u.email,
      role: u.role,
      status: u.status,
      isDeleted: u.isDeleted,
      identityVerified: u.identityVerified,
      mock: u.mock,
      totalMock: u.totalMock,
      mockType: u.mockType,
      testType: u.testType,
      testSystem: u.testSystem,
      mocks: (u.mocks || []).map((m) => ({
        mockType: m.mockType,
        testType: m.testType,
        testSystem: m.testSystem,
        mock: m.mock,
        transactionId: m.transactionId,
        mrValidation: m.mrValidation,
        // Relative, so independently regenerated fixtures compare equal.
        expiryOffsetDays: Math.round((Date.parse(m.mrValidationExpiry) - plan.referenceMs) / DAY_MS),
        purchaseOffsetDays: Math.round((Date.parse(m.createdAt) - plan.referenceMs) / DAY_MS),
      })),
    })),
    courses: plan.courses.map((c) => ({
      key: c.key,
      id: c._id,
      name: c.name,
      homeBasedSystems: c.homeBasedSystems === undefined ? null : c.homeBasedSystems,
    })),
    schedules: plan.schedules.map((s) => ({
      key: s.key,
      id: s._id,
      course: courseKey.get(s.courseId),
      name: s.name,
      testType: s.testType,
      testSystem: s.testSystem,
      startOffset: offsetLabel(s.startDate, plan.refDay),
      endOffset: offsetLabel(s.endDate, plan.refDay),
      status: s.status,
      venue: s.venue,
      timeSlots: s.timeSlots.map((slot) => ({
        slotId: slot.slotId,
        // The <24h schedule is normalised to a relative label so two runs a
        // minute apart cannot produce different fingerprints.
        startTime: s.key === "s5" ? "NOW+12h" : slot.startTime,
        endTime: s.key === "s5" ? "NOW+12h" : slot.endTime,
        slot: slot.slot,
        totalSlot: slot.totalSlot,
      })),
    })),
    bookings: plan.bookings.map((b) => ({
      key: b.key,
      id: b._id,
      user: userKey.get(b.userId),
      location: b.location,
      schedule: b.scheduleId ? scheduleKey.get(b.scheduleId) : null,
      slotId: b.slotId || null,
      bookingOffset: b.key === "b3" ? "NOW+12h" : offsetLabel(b.bookingDate, plan.refDay),
      startTime: b.key === "b3" ? "NOW+12h" : b.startTime || null,
      endTime: b.key === "b3" ? "NOW+12h" : b.endTime || null,
      testTime: b.testTime || null,
      name: b.name,
      testType: b.testType,
      testSystem: b.testSystem,
      status: b.status,
      attendance: b.attendance || null,
    })),
  };
}

function fingerprint(plan) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(inventory(plan)))
    .digest("hex")
    .toUpperCase();
}

/* ------------------------------------------------------------------ */
/* Insertion                                                            */
/* ------------------------------------------------------------------ */

async function generate({ backendDir, dbName, uri, outPath, password } = {}) {
  if (!backendDir) throw new Error("fixture: --backend is required");
  if (!dbName) throw new Error("fixture: --db is required");
  if (!dbName.startsWith(TEST_DB_PREFIX)) {
    throw new Error(`fixture: database name must start with ${TEST_DB_PREFIX}`);
  }

  const backendRequire = createRequire(path.join(backendDir, "package.json"));
  const { ObjectId } = backendRequire("mongodb");
  const bcrypt = backendRequire("bcryptjs");
  const hotfixDb = require(path.join(backendDir, "tests", "support", "hotfixTestDb.js"));
  const indexDefinitions = require(path.join(backendDir, "config", "indexDefinitions.js"));
  const eligibility = require(path.join(backendDir, "utils", "bookingEligibility.js"));

  const targetUri = uri || hotfixDb.resolveTestMongoUri();
  const referenceMs = Date.now();
  const plan = buildPlan(referenceMs);

  const runPassword = password || crypto.randomBytes(24).toString("hex");
  const passwordHash = bcrypt.hashSync(runPassword, 10);

  const { client, db } = await hotfixDb.connectDisposable(targetUri, dbName);
  const checks = [];
  const check = (name, ok, detail) => {
    checks.push({ name, ok: Boolean(ok), detail: detail === undefined ? null : detail });
  };

  try {
    const users = plan.users.map((u) => ({ ...u, password: passwordHash }));
    const userDocs = users.map((u) => {
      const { key, ...doc } = u;
      return { ...doc, _id: new ObjectId(doc._id), createdAt: new Date(referenceMs - 60 * DAY_MS) };
    });
    const courseDocs = plan.courses.map(({ key, ...doc }) => ({ ...doc, _id: new ObjectId(doc._id) }));
    const scheduleDocs = plan.schedules.map(({ key, ...doc }) => ({
      ...doc,
      _id: new ObjectId(doc._id),
    }));
    const bookingDocs = plan.bookings.map(({ key, ...doc }) => ({
      ...doc,
      _id: new ObjectId(doc._id),
      createdAt: new Date(referenceMs - 20 * DAY_MS),
    }));

    await db.collection("users").insertMany(userDocs, { ordered: true });
    await db.collection("courses").insertMany(courseDocs, { ordered: true });
    await db.collection("schedules").insertMany(scheduleDocs, { ordered: true });
    await db.collection("bookingMock").insertMany(bookingDocs, { ordered: true });

    // Production index set (users/schedules/bookingMock/reminderDeliveries).
    const collections = {
      usersCollection: db.collection("users"),
      bookingMockCollection: db.collection("bookingMock"),
      schedulesCollection: db.collection("schedules"),
      reminderDeliveriesCollection: db.collection("reminderDeliveries"),
    };
    for (const op of indexDefinitions.getIndexOps(collections)) await op();

    /* ---------------- preconditions ---------------- */

    check("user count", (await db.collection("users").countDocuments()) === plan.users.length, plan.users.length);
    check("course count", (await db.collection("courses").countDocuments()) === plan.courses.length);
    check("schedule count", (await db.collection("schedules").countDocuments()) === plan.schedules.length);
    check("booking count", (await db.collection("bookingMock").countDocuments()) === plan.bookings.length);

    const emails = await db.collection("users").distinct("email");
    check("unique emails", emails.length === plan.users.length);
    const txns = plan.users.flatMap((u) => (u.mocks || []).map((m) => m.transactionId));
    check("unique mock transaction ids", new Set(txns).size === txns.length);
    check(
      "reserved email domain",
      emails.every((e) => e.endsWith(`@${EMAIL_DOMAIN}`))
    );

    const passwordOk = await db.collection("users").findOne({ _id: new ObjectId(USER.eligible) });
    check("bcrypt password verifies", bcrypt.compareSync(runPassword, passwordOk.password));

    for (const schedule of plan.schedules) {
      for (const slot of schedule.timeSlots) {
        check(
          `slot bounds ${schedule.key}/${slot.slotId}`,
          Number.isInteger(slot.slot) && slot.slot >= 0 && slot.slot <= slot.totalSlot,
          `${slot.slot}/${slot.totalSlot}`
        );
      }
    }

    const activeCenter = plan.bookings.filter(
      (b) => b.location === "Test Center" && !/cancelled/i.test(b.status)
    );
    for (const booking of activeCenter) {
      const schedule = plan.schedules.find((s) => s._id === booking.scheduleId);
      const slot = schedule.timeSlots.find((s) => s.slotId === booking.slotId);
      check(
        `seat capacity ${booking.key}`,
        slot.slot <= slot.totalSlot - 1,
        `${slot.slot}/${slot.totalSlot}`
      );
    }

    const bookingTestMs = (dateString, timeString) =>
      Date.parse(`${dateString}T${String(timeString).slice(0, 8)}+06:00`);

    const entitlementFor = (user, targetDate, targetTime, excludeBookingId) => {
      const course = plan.bookings.find((b) => b.userId === user._id);
      const active = plan.bookings.filter(
        (b) =>
          b.userId === user._id &&
          !/cancelled/i.test(b.status) &&
          String(b._id) !== String(excludeBookingId)
      );
      return eligibility.evaluateEntitlement({
        mocks: user.mocks,
        course: "IELTS",
        mode: course ? course.testType : "Computer-Based",
        testStartMs: bookingTestMs(targetDate, targetTime),
        bookings: active,
      });
    };

    const eligibleUser = plan.users.find((u) => u.key === "eligible");
    const homeUser = plan.users.find((u) => u.key === "home");
    const staleUser = plan.users.find((u) => u.key === "stale");
    const s2 = plan.schedules.find((s) => s.key === "s2");
    const s4 = plan.schedules.find((s) => s.key === "s4");

    check(
      "entitlement: eligible -> s2/slot-1",
      entitlementFor(eligibleUser, s2.startDate, "10:00:00", BOOKING.b1).eligible === true
    );
    check(
      "entitlement: home -> replacement date",
      entitlementFor(homeUser, dhakaDateString(referenceMs + 10 * DAY_MS), "11:00", BOOKING.b2).eligible === true
    );
    check(
      "entitlement: stale -> s4/slot-1",
      entitlementFor(staleUser, s4.startDate, "10:00:00", BOOKING.b6).eligible === true
    );

    const b3 = plan.bookings.find((b) => b.key === "b3");
    const b3Ms = bookingTestMs(b3.bookingDate, b3.startTime);
    check("ineligible booking is inside 24h", b3Ms - referenceMs < 24 * 60 * 60 * 1000, Math.round((b3Ms - referenceMs) / 3600000));
    check("ineligible booking is still in the future", b3Ms > referenceMs);

    check(
      "ownership target belongs to another user",
      plan.bookings.find((b) => b.key === "b7").userId !== USER.eligible
    );
    check(
      "PTE course blocks Home system",
      plan.courses.find((c) => c.key === "pte").homeBasedSystems.length === 0
    );

    const fp = fingerprint(plan);
    const failed = checks.filter((c) => !c.ok);

    const summary = {
      version: FIXTURE_VERSION,
      referenceMs,
      referenceDate: new Date(referenceMs).toISOString(),
      referenceDhakaDate: plan.refDay,
      dbName,
      fingerprint: fp,
      password: runPassword,
      ids: {
        users: Object.fromEntries(plan.users.map((u) => [u.key, u._id])),
        courses: Object.fromEntries(plan.courses.map((c) => [c.key, c._id])),
        schedules: Object.fromEntries(plan.schedules.map((s) => [s.key, s._id])),
        bookings: Object.fromEntries(plan.bookings.map((b) => [b.key, b._id])),
        userEmails: Object.fromEntries(plan.users.map((u) => [u.key, u.email])),
      },
      seats: Object.fromEntries(
        plan.schedules.map((s) => [
          s._id,
          Object.fromEntries(s.timeSlots.map((slot) => [slot.slotId, { slot: slot.slot, totalSlot: slot.totalSlot }])),
        ])
      ),
      schedules: Object.fromEntries(
        plan.schedules.map((s) => [s.key, { _id: s._id, startDate: s.startDate, endDate: s.endDate }])
      ),
      bookings: Object.fromEntries(
        plan.bookings.map((b) => [
          b.key,
          {
            _id: b._id,
            userId: b.userId,
            location: b.location,
            scheduleId: b.scheduleId || null,
            slotId: b.slotId || null,
            bookingDate: b.bookingDate,
            startTime: b.startTime || null,
            endTime: b.endTime || null,
            testTime: b.testTime || null,
            status: b.status,
            attendance: b.attendance || null,
          },
        ])
      ),
      counts: { users: plan.users.length, courses: plan.courses.length, schedules: plan.schedules.length, bookings: plan.bookings.length },
      checks,
    };

    if (outPath) fs.writeFileSync(outPath, JSON.stringify(summary, null, 2));

    if (failed.length) {
      const error = new Error(`fixture preconditions failed: ${failed.map((c) => c.name).join(", ")}`);
      error.summary = summary;
      throw error;
    }

    return summary;
  } finally {
    await client.close();
  }
}

/* ------------------------------------------------------------------ */
/* CLI                                                                  */
/* ------------------------------------------------------------------ */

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

module.exports = { FIXTURE_VERSION, USER, COURSE, SCHEDULE, BOOKING, generate, fingerprint, buildPlan };

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  generate({
    backendDir: args.backend,
    dbName: args.db,
    uri: process.env.HOTFIX_TEST_MONGODB_URI,
    outPath: args.out,
  })
    .then((summary) => {
      console.log(`FIXTURE_OK ${summary.fingerprint} ${summary.counts.users}u/${summary.counts.courses}c/${summary.counts.schedules}s/${summary.counts.bookings}b`);
    })
    .catch((error) => {
      console.error("FIXTURE_FAILED", error.message);
      if (error.summary) {
        for (const c of error.summary.checks.filter((x) => !x.ok)) console.error("  FAILED:", c.name, c.detail);
      }
      process.exit(1);
    });
}
