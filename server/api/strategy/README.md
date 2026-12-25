# Strategy API

The [gateway route list](../../bootstrap/routes.js) mounts these authenticated
handlers. Start with the [driver session rules](../../../docs/architecture/DRIVER_SESSION_RULES.md)
and [pipeline trace](../../../docs/architecture/ai-pipeline.md) for product behavior.

## Start and restore a run

1. [Read setup](main-runs.js) with `GET /api/main-runs/setup`. The
   [location provider](../../../client/src/contexts/location-context-clean.tsx)
   prepares a session observation and the seven Briefing sections for that source.
2. The [setup provider](../../../client/src/contexts/run-setup-context.tsx) checks
   the saved result. It calls `POST /api/main-runs/continue` once when a new
   source becomes eligible. A review or failed prerequisite holds that start.
   An explicit Continue uses the same [admission checks](../../lib/main-run-admission.js).
   The server returns 201 for a new admission and 200 for a replay. Reuse the
   same request identity if the response was lost.
3. [Dispatch](../../../client/src/contexts/co-pilot-context.tsx) the admitted
   `snapshotId` and `runId` to [POST /api/blocks-fast](blocks-fast.js).
   The handler checks ownership and current admission. It reuses the completed
   [Briefing](../../lib/ai/providers/briefing.js), generates
   [immediate advice](../../lib/ai/providers/consolidator.js) and prepares
   [ranked venues](../../lib/venue/enhanced-smart-blocks.js).
4. Poll [GET /api/blocks/strategy/:snapshotId](content-blocks.js) for saved
   results. It can repair phase metadata without generating advice or venues.
   A reload, Coach location update or progress notification should resume reads.
   Keep the source observation and the admitted run snapshot distinct.

## Choose the right read

| Request | Effect |
|---|---|
| `GET /api/blocks/strategy/:snapshotId` | Poll for `missing`, `pending`, `pending_blocks`, `ok` or `error`. Check the body even on HTTP 200. |
| `GET /api/blocks-fast/saved` with `snapshotId` and `rankingId` | Reload [persisted feedback and recommendations](../../lib/venue/venue-feedback.js) without generation or external lookups. |
| `GET /api/blocks-fast` with snapshot and run identity | Can generate missing venues once Strategy is ready. Avoid this path for passive polling. |
| [GET /api/strategy/history](strategy.js) | Read up to 50 records for the authenticated driver. |
| `GET /api/strategy/:snapshotId` and `GET /api/strategy/briefing/:snapshotId` | Legacy Strategy status and saved Briefing reads. Their shapes differ from the polling response. |

A completed run can include `strategy.strategyForNow`, `rankingId` and `blocks`.
HTTP 202 means work remains. If only venue generation failed, the polling
handler can supply `savedStrategyForNow` with `failedStep: venues` and
`strategyFresh: false`. Show it dated and read-only. Use
[`toApiBlock`](../../validation/transformers.js) for field casing. Preserve
`false` and unknown opening status separately. The saved `features.isOpen`
observation and the business hours string answer different questions.

## Recovery and compatibility

- If an in-progress or pending-blocks run has stalled for over 30 minutes,
  dispatch returns 409 `main_run_restart_required`. Review setup and Continue.
  Preserve the original strategy, job and Briefing evidence.
- The [gateway](../../../gateway-server.js) skips [event streams](strategy-events.js)
  in autoscale mode. When mounted, `/events/strategy`, `/events/briefing`,
  `/events/blocks` and `/events/phase` require an owned `snapshot_id`.
  `/events/offers` follows the authenticated driver. Re-read persisted state
  after an event or reconnect. Polling must work independently.
- Under [`/api/strategy`](strategy.js), POST `/seed` and deprecated POST
  `/run/:snapshotId` ensure a row. POST `/:snapshotId/retry` returns 409.
  Use current admission for a new Strategy request. The [daily field](../../../migrations/20260501_drop_consolidated_strategy.sql)
  was removed. [POST /api/strategy/tactical-plan](tactical-plan.js) returns
  410 `tactical_plan_retired` after authentication.
- In [structured logging](../../logger/matrix.js), `STRATEGY` / `VERIFY` marks
  a prerequisite check. Keep coordinates, locality, full snapshot IDs and
  driver context out of message text. Follow the logger's redaction policy.

## Regression checks

Run `npm run verify`. The focused tests cover [admission](../../../tests/strategy/main-run-admission.test.js),
[upstream reuse](../../../tests/strategy/upstream-strategy-refresh.test.js),
[saved advice and feedback](../../../tests/strategy/content-blocks-feedback.test.js),
[event lifecycles](../../../tests/strategy/sse-lifecycle.test.js) and
[retirement](../../../tests/strategy/retired-tactical-plan.test.js).
The [January guide at the review baseline](https://github.com/melodydashora/Vecto-Pilot/blob/109c1ffafde80e408dbd3a21b70603cd7e9e2aba/server/api/strategy/README.md)
preserves the old response examples, logging notes and S-001 through S-003 for historical investigation.
