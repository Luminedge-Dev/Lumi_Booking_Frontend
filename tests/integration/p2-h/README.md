# P2-H functional verification infrastructure

## Purpose and exact scope

Durable, deterministic integration-test infrastructure for the canonical frontend
(`Lumi_Booking_Frontend`, branch `feat/production-parity-migration`) and the
release-candidate backend (`Lumi_Booking_Backend`, branch `issues`).

This directory contains **six files only**:

| File | Purpose |
|---|---|
| `fixture.cjs` | deterministic `p2-h-browser-v1` database fixture |
| `fault-proxy.cjs` | loopback pass-through proxy with bounded fault injection |
| `verify-p2h-browser.js` | CDP browser harness for S1–S10 and A1–A2 |
| `verify-p2h-services.cjs` | reconstructed service probes (versions, mail, HTTP, authorization, image optimizer) |
| `run.cjs` | entry gate, isolation, orchestration, cleanup |
| `README.md` | this document |

It does **not** change application behaviour, dependencies, configuration,
authentication, the backend or the frozen reference. P2-H-A is infrastructure
construction; P2-H-B is the acceptance execution.

The P1 Admin infrastructure under `tests/integration/p1-admin-browser/` is
**unchanged** and is not extended by this work.

## Approved repository layout and revisions

| Role | Path | Revision |
|---|---|---|
| Canonical frontend | `Lumi_Booking_Frontend` | `0c6d45a89ff15cfb800da01dd19bf9600b1746e8` |
| Backend | `Lumi_Booking_Backend` | `d86f5b9a56297ac64d154ca4755d8a64df5318bc` |
| Frozen reference | `Luminedge_Booking_Frontend_Production` | `cfae255e2e7f128f5aa7fbd29514e617e13ba020` |

A local Git identity is not a deployed revision. Nothing here proves a hosting
association or a deployed build (`LUM-I39`).

## Requirements

- Node.js 22 (the repository declares `22.x`; `sanitize-html@2.18.2` needs a
  modern 22 runtime on the host that deploys it).
- npm with the committed lockfiles.
- MongoDB 8.0 binaries (`C:\Program Files\MongoDB\Server\8.0\bin\mongod.exe` on
  this machine). A task-owned disposable single-node replica set is started by
  `run.cjs`; port 27017 is refused.
- Microsoft Edge (headless) for the browser harness.
- No external network for the executed tests. `npm ci` is the only authorised
  registry access.

## Supported commands

```bash
# read-only entry gate
node tests/integration/p2-h/run.cjs --mode preflight

# disposable replica set + fixture A/B + fingerprint equality
node tests/integration/p2-h/run.cjs --mode fixture

# reconstructed service probes only (no browser)
node tests/integration/p2-h/run.cjs --mode services

# two independent full browser runs (S1-S10, A1-A2)
node tests/integration/p2-h/run.cjs --mode browser

# Stage A: preflight + syntax + proxy self-test + copies + npm ci + build +
# fixture A/B + services + one smoke browser run
node tests/integration/p2-h/run.cjs --mode self-test

# complete P2-H-B manifest (re-runs everything; does not reuse Stage A evidence)
node tests/integration/p2-h/run.cjs --mode all
```

`P2H_SCENARIOS=S4,S9,A1` narrows a browser run. `P2H_PHASE=smoke` runs only the
scenarios marked `smoke` in the harness (S4, S9, A1).

Each browser pass uses **two fresh Edge sessions** over the same backend,
frontend and fixture: `S1-S9` and `S10,A1,A2`. This avoids cumulative renderer
pressure in a long single session; every scenario still executes and both
sessions are required for a pass. The harness waits for the CDP
`Page.loadEventFired` event rather than polling during a document swap.

For fast iteration on an already built copy:

```bash
node tests/integration/p2-h/run.cjs --mode self-test \
     --reuse <temp-root> --proxy-port <port-baked-into-that-build>
```

`--reuse` skips copies, `npm ci` and the build; it never changes any assertion.
Final evidence must come from a run without `--reuse`.

Exit codes: `0` ok, `10` entry gate, `11` setup/build, `12` browser run,
`13` services, `20` cleanup unconfirmed.

Each component can also be run directly:

```bash
node tests/integration/p2-h/fault-proxy.cjs --self-test
node tests/integration/p2-h/verify-p2h-services.cjs --backend <backend> --mode all \
     --mongo-uri mongodb://127.0.0.1:<non-27017> --frontend-dir <frontend>
```

## Fixture reference-time policy

Version: `p2-h-browser-v1`.

The fixture captures one `referenceMs` per generation. Absolute calendar values
are derived from that instant in **Asia/Dhaka (UTC+06:00)**; the fingerprint
normalises every date to a relative offset (`D+5`, `D+7`, `D+9`, `NOW+12h`) and
every mock expiry/purchase to a day offset. Two independently regenerated
databases therefore compare equal even though their absolute dates differ.

- Eligible bookings: `D+5` (Test Center) and `D+6` (Home).
- Replacement destinations: `D+7` (Test Center), `D+10` (Home).
- Ineligible booking: `NOW+12h` on a dedicated schedule, so it is internally
  consistent and genuinely inside the 24-hour window.
- Attended / completed / cancelled rows: `D+5`, `D+7` with the corresponding
  statuses.
- Mock purchase: `referenceMs - 30 days`; expiry: `referenceMs + 5 years`.

If the fixture is regenerated after a dependency or application change, the
fingerprint is expected to change only if the fixture contract changed.

## Synthetic data inventory

| Group | Count | Notes |
|---|---:|---|
| Users | 9 | eligible, home, ineligible, stale, other, noreg, admin, bdm, teacher |
| Courses | 2 | IELTS (`homeBasedSystems` populated), Pearson PTE (empty → Home blocked) |
| Schedules | 5 | `D+5`, `D+7` (IELTS), `D+6` (PTE), `D+9` (1 seat), `NOW+12h` |
| Bookings | 9 | Test Center, Home, within-24h, completed, pending+attendance, cancelled, ownership, second eligible |

All identities are synthetic; every email uses `example.test`; passwords are
bcrypt-hashed per run; JWTs are minted per run and never written to disk.

**Course identifiers are the frontend's hardcoded ones**
(`67337c880794d577cd982b75` IELTS, `...b76` Pearson PTE). The booking page
receives a **course** id in `/dashboard/booking/[bookingId]` and the backend
matches `schedules.courseId`, so arbitrary fixture ids would return no
schedules. The reschedule page receives a **booking** id.

### Scenario-level reset strategy

- `resetBooking(key)` restores the booking document's destination, status,
  time fields and clears `rescheduleCount`, `lastIdempotencyKey`,
  `lastIdempotencyHash`, `lastRescheduleOpId`, `rescheduledAt` and
  `rescheduleHistory`.
- Every schedule slot is restored to the fixture's `seats` baseline.
- `sessionStorage` is cleared between independent cases; a reload within the
  same tab intentionally preserves it (that is the contract under test).
- The fault proxy's rules and scenario label are cleared before each scenario.
- No scenario reuses an already-mutated booking while asserting its original
  state.

## Fault proxy

`fault-proxy.cjs` listens only on `127.0.0.1` and forwards to exactly one
validated loopback upstream.

Modes:

| Mode | Behaviour |
|---|---|
| `pass` | transparent forward (default) |
| `delay` | complete the upstream request, release the response after `delayMs` |
| `dropAfterForward` | forward, wait for the upstream response/commit, destroy the client socket |
| `respond` | answer locally with a status/body; never forward |
| `failBeforeForward` | destroy the client socket before forwarding |

Control is a token-gated loopback endpoint (`POST /__p2h/control` with
`X-P2H-Control`). It is not a public administration route. The ledger records
method, path, forwarding status, injected-vs-real, hashed idempotency key, body
SHA-256, bytes and timing; it never records raw tokens, cookies or bodies.

The proxy forwards the real `Origin`, `Authorization`, `Cookie`,
`Idempotency-Key`, body and query string. CORS preflight is forwarded to the real
backend, so the backend's own CORS is exercised.

## Network and process safety

- The committed P1 outbound guard (`tests/integration/p1-admin-browser/outbound-guard.cjs`)
  is reused unchanged after hash verification. It is preloaded into the fixture,
  backend, frontend and harness processes.
- The browser is outside that guard, so the harness enables CDP `Fetch`
  interception: every non-loopback request is failed and recorded. Approved
  image URLs are fulfilled with synthetic PNG bytes at the browser boundary.
