# P1 Admin browser regression - durable infrastructure (P2-H-FIXTURE)

This directory reconstructs the missing fixture for the retained Phase 1 Admin
browser harness and packages the whole isolated run so it can be reproduced by
another developer without the original deleted database.

It exists because of **LUM-I83**: the harness was kept, the disposable database
was not, so the accepted 36-check browser baseline could not be re-executed.

Nothing here is part of the ordinary unit-test inventory. The five files are
`.cjs`/`.js`/`.md` and are executed explicitly; they are never picked up by the
17 `tests/*.test.mjs` suites, and no npm script or CI workflow was added.

**P2-H-TRF-C1 worktree/vetting reconciliation:** the P1 gate now accepts the
exact approved LUM-I92 corrective paths `src/app/(withDashboard)/dashboard/trf/page.tsx`
and `tests/phase03a-pdf-stack.test.mjs` in addition to the integration
directories, and pins their reviewed bytes alongside the six prior protected
artifacts (8 total). No directory-level application exemption is permitted;
any other application or dependency change still fails the entry gate. The
frozen P1 harness, fixture, outbound guard, execution counts (36/36 × 2) and
preflight count (9/9) are unchanged.

## Contents

| File | Role |
|---|---|
| `verify-p1g-browser.js` | The historical harness, preserved **byte for byte** (SHA-256 `7946EC8AFB03DF326DF0CE4050AC1BBA2B674FACF6FB48EEC3A9583889B4DA6B`). Not edited. |
| `fixture.cjs` | Deterministic synthetic fixture generator (29 students, staff identities, mock ledgers) plus its own precondition checks and fingerprint. |
| `run.cjs` | Orchestrates MongoDB, fixture, backend, frontend, browser harness, assertions and cleanup. |
| `outbound-guard.cjs` | Process-level Node outbound-network safeguard preloaded into the runtime processes. |
| `README.md` | This document. |

## Requirements

- Node.js **22.x** (verified with v22.23.1), npm 10.x.
- MongoDB server binaries supplied explicitly through the shared runner
  contract: set the `MONGOD_BIN` environment variable to an **absolute path**
  to a `mongod` executable. The runner requires the variable, checks that the
  file exists and is a runnable MongoDB server (via `--version`), records the
  reported version, and refuses to fall back to `PATH`, an existing service,
  a hardcoded developer path or an automatic download. Locally verified with
  MongoDB **8.2.6** (historical baseline was 8.0.32; this does not assert
  production MongoDB compatibility). No service is used; a task-owned
  disposable instance is started on a free loopback port with a task-owned
  dbpath, bound only to `127.0.0.1`, never port 27017.
- Microsoft Edge at
  `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe` (the harness
  default; overridable through `P1G_EDGE` if the harness is run by hand).
- The three repositories at the approved workspace layout.

## Approved repository layout

```text
D:\work\luminedge_Booking\
  Lumi_Booking_Backend\                     backend release candidate (read-only here)
  Lumi_Booking_Frontend\                    canonical frontend (this repository)
  Luminedge_Booking_Frontend_Production\    frozen reference (read-only here)
```

The runner resolves those paths from its own location and refuses to continue
if a revision, branch or artifact hash does not match.

## Required revisions

The entry gate verifies, before any install or process start:

- canonical frontend on `feat/production-parity-migration`, HEAD containing the
  developer-committed IMG1-C1 revision `189ae2e`;
- accepted artifact hashes: `next.config.js`, the image-policy suite,
  `src/lib/config.ts`, the API-origin suite, both dependency manifests, the
  approved LUM-I92 student TRF corrective `src/app/(withDashboard)/dashboard/trf/page.tsx`
  and its focused regression suite `tests/phase03a-pdf-stack.test.mjs` (8 pinned
  artifacts);
- 48 `page.tsx` files, 17 permanent suites, 3 support modules;
- no tracked-file modification outside the integration directories
  (`tests/integration/p1-admin-browser/` and `tests/integration/p2-h/`) except
  the exact approved LUM-I92 corrective application/test paths above;
