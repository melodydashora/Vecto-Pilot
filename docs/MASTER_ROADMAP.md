# Vecto Pilot release plan

**December 25, 2026 · Production acceptance is open.** The merged build passes
the main test suite. We still need evidence from the published revision, a signed-in
driver and the supported phones. The most useful next result is **one complete
drive-planning session** with a usable destination, a Coach reply and no extra
Strategy run when the phone moves.

[Release checks](#release-checks) · [Definition of ready](#definition-of-ready) ·
[Document review](#document-review) · [Remaining work](#remaining-work)

## What we know

| Evidence | Boundary |
|---|---|
| Merged application [109c1ffa](https://github.com/melodydashora/Vecto-Pilot/commit/109c1ffafde80e408dbd3a21b70603cd7e9e2aba) | A clean install and `npm run verify` passed 3,982 tests and built the client. Two further Node files passed 13 tests. Nine [Chromium scenarios](../tests/e2e/README.md) passed with intercepted requests. |
| [Startup recovery](architecture/DATABASE_BOOTSTRAP.md) | The existing follow-up table, rollback, concurrent starts and restart were tested with disposable databases. Check the production migration receipt and restart separately. Never drop the queue to make startup pass. |
| [Service and dependency review](architecture/audits/2026-12-25-dependencies-and-api-checks.md) | The reported package versions were cleared in the workspace scan. OpenAI text and scoring succeeded on retest with the updated workspace key. Production configuration, voice and a full ranking need their own evidence. |
| Public reads at 09:48 UTC, before Git synchronization | The root and `/ready` returned 200 READY, `/health` returned 200 OK, `/healthz` returned 404 and automated sign-in returned 403. A readiness response identifies neither the revision nor the browser experience. |
| Separate [standards checker](../scripts/check-standards.js) | Exit 1 with 15 errors and 26 warnings. All 15 flagged lines existed at `ec98b15a`. Twelve concern provider URLs and three concern rounding in a timezone lookup key, a traffic incident identifier and venue debug output. These are separate from dependency advisories. |

## Release checks

Work in order. Engineering owns reproduction, fixes, tests, documentation and
evidence. Melody owns product choices and release scope. Melody and Claude retain
phone shortcut ownership. Engineering can run the next isolated checks while
device access or a production receipt is pending.

| Order | Next work | Passing evidence |
|---|---|---|
| 1. Identify the build and protect data | Match the published build and browser bundle to the candidate. Check required service configuration by name, migration receipts, reference rules and airports, startup logs and the unexpected health route result. Rehearse restart and rollback on a disposable copy first. | The intended revision serves sign-in and its assets, the readiness probe stays healthy, repeat boot leaves queued work intact and no crash loop returns. Record the previous working version and schema compatibility before any publish. |
| 2. Prove identity | Use two authorized test identities. Sign in, save preferences, reload, sign out and switch accounts during pending requests. Exercise each offered sign-in and reset method through actual delivery and one-use expiry. | A returning driver retains settings. A different driver cannot see or change prior GPS, advice, chat, offers or history. Stale requests and revoked sessions cannot write. Hide or fix unavailable methods. |
| 3. Complete MAIN | On a parked phone, follow the [session rules](architecture/DRIVER_SESSION_RULES.md) and [Strategy API](../server/api/strategy/README.md). Test success, coarse GPS, denied GPS, an incomplete section, a lost response and an unsaved edit. | One fresh session capture, seven confirmed sections from the same generation, then one automatic admission and one dispatch for eligible setup. Zero premature starts. Same-session reload, focus, movement and Coach refresh cause zero extra starts. Replayed requests create no duplicate work. |
| 4. Make the destination usable | Add a populated venue fixture to [driver flow](../tests/e2e/driver-flow.spec.ts). Exercise an A/B result, no qualifying results, a provider failure and all recommendations dismissed. Then run a real authorized ranking. | Verify place identity, route, hours, readable Directions, dismissal, replacement, undo and reload against the saved ranking. Each empty or failed state explains the next action. Prior advice stays dated and read-only. A planning estimate never appears as guaranteed earnings. |
| 5. Prove Coach on device | Ask for a destination, open Directions, refresh location, interrupt voice, retry an incomplete stream and switch accounts. Check the compact header and [palette](../UI_SCHEMA_COLOR_PALETTE-DONE.md) on a small phone in both themes. | Voice starts only on request. One send produces one confirmed response, no broken markup, duplicate writes or hidden controls. Coarse GPS exposes accuracy and retry. No IP estimate or old fix substitutes for a new measurement. MAIN stays unchanged. |
| 6. Prove Offer Analyzer | Follow the [existing acceptance gates](architecture/OFFER_ANALYZER_ROADMAP.md) for each supported capture path. Trace a real capture through the spoken verdict, enrichment, history and separately recorded driver outcome. Interrupt the process after the reply and retry. | The saved rules match the verdict. Time to speech is recorded. A retry cannot duplicate history. Demonstrate recovery of accepted work across a restart or fix the durability gap before claiming reliable history. Verify personal shortcut credentials privately before distribution. |
| 7. Rehearse release | Test realistic concurrent sessions, provider timeout and recovery, worker interruption and reconnect. Verify polling with event streams disabled in autoscale mode. Check reconnect where streams are enabled. Re-run security, standards, CI and the actual publish build. | No cross-account results, lost accepted writes, duplicate paid calls on replay or silent stuck jobs. Record latency and error rates against agreed limits, verify alerts and rehearse a compatible rollback. Repeat steps 1–6 on the release candidate for affected paths. |

**First engineering session.** Reconcile the build and probe evidence in step 1.
In parallel, reproduce the initial all-C case in [StrategyPage](../client/src/pages/co-pilot/StrategyPage.tsx).
It currently hides the shortlist when the initial filter returns nothing.
Compare with failed ranking and the existing post-dismissal message. Add the
missing cases before changing the UI. Run the [built-client check](../tests/e2e/README.md)
in CI after the build and keep live gateway checks separate.

## Definition of ready

**Ready to start a task** means one owner, a reproducible driver scenario or
document conflict, an identified source, an expected result, the smallest safe
test environment and a recovery path. Record any missing product decision.

**Done for a change** means the original failure is reproduced, the fix and
negative case pass, the affected guide agrees with code and independent review
can repeat the checks. Record the commit, environment, time, expected versus
observed result and remaining limits in the existing work record. Keep private
evidence and identifiers out of Git.

**Ready for real drivers** means every enabled path above has passed on the
candidate in its intended environment. Any startup loop, account leak, stale
advice presented as current, missing accepted data, unresolved high-impact
security issue or unusable core flow holds release. A disabled optional feature
needs an explicit scope decision and a check that drivers cannot enter it.
An unknown result stays open. Confirm production after publication before
closing the release. Documentation progress is measured independently.

### Repeatable engineering checks

Use npm 11.12.1 in a clean checkout without application secrets. The same lock
failed validation with npm 10.9.9 on Node 22.24.0. Follow the [test guide](../tests/README.md)
for prerequisites and the [browser guide](../tests/e2e/README.md) for Chromium.

```sh
npm ci --include=dev
npm run verify
node --experimental-vm-modules --test tests/offer-capture-kind.test.mjs tests/offer-wait-service.test.mjs
npx playwright test tests/e2e/driver-flow.spec.ts --workers=1 --retries=0 --reporter=line
node scripts/check-standards.js
```

Separately reproduce [the publish build](../.replit) in a second clean checkout
with `npm ci --omit=dev && npm run build:client`. The gateway runs migrations.
Use a prepared disposable target for destructive and interruption tests.
Follow [database environment boundaries](architecture/DATABASE_ENVIRONMENTS.md).

## Document review

The [review ledger](plans/document-review.csv) freezes the Git tree at
`109c1ffa`. It contains **501 Markdown files** and **24 other paths**
with HTML, TXT, DOCX or PDF extensions. Some are runtime pages, data or personal
material. They stay outside the edit queue pending classification. All 501
Markdown blobs are distinct. Similar titles alone give no basis for deletion.

**Review 263 Markdown paths** out of 525 total paths.
The fixed set exceeds half under either count. Track verified, refactored,
consolidated and removed totals separately. A retained accurate document earns
review credit only. **Measure the 50% cleanup target separately.** Continue into
the remaining 238 Markdown paths where needed. Count only substantive rewrites,
consolidations and removals. Report any shortfall instead of editing good
material to meet a quota.

| Batch | Count | Review focus |
|---|---:|---|
| 1 | 12 | Release entry points, session rules, Strategy, schema, startup, API and browser evidence |
| 2 | 64 | Remaining root and docs indexes, preflight cards and plans |
| 3 | 75 | Remaining architecture guides outside the dated audits and removals |
| 4 | 57 | Server, migrations, shared contracts, config and schema |
| 5 | 38 | Client, public and test instructions |
| 6 | 17 | Research, AI tooling, security plans and data guides |

**Resume batch 1** with the [session rules](architecture/DRIVER_SESSION_RULES.md)
versus [older Strategy framework](architecture/strategy-framework.md) and
the [schema guide](architecture/DB_SCHEMA.md) versus [SQL migration ownership](../migrations/README.md).
Then trace the remaining [route registry](api-routes-registry.md) entries and
verify the [bootstrap guide](architecture/DATABASE_BOOTSTRAP.md). The September
handoff points to a missing readiness plan. Preserve that handoff and use the
current evidence above. The initial link scan found 16 possible misses in 15 files.

The first pass refactored seven guides, including this plan. Edits to the route
registry and test index are partial and remain open. No files were retired.

1. Work in groups of up to ten paths. Read each full document and the relevant
   implementation, tests and product decisions. Assign a reader and a purpose.
   Search code, tooling, configuration, prompts, indexes and links for consumers.
2. **Verify** accurate unique guidance. **Refactor** misleading guidance in place.
   **Consolidate** overlapping guidance into a named surviving file. **Remove**
   only when no unique requirement, evidence or live consumer remains.
   Record unresolved conflicts as **blocked** with the next check.
3. Protect owner-authored requirements, agreements, the lexicon, palette, phone
   assets and historical evidence. Check dynamic readers and external references.
   Update incoming links and mappings. For each retirement, record the previous
   revision, exact path, preserved content, rationale and recovery command using
   the [existing receipt pattern](architecture/removals/2026-09-29-documentation-cleanup.md).
4. Commit evidence with the batch. Each resolved row needs a source or test and
   observed result. Use repository-relative paths for receipts and successors.
   Confirm all active links and run affected tests. Never count a filename scan,
   a partial pass, a renamed file twice or a blocked row as completion.

```sh
python3 scripts/document-review.py --links
python3 scripts/document-review.py --complete
python3 scripts/document-review.py --changed-half
```

Run from a checkout containing the baseline commit. The [checker](../scripts/document-review.py)
validates membership, batch assignments and required evidence. Link output flags
candidate relative inline targets, excluding fenced examples, URLs and fragments.
Human review still checks content, anchors and external consumers. The second
command fails until all six batches are resolved. The third fails until 263
Markdown paths have a recorded substantive change. Inventory new files
separately at the next baseline so deleting files cannot shrink this target.

## Remaining work

The December 25 [continuity read](architecture/mcp-server.md) returned 59 open or
in-progress items. Reconcile each existing ID as reproduced, already addressed
with proof, duplicate with a surviving ID, decision needed or deferred with a
reason. The older count of 1,200 mentions mixed different kinds of evidence.

- **Reliability and security** — Triage the 15 standards errors by call site,
  resolve the warnings, verify legacy authentication retirement and account
  boundaries, inspect local tool file-sharing safeguards, and recheck development
  advisories. Preserve precise measured coordinates and keep sensitive location
  out of logs. Do not relax checks to obtain a passing result.
- **Data quality** — Test event discovery failure versus verified emptiness,
  distinct simultaneous venues, airport coverage, route freshness, saved
  feedback, rule provisioning and monitoring access. Compare schema and reference
  data separately in each authorized environment.
- **Other enabled surfaces** — Exercise Bars, Concierge, Welcome, Translation and
  feedback. Include request limits, image size, timeouts, duplicate requests,
  guest isolation, map controls and recovery. Validate any enabled billing
  flow in test mode. Hide unready entry points before release.
- **Later decisions** — Keep new models, broader platform and vehicle coverage,
  native background voice, additional scoring policies, translation automation,
  toll and market warnings, seasonality and new analytics behind core stability.
  Retain the platform-neutral product boundary. Treat provider fallback,
  conversation durability, queued generation and indexing as proposals requiring
  measured evidence.

The [previous roadmap](https://github.com/melodydashora/Vecto-Pilot/blob/109c1ffafde80e408dbd3a21b70603cd7e9e2aba/docs/MASTER_ROADMAP.md)
preserves earlier workstreams, IDs and decisions. [Discrepancies](DOC_DISCREPANCIES.md),
[Coach requests](coach-inbox.md) and [October acceptance evidence](architecture/audits/PIPELINE_READINESS_2026-10-04.md)
remain research inputs. Keep task status in the established continuity records.