- The image optimizer (server-side) is exercised only with an explicitly scoped
  synthetic transport (`optimizer-stub.cjs`, generated under the temp root)
  that answers the nine approved URLs and delegates everything else to the
  guard. No real imgbb/getpublii request is made.
- A fresh Edge profile is created per run and removed afterwards (with a sweep).
- Only recorded child PIDs are stopped. The developer's MongoDB service and
  unrelated processes are never touched.
- Inherited MongoDB, SMTP, JWT, CORS and hosted-build variables are stripped from
  every child environment.

## S1–S10 and A1–A8 mapping

| ID | Coverage | Evidence |
|---|---|---|
| S1 | month/day schedule discovery, available/full slots, failure + retry | request ledger, DOM text |
| S2 | Test Center and Home rescheduling against the real backend | PATCH ledger, booking doc, seat counters, credits |
| S3 | within-24h, completed, attended, cancelled refusals; zero mutations. A cancelled booking is not returned by `GET /user/bookings/:userId`, so the cancelled branch is unreachable through this route; the harness asserts the definitive not-found refusal instead | DOM text, PATCH count |
| S4 | secure reschedule navigation; no DELETE/obsolete flow; `oldBookingId` presentation | URL, ledger, glow class |
| S5 | correct booking identity; stale response cannot replace the current booking | DOM text, delayed read |
| S6 | stale availability → real 409; state preserved; pending cleared | PATCH status, booking doc, sessionStorage |
| S7 | lost response after commit, injected 503, injected 500, transport failure | proxy ledger, sessionStorage, reload, verify status |
| S8 | duplicate clicks → one mutation; key rotation after 409 | PATCH count, key hashes |
| S9 | four cards, approved images, synthetic decode, hover, keyboard, unregistered state | DOM, CDP mouse, interception log |
| S10 | Admin/BDM/Teacher detail routes; middleware redirects; backend authority | DOM rows, ledger, services A6 |
| A1 | recharts and chart.js with real data | SVG geometry, non-blank canvases |
| A2 | jsPDF table export and html2canvas TRF export | downloaded PDF structure |
| A3 | controlled image rendering (browser + optimizer transport) | S9 + services `images` |
| A4 | reconstructed D2 mail checks | 22 checks, loopback SMTP sink |
| A5 | reconstructed D2 HTTP matrix | 20 checks |
| A6 | direct backend authorization matrix | 19 checks |
| A7 | 478 frontend / 395 backend regressions | run by explicit file list (P2-H-B) |
| A7b | committed P1 harness, unchanged, one fresh run | 36 scenarios |
| A8 | fresh tsc/lint/local build/hosted build | P2-H-B |

## Required evidence per scenario

Each scenario records named assertions and the evidence that proves them:
request-ledger rows, booking/schedule documents, `sessionStorage`, DOM text,
computed styles, downloaded files, intercepted image URLs, and process/cleanup
facts. A scenario with no executed assertions is `BLOCKED` or `NOT RUN`, never
`PASS`.

## Cleanup and failure interpretation

Cleanup stops recorded PIDs, removes the disposable database directory, deletes
the task-owned temp root and sweeps browser profiles. A cleanup that cannot be
confirmed is exit `20` and is reported as an incomplete acceptance condition.

Failure classes used in the report: application regression, contract/expectation
discrepancy, fixture-precondition defect, harness/fault-injection defect,
infrastructure/environment limitation, known existing issue, safety breach.
Only authorised test-infrastructure defects are fixed.

## P2-H-A versus P2-H-B

- **P2-H-A** builds and validates this infrastructure. Its evidence is
  representative: syntax, fixture determinism, proxy self-test, service probes
  and a browser smoke. It is **not** acceptance.
- **P2-H-B** is the complete manifest: two independent browser runs, A1–A3/A6
  in both where appropriate, A4/A5/A6 once, A7 frontend (normal + serial) and
  backend, A7b, A8 both builds, and final artifact/cleanup verification.

## Known limitations

- The fixture is a deterministic equivalent, not a captured production dataset.
- The browser process is outside the Node outbound guard; CDP interception is
  page-scoped, not OS-level isolation.
- The optimizer probe requires the synthetic transport; without it the probe is
  `NOT EXECUTED` rather than claimed.
- Local evidence is never staging or deployment evidence (`LUM-I49`,
  `LUM-I39`).
- `LUM-I29` remains open; no dependency change is authorised here.