- backend HEAD `5f5bfbb` (P3-FAST-01 CORS preflight caching corrective,
  parent `d86f5b9`; only `app.js` and `tests/hotfix/fix-cors-patch.test.js`
  changed; dependency manifests unchanged), clean, with matching manifests;
- frozen reference HEAD `cfae255`, clean;
- the preserved harness hash.

Run it from the canonical repository:

```bash
# one-time / per-shell: explicit absolute MongoDB server executable
# PowerShell: $env:MONGOD_BIN = "C:\path\to\mongod.exe"
# bash:       export MONGOD_BIN=/path/to/mongod

node tests/integration/p1-admin-browser/run.cjs
```

Options:

```bash
node tests/integration/p1-admin-browser/run.cjs --mode preflight      # entry gate only
node tests/integration/p1-admin-browser/run.cjs --mode gate-self-test # focused identity/Mongo tests
node tests/integration/p1-admin-browser/run.cjs --run A               # one execution
node tests/integration/p1-admin-browser/run.cjs --keep                # keep the evidence tree
```

Exit codes: `0` both runs passed; `10` entry gate failed; `11` setup failed
(copy, install, build, process start); `12` run A failed; `13` run B failed;
`20` finished but cleanup could not be confirmed.

## Fixture version and reference time

- Fixture version: `p1-admin-browser-v1`.
- Declared reference instant: `2026-12-01T00:00:00.000Z`.
- All deterministic values derive from `BASE_SECONDS = 1673740800`
  (`2023-01-15T00:00:00Z`).

The base timestamp is not cosmetic. The harness has two implicit ordering
requirements that were recovered from its own source:

1. its first pagination mutation deletes the **nine highest** ObjectIds, so the
   five named students must use low sequence numbers and survive it;
2. its repeated-shortfall scenario blocks a row that must still exist on page 3
   after its **own** extra rows (`6611...` = 2024-04-06) are deleted. If the
   fixture sorted above those extras, page 3 would show the deleted extras and
   the scenario could not run. Every fixture id therefore sorts below
   `0x66110000`, and `fixture.cjs` asserts that fact.

The 29 students are: `Ayesha Rahman`, `Ayesha Rahmann`, `Gulshan Kabir`,
`Chandni Akter`, `Bilal Hossain`, and 24 `Fixture Student NN` records. All are
`active`, unblocked, with `example.test` email addresses and deterministic mock
ledgers. Admin and BDM identities are synthetic staff records.

## Database safety

The generator delegates every check to the backend's own
`tests/support/hotfixTestDb.js`:

- bare `mongodb://127.0.0.1:<port>` only, never 27017;
- `mongodb+srv://`, credentials, multiple hosts and options are refused;
- the server's view of the socket must be a loopback address;
- the target must be a writable primary;
- the database name must start with `lumi_hotfix_test_` and must be empty.

Each run gets a new database name and a new `--dbpath`; the database is dropped
and the directory removed afterwards. The runner strips inherited
`MONGODB_URI`, `SMTP_*`, `EMAIL`, `APP_PASS`, `JWT_*`, `CORS_ORIGINS`,
`VERCEL`, `NETLIFY` and `BOOKING_FROZEN` from every child environment. It
never silently connects to an existing database: the selected port is free,
the executable is the explicitly supplied `MONGOD_BIN`, and the runner records
the reported MongoDB server version (`report.mongod.version`).

Focused `--mode gate-self-test` validates the accepted backend identity,
rejects the previous/unknown/dirty revisions and dependency drift, tests
missing/relative/directory/invalid `MONGOD_BIN` paths, and checks loopback,
non-27017 port, task-root dbpath and replica-set argument safeguards.

## Network isolation boundaries

`outbound-guard.cjs` is preloaded through `NODE_OPTIONS=--require` into the
fixture, backend, frontend server and harness processes. It intercepts
`dns.*`, `net.Socket.prototype.connect`, `tls.connect` and global `fetch`, and
allows only loopback destinations. Every decision is logged as JSON lines.

Honest limits:

- it is **process-level JavaScript interception**, not operating-system
  isolation;
