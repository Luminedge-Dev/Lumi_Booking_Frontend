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
construction; P2-H-B is the acceptance execution; P2-H-B-C1 corrects the
lifecycle gate and orchestration coverage (`LUM-I86`, `LUM-I87`) without
changing any application assertion. P2-H-B-C2 reconciles the verified backend
baseline with the committed P3-FAST-01 CORS preflight caching corrective
(`maxAge: 600`) and keeps the lifecycle-aware gate strict. P2-H-B-C3 resolves
the three confirmed infrastructure blockers (`LUM-I88` hosted-build fallback
classification, `LUM-I89` explicit validated MongoDB executable contract, and
`LUM-I90` Phase 1 backend identity reconciliation) without application changes.
P2-H-B-C4 adds the outstanding supplementary integration coverage for
`LUM-I87`: S8-A/B/C/D rapid-interaction diagnostics, S7 operation-identity
evidence, cross-booking invariants, keyboard interaction verification,
direct-CORS matrix + browser preflight reuse, active TRF Bar-chart runtime
verification, and the eight remaining PDF export surfaces.

**P2-H-TRF-C1 (LUM-I92 application correction).** This slice deliberately
permits the exact application path `src/app/(withDashboard)/dashboard/trf/page.tsx`
(plus the focused regression assertions in the existing
`tests/phase03a-pdf-stack.test.mjs` suite). The student `/dashboard/trf` page
now resolves the authenticated session identity, loads the student's own live
bookings, requires an explicit `?scheduleId=` or unambiguous single-booking
selection, calls the schedule-scoped owner-or-staff
`GET /api/v1/admin/feedback-status/:userId/:scheduleId` and
`GET /api/v1/admin/get-admin-section/:userId/:scheduleId` contracts via the
authorized `http` client, prevents stale cross-schedule writes with a request
ticket and `AbortController`, and exposes truthful unavailable/incomplete/error
states without exporting unloaded placeholder data. A new supplementary
scenario `TRFS` (33 checks) verifies endpoint contract, ownership/authorization,
multi-schedule isolation, stale-response safety, zero-vs-missing values,
unpublished/incomplete/error/retry states, Home booking-id keying and PDF
semantic correspondence. A2 is strengthened from 4 to 10 checks (admin table
PDF columns/records/exclusions; student DOM and PDF correspondence/filename).
The accepted 12 browser groups now hold 119 checks (existing 113 assertions
preserved, 6 added in A2); the 18 supplementary scenarios hold 171 checks
(existing 17/136 plus `TRFS` 33 and PDF8's two added raster checks).

The P1 Admin harness, fixture and outbound guard under
`tests/integration/p1-admin-browser/` remain unchanged in their harness/fixture
bytes; P1 `run.cjs` was narrowly reconciled in C3 and again in P2-H-TRF-C1 to
allow only the exact approved TRF corrective application/test paths and to pin
their reviewed hashes alongside the protected application artifacts (the
directory still contains exactly five files, and its protected hashes are
updated in `P1_INTEGRATION_HASHES`).

## Approved repository layout and revisions

| Role | Path | Revision |
|---|---|---|
| Canonical frontend baseline | `Lumi_Booking_Frontend` | `682dc30538d701373f9f34c1f6c9aca35435ade6` |
| Backend (verified P3-FAST-01 baseline) | `Lumi_Booking_Backend` | `5f5bfbb149efab4a67ea5b987557a5e563f5f333` |
| Frozen reference | `Luminedge_Booking_Frontend_Production` | `cfae255e2e7f128f5aa7fbd29514e617e13ba020` |

`682dc30` is the committed P2-H-A baseline. Authorised corrective descendants
may touch **only** the exact integration infrastructure paths
`tests/integration/p2-h/run.cjs`, `tests/integration/p2-h/README.md`,
`tests/integration/p2-h/fixture.cjs`, `tests/integration/p2-h/verify-p2h-browser.js`,
`tests/integration/p2-h/verify-p2h-services.cjs`,
`tests/integration/p1-admin-browser/run.cjs`,
`tests/integration/p1-admin-browser/README.md`, plus the P2-H-TRF-C1 exact
application corrective path `src/app/(withDashboard)/dashboard/trf/page.tsx`
and its focused regression assertion file
`tests/phase03a-pdf-stack.test.mjs`; the gate accepts that state as
`committed-corrective`. It does not hardcode a future corrective SHA, so it
does not become stale when this file is committed. The directory inventory is
checked separately (exactly six P2-H files and five P1 files); any extra file is
rejected. The reviewed bytes of `fixture.cjs`, `fault-proxy.cjs`,
`verify-p2h-browser.js` and `verify-p2h-services.cjs` are pinned in
`P2H_IMMUTABLE_HASHES`; the reviewed bytes of the two TRF corrective
application/test files are pinned in `TRF_CORRECTIVE_HASHES`; no directory-wide
application exemption exists. Tampering with any pinned artifact is rejected
even inside an authorised directory.

The backend gate requires the exact verified SHA `5f5bfbb` (the P3-FAST-01
CORS preflight caching corrective; parent `d86f5b9`, modifying only `app.js`
and `tests/hotfix/fix-cors-patch.test.js`, with `package.json` and
`package-lock.json` hashes unchanged). It does not accept an arbitrary
backend HEAD, branch name or backend ancestry.

A local Git identity is not a deployed revision. Nothing here proves a hosting
association or a deployed build (`LUM-I39`).

## Requirements

- Node.js 22 (the repository declares `22.x`; `sanitize-html@2.18.2` needs a
  modern 22 runtime on the host that deploys it).
- npm with the committed lockfiles.
- MongoDB server binary supplied explicitly via the shared runner contract:
  set `MONGOD_BIN` to an **absolute path** to a `mongod` executable (PowerShell
  example: `$env:MONGOD_BIN = "C:\<path>\<mongod>.exe"`). Both this runner and
  the P1 Admin runner require it, verify that the file exists, is a file and
  responds to `--version` with a MongoDB `db version vX.Y.Z`, record the
  reported version before tests, and never search `PATH`, hardcode a developer
  path, connect to an existing service or auto-download a binary. Locally
  authorised and verified in P2-H-B-C3 with MongoDB **8.2.6**; historical
  baseline was 8.0.32 (this is not a production compatibility claim). A
  task-owned disposable single-node replica set is started on a free loopback
  port with a task-owned dbpath; port 27017 is refused and existing-port reuse
  is rejected.
- Microsoft Edge (headless) for the browser harness.
- No external network for the executed tests. `npm ci` is the only authorised
  registry access.

## Supported commands

```bash
# read-only, lifecycle-aware entry gate
node tests/integration/p2-h/run.cjs --mode preflight

# pure gate-predicate simulations (baseline, candidate, successor, negatives)
node tests/integration/p2-h/run.cjs --mode gate-self-test

# pure stage-accounting / failure-propagation / cleanup-exit simulations
node tests/integration/p2-h/run.cjs --mode orchestrate-self-test

# focused hosted-origin and MongoDB-contract self-tests (MONGOD_BIN required)
node tests/integration/p2-h/run.cjs --mode infra-self-test

# controlled negative validators: PDF, invariants, idempotency, chart, coverage
node tests/integration/p2-h/run.cjs --mode supplementary-self-test

# controlled failure-evidence retention/sanitization/exit-code proof
node tests/integration/p2-h/run.cjs --mode evidence-self-test

# guarded disposable MongoDB startup, primary probe and cleanup proof
node tests/integration/p2-h/run.cjs --mode mongo-runtime-self-test

# disposable replica set + fixture A/B + fingerprint equality (+ services)
node tests/integration/p2-h/run.cjs --mode fixture

# reconstructed service probes only (no browser), including direct CORS + optimizer
node tests/integration/p2-h/run.cjs --mode services

# two independent full browser runs (accepted 12/119 + supplementary 18/171 checks)
node tests/integration/p2-h/run.cjs --mode browser

# Stage A: preflight + syntax + proxy self-test + copies + npm ci + build +
# fixture A/B + services + one smoke browser run
node tests/integration/p2-h/run.cjs --mode self-test

# complete executable acceptance manifest; committed state only
node tests/integration/p2-h/run.cjs --mode all
```

`P2H_SCENARIOS=S4,S9,A1` narrows a browser run. `P2H_PHASE=smoke` runs only the
scenarios marked `smoke` in the harness (S4, S9, A1). Final acceptance must not
use `P2H_SCENARIOS` to omit a required scenario.

Each browser pass uses fresh Edge sessions over the same backend, frontend and
fixture: the accepted groups `S1-S9`, `S10,A1,A2` and the supplementary group
(`CORSB`, `S8A-D`, `S7X`, `INV`, `KBD`, `TRFB`, `PDF1-PDF8`, `TRFS`). Every
accepted assertion still executes in the original two groups; the supplementary
group has its own fresh profile (and `CORSB` runs first, before any API call) so
preflight-cache observations start from an isolated browser context. The
harness waits for the CDP `Page.loadEventFired` event rather than polling during
a document swap.

The scenarios deliberately use the real isolated Express backend through the
fault proxy, real CDP mouse/keyboard input and genuine browser downloads. PDF
verification combines structure, page count, extracted content text (for jsPDF
table exports) and, for html2canvas raster exports, decoded page images compared
with a CDP screenshot of the rendered DOM pages (with a bounded ±12px baseline
alignment for field templates) and per-field same-vs-wrong-schedule
correlation; it does not claim OCR or text extraction for raster pages. All
cross-booking/invariants/idempotency evidence uses sanitized ledger rows
(hashed keys and payload hashes only).

For fast iteration on an already built copy:

```bash
node tests/integration/p2-h/run.cjs --mode self-test \
     --reuse <temp-root> --proxy-port <port-baked-into-that-build>
```

`--reuse` skips copies, `npm ci` and the build; it never changes any assertion.
`--mode all` refuses `--reuse`, because final acceptance must come from a fresh
install and build. Final evidence must also come from a clean committed state.

Exit codes: `0` ok, `10` entry gate (including a refused candidate/dirty
`--mode all`), `11` setup/build, `12` browser run, `13` services, `14`
verification stage (tsc/lint/regression/P1/artifact integrity), `20` cleanup
unconfirmed.

Each component can also be run directly:

```bash
node tests/integration/p2-h/fault-proxy.cjs --self-test
node tests/integration/p2-h/verify-p2h-services.cjs --backend <backend> --mode all \
     --mongo-uri mongodb://127.0.0.1:<non-27017> --frontend-dir <frontend> \
     [--frontend-origin http://127.0.0.1:<port>]
```

## Entry-gate lifecycle (`LUM-I86`; P2-H-B-C2/C3)

The gate classifies the repository before anything is installed or started. It
never accepts an arbitrary descendant merely because it shares an ancestor.

| State | Condition | Final acceptance |
|---|---|---|
| `baseline` | `HEAD == 682dc30`, worktree and index clean | yes |
| `candidate` | index clean, no untracked files; committed changes since `682dc30` (if any) and all unstaged changes are limited to the exact authorised P1/P2-H paths listed above; pinned artifact hashes must match the reviewed bytes | **no** — `--mode all` refuses |
| `committed-corrective` | `HEAD` descends from `682dc30`, clean, and every path touched by `682dc30..HEAD` is one of the exact authorised P1/P2-H paths | yes |

`candidate` covers both review of the first corrective on the `682dc30`
baseline and an uncommitted successor corrective on top of an already committed
corrective. Once the developer commits it, the same changes classify as
`committed-corrective` without any future SHA being hardcoded.

The committed-path check uses both the net tree difference **and** every path
named by commits in the range, so an unauthorised edit that was later reverted
is still rejected. The tracked count must stay `163`; all protected
application, dependency, P1 and P2-H immutable hashes are still verified.
Backend identity remains an exact SHA check (`5f5bfbb`), and any unknown or
dirty backend revision is rejected.

Runner identity: the gate prints the SHA-256 of `run.cjs`. In a committed state
the worktree is the committed blob. A reviewer may pin the reviewed bytes with
`--expect-runner-sha <sha256>` (or `P2H_EXPECT_RUNNER_SHA`); a mismatch fails
the gate. There is no skip flag and no unrestricted bypass.

**Post-commit procedure.** After the developer commits this corrective:

1. `node tests/integration/p2-h/run.cjs --mode preflight` → expect
   `19/19 [committed-corrective]` (18 prior checks plus the TRF corrective
   artifact-hash guard).
2. `node tests/integration/p2-h/run.cjs --mode all` → the complete executable
   manifest below.

Gate self-test is 31/31 (28 existing plus 3 TRF-scope/hash negative cases);
supplementary self-test is 28/28 (25 existing plus 3 raster-correspondence
negatives). P1 gate self-test remains 19/19 and P1 preflight remains 9/9.

A candidate-state `--mode preflight` is expected to pass while reviewing the
corrective, but that is **not** final acceptance. `--mode all` refuses a
candidate worktree with exit code `10`.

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

**Supplementary TRF data (P2-H-TRF-C1, excluded from the fingerprint):**
`eligible` has distinguishable complete results for s1 (L7/R7.5/W6.5/S7/O7.0,
`P2H Synthetic Centre`, `P2H-SCHEME`) and s2 (L6/R6.5/W5.5/S5.5/O6.0,
`P2H Synthetic Centre S2`, `P2H-SCHEME-S2`); `home` has a Home-booking-id-keyed
result (`BOOKING.b2`) with a legitimate Listening `0` and derived overall `4.5`;
`other` has complete s2 marks with missing feedback for Reading/Writing/Speaking;
`stale` has a partial s2 result (missing Writing/Speaking/Overall/result date/
centre/scheme). Existing inventory fields and fingerprint `AF6DE776…` are
unchanged.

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
- `resetAllBookings()` applies that reset to every fixture booking. Accepted A2
  calls it before any navigation or API/PDF evidence so earlier accepted
  scenarios that legitimately reschedule bookings (notably S8 moving b1 from s1
  to s2) cannot leak state into A2 (LUM-I93); supplementary scenarios use the
  same helper for case isolation.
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
  guard. No real imgbb/getpublii request is made. `--mode services` and
  `--mode all` start the built frontend with this transport and pass its origin
  to the service probe; they never run the optimizer against an ordinary
  `next start`.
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
| A2 | jsPDF Admin schedule/detail table export and html2canvas student TRF export: expected columns/authorized s1 records/exclusions, verified DOM data, candidate filename and raster-DOM correspondence | downloaded PDF structure + extracted text or decoded raster correlation (10 checks) |
| A3 | controlled image rendering (browser + optimizer transport) | S9 + services `images` |
| A4 | reconstructed D2 mail checks | 22 checks, loopback SMTP sink |
| A5 | reconstructed D2 HTTP matrix | 20 checks |
| A6 | direct backend authorization matrix | 19 checks |
| A7 | 478 frontend / 395 backend regressions | run by explicit file list (P2-H-B) |
| A7b | committed P1 harness, unchanged, one fresh run | 36 scenarios |
| A8 | fresh tsc/lint/local build/hosted build | P2-H-B |
| CORSB | browser cross-origin preflight reuse (fresh profile), 1 OPTIONS per repeated GET/PATCH, 200/200/409 replay/conflict, auth 401, one mutation | proxy ledger + DB/credits/capacity |
| S8A | synchronous DOM event burst (5 dispatches) -> 5 same-key PATCH attempts, one committed effect | backend idempotency/CAS evidence |
| S8B | rapid real CDP mouse clicks on in-flight confirmation -> one request/mutation | CDP input + ledger |
| S8C | mixed Space/Enter/mouse activation -> one request/mutation | CDP input + ledger |
| S8D | repeated submission during delayed pending request -> one request/mutation, controls disabled | delay rule + DOM/ledger |
| S7X | lost response reconcile/retry, injected 503 retry, 409 key rotation, distinct operations; sanitized ledger hashes | 17 checks |
| INV | cross-booking invariants across success, rejection, duplicate, uncertain recovery; all bookings/schedules/users compared | 11 checks, `evaluateBusinessInvariants` |
| KBD | Tab focus + focus-visible, Enter/Space card activation, confirmation disabled/enabled, pending and uncertain controls | real CDP keyboard/mouse |
| TRFB | FinalTRFPage active Bar chart data `[7,7.5,6.5,7,7]`; `/dashboard/trf` PDF-only runtime path | canvas pixels + React chart props |
| PDF1-PDF8 | remaining eight PDF surfaces (admin/BDM/Teacher home/detail/TRF + FinalTRFPage) | structure, text or raster non-white coverage, synthetic-content checks; PDF8 adds DOM-raster page and field correspondence |
| TRFS | Student TRF retrieval/authorization/accuracy: two-parameter owner endpoints, no one-param/404 calls, no fetch loop, s1/s2 mapping, schedule switch, query `userId`/foreign/malformed schedule rejection, unpublished/incomplete/missing-feedback/Home-zero-derived states, injected failure+retry, delayed stale-response safety, unauthenticated redirect, backend 401/403 boundary, s1/s2/Home PDF raster page+field correspondence/discrimination | 33 checks; request ledger, DOM values, decoded PDF rasters |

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

**Sanitized failure-evidence retention (P2-H-B-C6).** Before browser-stage
cleanup, a failed browser run writes a bounded JSON summary to
`%TEMP%\opencode\p2h-failure-evidence\p2h-failure-browser-<timestamp>.json`
(or the platform equivalent of `os.tmpdir()/opencode/p2h-failure-evidence`).
The summary is outside the disposable temp root and records the stage failure
exit code, run/scenario identity, failed checks, exception message and stack,
failed step, sanitized runtime state and recent proxy status rows. Any failure
screenshot is stored as a sibling PNG referenced by the JSON. Authentication
tokens, cookies, headers, passwords, secrets and storage values are redacted or
omitted; disposable databases, profiles, installs and temp roots are still
removed. The runner prints `failure evidence: <path>` on failure and preserves
the original failure exit code (cleanup failure still dominates with exit 20).
`--mode evidence-self-test` proves this mechanism with a controlled synthetic
failure.

Failure classes used in the report: application regression, contract/expectation
discrepancy, fixture-precondition defect, harness/fault-injection defect,
infrastructure/environment limitation, known existing issue, safety breach.
Only authorised test-infrastructure defects are fixed.

## `--mode all` acceptance manifest

`--mode all` refuses a `candidate` or dirty state and then executes, in order:

| Stage | Executes | Exit |
|---|---|---|
| `syntax` | `node --check` on the five code files | 11 |
| `proxy-self-test` | `fault-proxy.cjs --self-test` (12/12) | 11 |
| `copies` | tracked frontend (minus `tests/integration/`) and backend copies | 11 |
| `install` | `npm ci` for backend and frontend | 11 |
| `hosted-copy` | isolated second frontend copy (including `node_modules`) | 11 |
| `build-local` | production build with the task-owned loopback proxy origin; route inventory and origin scan | 11 |
| `hosted-build` | production build with `NETLIFY=true` and `https://api.example.test`; route inventory, structurally verified compiled config origin (dead dev fallback and exact framework defaults classified inert; active/uncertified loopback fails) | 11 |
| `typecheck` | `tsc --noEmit` | 14 |
| `lint` | `npm run lint` | 14 |
| `mongo` | validated `MONGOD_BIN` version recorded; disposable single-node replica set on loopback, non-27017 | 11 |
| `fixture` | generations A/B, 30/30 each, fingerprint equality | 11 |
| `frontend-suites` | 17 permanent suites, `node --test --test-reporter=tap` (P2-H-TRF-C1 adds focused TRF contract/export assertions to the existing Phase 03A suite) | 14 |
| `frontend-suites-serial` | same list with `--test-concurrency=1` | 14 |
| `backend-suites` | 17 suites against the disposable replica set | 14 |
| `services-optimizer` | 79 reconstructed service checks **plus** 14 controlled optimizer checks over a synthetic-transport `next start` (legacy baseline 93) **plus** 12 direct CORS checks | 13 |
| `browser` | two independent runs: accepted 12 groups (119 checks: original 113 preserved + 6 strengthened A2) + supplementary 18 scenarios (171 checks: original 17/136 preserved + TRFS 33 + PDF8 +2) with mandatory coverage enforcement | 12 |
| `p1-admin` | committed P1 Admin runner (reconciled backend identity/Mongo contract; 36/36 × 2) | 14 |
| `artifact-integrity` | re-runs the lifecycle gate with the reviewed runner hash pinned | 14 |

Every stage records id, required flag, exit code, duration and a detail string
in the JSON summary. A successful orchestrator exit cannot conceal a failed or
omitted mandatory stage: a required failure stops the sequence and becomes the
exit code, and the stage list is asserted against `ALL_STAGE_IDS` at runtime.

The optimizer is only executed with the controlled synthetic transport
(`optimizer-stub.cjs`) and the committed outbound guard. Passing
`--frontend-origin` alone would let the real optimizer fetch a remote image, so
the runner never does that.

### Coverage integrated by P2-H-B-C4 and P2-H-TRF-C1

The supplementary scenarios are part of the `browser` stage (and direct CORS
is part of the `services-optimizer` stage); there is no undocumented manual
step. Remaining boundaries must still be respected:

- **TRF Bar chart:** `src/components/FinalTRFPage.tsx` (rendered by
  `/admin/finaltrf?userId=...&scheduleId=...`) is the active Bar-chart consumer
  and is validated at runtime (canvas pixels + labels/data/colours). The
  `/dashboard/trf` page imports `Bar`/registers ChartJS but renders a PDF-only
  view with no `<Bar>` element; its runtime path is verified as such (no
  invented chart) after schedule-scoped data loads.
- **Student TRF (LUM-I92 correction):** `/dashboard/trf` resolves identity from
  the JWT only (query `userId` ignored), loads the student's own live bookings
  from `/api/v1/user/bookings/:userId`, requires explicit `?scheduleId=` or a
  single unambiguous booking (multiple bookings never auto-pick latest/first),
  and calls only the two-parameter owner-or-staff feedback/admin endpoints via
  the authorized `http` client. Truthful states: no booking, unpublished
  (`trf-empty`), incomplete (`trf-incomplete`, no export), missing examiner
  feedback notice on complete marks, API error + Retry, stale-response ticket/
  abort isolation, unauthenticated `/login` redirect. The PDF button renders
  only in verified `ready` state and the handler re-checks that state.
- **Raster PDF verification (no OCR claim):** jsPDF table exports are checked by
  extracted text (A2 admin table plus PDF1-PDF7). html2canvas TRF exports
  (student A2/TRFS and PDF8 FinalTRFPage) are checked by structure/page count,
  embedded image dimensions/coverage, and a CDP screenshot of the rendered DOM
  pages (with the component's reviewed print stylesheet applied to the live
  reference only) correlated with decoded PDF page images. For TRFS, each key
  field/feedback box is located in the PDF raster by local template alignment
  (bounded ±12px for html2canvas baseline differences), must match the rendered
  same-schedule DOM (`>=0.40`), and for changed values must beat the
  wrong-schedule DOM (per-field margin `>=0.03`, mean margin `>=0.10`; `Test
  Date` is exempt from per-field margin because only trailing digits differ).
  No OCR or text extraction is claimed for raster pages.
- **`LUM-I91` remains open (High, inherited):** the TRF PDF checks prove export
  correctness for the synthetic tested dataset only. They do not establish
  complete export for schedules above 500 bookings and do not change the
  existing 500-record retrieval cap.
- **Controlled negatives:** `--mode supplementary-self-test` (28 cases) proves
  the validators reject invalid/empty PDFs, forbidden content, blank raster
  pages, missing correlation/wrong-schedule non-discrimination, duplicate
  mutation evidence, missing idempotency hashes, credit/capacity drift, wrong
  chart mapping, missing mandatory scenarios and accepted assertion-baseline
  drift. `--mode gate-self-test` (31 cases) rejects unrelated application
  changes, TRF-adjacent changes, and tampered reviewed TRF corrective bytes.
  No canonical application file is corrupted by the self-tests.
- Browser-level CORS reuse is verified in a fresh Edge profile; direct CORS
  matrix checks run against the real isolated Express backend in `services`.
- Full committed `--mode all` acceptance remains a separate step after commit;
  this README does not claim committed acceptance from a candidate run.

## P2-H-A versus P2-H-B

- **P2-H-A** builds and validates this infrastructure. Its evidence is
  representative: syntax, fixture determinism, proxy self-test, service probes
  and a browser smoke. It is **not** acceptance.
- **P2-H-B** is the complete manifest: two independent browser runs, A1–A3/A6
  in both where appropriate, A4/A5/A6 once, A7 frontend (normal + serial) and
  backend, A7b, A8 both builds, and final artifact/cleanup verification.
- **P2-H-B-C1** repaired the stale lifecycle gate and the
  orchestration/optimizer coverage. **P2-H-B-C3** resolved `LUM-I88`/`I89`/`I90`.
  **P2-H-B-C4** added the remaining supplementary coverage for `LUM-I87`.
  **P2-H-TRF-C1** fixes `LUM-I92` in the exact student TRF application path,
  extends A2/PDF8/TRFB and adds TRFS plus focused permanent regression
  assertions. **P2-H-B-C5** resolves `LUM-I93`: accepted A2 restores all fixture
  bookings and seat counters through the existing `resetAllBookings()` helper
  before navigation, so the S8 reschedule of b1 to s2 cannot leak into A2
  (committed as `d400712`). **P2-H-B-C6** persists sanitized failure evidence
  before cleanup, records stack/failed-step diagnostics, adds the controlled
  `--mode evidence-self-test`, and corrects the TRFS date-field fixture
  fragility (`LUM-I96`) without weakening assertions or thresholds.
  C4, TRF-C1, C5 and C6 must be committed before `--mode all` can run the full
  committed manifest; candidate evidence is not acceptance.

## Known limitations

- The fixture is a deterministic equivalent, not a captured production dataset.
- The browser process is outside the Node outbound guard; CDP interception is
  page-scoped, not OS-level isolation.
- The optimizer probe requires the synthetic transport. `--mode services` and
  `--mode all` supply it automatically; a direct `verify-p2h-services.cjs` run
  without `--frontend-origin` reports `NOT EXECUTED` rather than claiming it.
- A `candidate` worktree is reviewable but is not final acceptance; only a
  clean `baseline` or `committed-corrective` state may run `--mode all`.
- The accepted 12 browser groups hold 119 checks (original 113 preserved, A2
  strengthened from 4 to 10 checks); the 18 supplementary scenarios hold 171
  checks (original 17/136 preserved, TRFS 33, PDF8 8).
- jsPDF table exports are verified by extracted text; html2canvas TRF exports
  (A2 student, TRFS student/Home, PDF8 FinalTRFPage) are verified by decoded
  raster-to-rendered-DOM page and field correlation. No OCR is performed.
- `LUM-I92` is corrected and committed in TRF-C1 (`38d365a`); `LUM-I93` A2
  fixture-state isolation is corrected and committed in P2-H-B-C5 (`d400712`);
  `LUM-I95` TRFB pre-check failure root cause remains unresolved (not reproduced
  in P2-H-B-C6 focused/order checks on Edge 159.0.4402.72); `LUM-I96`
  TRFS date-field raster-margin fixture fragility is corrected in P2-H-B-C6
  by making the synthetic s2 `Result Publishing Date` clearly distinct
  (`referenceMs + 30 days`), preserving all assertions and thresholds;
  `LUM-I91` (TRF >500 truncation) remains open and untouched; no test here
  claims all-record export completeness above the synthetic dataset.
- Local evidence is never staging or deployment evidence (`LUM-I49`,
  `LUM-I39`).
- `LUM-I29` remains open; no dependency change is authorised here.
- No Netlify CDN or hosting-association parity is claimed.