- the browser is a separate process and is outside the guard. It is only ever
  driven to the loopback frontend, and the Admin routes render no remote
  images (verified in source: the only `http://` literals on those routes are
  SVG namespace identifiers);
- the build and `npm ci` steps run unguarded because they need the package
  registry. No application network request occurs during a Next.js build;
- an outbound attempt by a process that bypasses the Node networking stack
  would not be stopped.

Before trusting the absence of blocks, the runner executes a positive control
that must produce `EP2HGUARD` for both a DNS lookup and a `fetch` to a
non-loopback test host.

## Image handling

The accepted image policy allows nine exact remote URLs. The Admin browser
scenarios do not render those images, so the fixture never requests imgbb or
getpublii. Server-side optimisation by the running frontend would be stopped by
the guard; no approved remote URL is fetched and no claim of remote image
rendering is made here. Controlled course-image rendering remains a P2-H
requirement with its own harness.

## Browser ownership

The preserved harness starts its own headless Edge with a fresh
`mkdtemp` profile and a task-owned debugging port, closes the browser and
attempts to remove the profile. That removal is best-effort (Edge can briefly
hold a lock), so the runner also sweeps every `%TEMP%\p1g-edge-*` directory that
did not exist before the run, with retries, and repeats the sweep for the whole
invocation at the end (a profile can outlive its run while Edge is closing). It
records how many were removed and whether any remain, and reports a cleanup
problem if one does. Pre-existing profiles from earlier sessions are not
touched. No existing browser profile, cookie jar or logged-in session is read,
and the runner never terminates unrelated browser processes.

## Scenario inventory

36 `check(...)` scenarios in 12 checkpoints (the BDM authorization check is the
same slot as the conditional skip; the runner supplies a BDM token, so it runs):

| Checkpoint | Scenarios |
|---|---|
| 1 table baseline | 3 |
| 2 student details | 5 |
| 3 block/unblock | 4 |
| 4 status change | 2 |
| 5 mock packages | 3 |
| 6 partial success | 1 |
| 7 duplicate submission | 2 |
| 8 read retry | 1 |
| 9 search attribution | 3 |
| 10 pagination | 4 |
| 12 modal identity (P1-H-C1) | 5 |
| 13 modal absence (P1-H-C1) | 2 |
| 14 authorization | 1 |

The runner extracts the names from the harness source and fails if the executed
inventory differs from the declared one.

## Failure interpretation

- A failure reported under **fixture preconditions** (database or HTTP) means
  the run never reached the browser; the fixture contract is wrong.
- A failure inside a **scenario** keeps the harness assertion intact. Classify
  it as fixture, portability, browser/environment, infrastructure, real
  application regression, or unknown - never weaken the assertion to pass.
- Run A and Run B must both be 36/36. Two green runs of the same matrix prove
  reproducibility; they are not 72 scenarios.

## Cleanup behaviour

Only processes started by this runner are stopped (recorded PIDs). Only the
task-owned temporary directory is removed, and only when it sits under
`%TEMP%\opencode` and carries the `p2h-fixture-owned` marker written at start.
Temporary credentials, JWTs, database contents and browser profiles are never
retained in the repository.

## Evidence retention

The runner prints a JSON summary containing the fixture fingerprint, per-run
stage timings, the 36 per-scenario outcomes, guard counters and the two
compared fingerprints. The durable evidence for the slice lives in the project
context pack (`context/testing.md`, `context/session-log.md`); this directory
contains only reusable code and this documentation.

## Known limitations

- The original fixture bytes were never retained; this is a deterministic
  **equivalent**, not a historical copy (`LUM-I83`).
- The browser process is outside the Node outbound guard.
- The runner is Windows-oriented (Edge path is fixed; MongoDB executable is
  the explicit `MONGOD_BIN` contract, not a hardcoded path).
- Nothing here verifies a deployed environment, the Netlify image CDN, or real
  email delivery. `LUM-I29`, `LUM-I39`, `LUM-I49`, `LUM-I74`, `LUM-I82` and
  `Q-B` remain open.
