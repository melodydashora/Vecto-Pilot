# Driver session rules

Melody confirmed these rules on December 25, 2026. They apply to the signed-in driver app. See the [lexicon](../../LEXICON.md) for product terms.

## Which location changes?

| Driver action | Location used | Effect on Briefing and Strategy |
|---|---|---|
| Start a new signed-in session | Check saved setup first. If there is no saved or pending capture, request one fresh device position. | Save one source snapshot and prepare Briefing. |
| Return to the same session, switch tabs, or regain focus | Read the observation for this account and session. | Follow existing work and restore results. Movement alone never starts another run. |
| Choose Refresh beside the location in the header | Request a new position with a new capture ID. | Prepare a new Briefing and keep prior advice dated while it finishes. |
| Choose Continue, Retry or Refresh in Strategy | Use the prepared source. | Request Strategy with the current saved preferences. No new GPS or Briefing request. |
| Open Coach or refresh its location | Read Coach’s saved observation and attempt a separate fresh capture. | Only Coach changes. Leave the main snapshot, Briefing, Strategy and ranking alone. |
| Retry the map | Keep the current coordinates. | Retry map display only. |
| Sign out, replace the session, or switch accounts | Stop work for the previous identity. | Reject late results. Never present another session’s observation as current. |

**Saved location** means the verified GPS observation for this signed-in session, initially taken at its start. An explicit location refresh can replace it. Never substitute a profile address, a previous session, an IP estimate or a guessed city. The only location that follows the driver independently in this flow is Coach’s.

**A live reading** must come from a fresh browser geolocation request with `maximumAge: 0`. A stored session observation records where the driver was at its original timestamp. Never use it to satisfy a new capture. If a refresh fails, explain whether the device supplied a usable position or the app failed to confirm it. Mention an earlier Coach observation only if this session has one.

**Coordinate precision** and **accuracy** are separate. Keep all measured digits in numeric requests and storage. Use at least six decimal places for coordinate text in navigation links, location requests and Coach prompts. The six-decimal lookup key can group nearby points. Never reconstruct a device reading from the key or interpret extra digits as better accuracy.

## When Strategy can start

1. [LocationProvider](../../client/src/contexts/location-context-clean.tsx) saves precise coordinates, accuracy and observation time together. A temporary GPS watch may refine a coarse reading within one bounded attempt. Stop it on success, denial, timeout or cancellation. Never keep a background location watch.
2. [Briefing](../../server/lib/briefing/briefing-readiness.js) must finish all seven sections for the same source and generation. They are weather, traffic, events, news, school closures, airport conditions and holiday. Drivers may read completed sections while waiting.
3. After completion, read `GET /api/main-runs/setup` and verify the current account, session, snapshot, source, freshness, permission and complete Briefing. An event, timer or progress bar alone cannot release Strategy. A matching completion can recover a lost preparation response through bounded reads.
4. Automatically request Strategy **once per newly usable source** when the saved setup is ready. A pending save, open review, unsaved edit, unconfirmed read, missing required field or failed section holds the start. Use the ordinary review or retry action when needed.
5. Both automatic and manual starts use [the admission route](../../server/api/strategy/main-runs.js). Pin the settings revision, rule identity, expected run and prepared snapshot. The automatic request uses the source ID for idempotency. Replay the exact request after an ambiguous response. A new explicit request after success has its own identity.
6. Use the admitted snapshot and run for generation. Preserve original source timestamps and generation identity. A restored run may resume a verified missing dispatch. Polling, navigation, Coach updates and opening a details panel must never regenerate a completed run.

## What drivers see

- Keep the compact header. Follow the [blue, violet, gold and white palette](../../UI_SCHEMA_COLOR_PALETTE-DONE.md). Give light cards dark text even in dark mode and verify labels, placeholders, links and controls in both themes.

- Show a small location status and recovery action in the header. A grant permits measurement. Background movement never starts a second capture. Require reported accuracy of 100 m or better and a reading at most 30 seconds old. If the device stays coarse, show its reported accuracy and Retry. Distinguish missing accuracy, denied permission and an embedded page that blocks access. Keep the center of Strategy available for advice.
- Put advice first. Show a short progress or failure message when necessary. Keep previous guidance visibly dated. If only venue generation failed, show saved advice only when the server verifies its source and the completed Briefing. Never label it current or allow feedback on it.
- Keep the Coach transcript, composer and controls visible. Put source history behind **Details** and notes behind **Notes**. Start the microphone only on a driver action. A location refresh never changes the conversation’s identity.
- Admit one send per gesture. Ignore held Enter and unfinished input composition. Show a final answer only after the stream confirms completion. On failure keep an editable question, exclude the failed exchange from later model history and never replay an unconfirmed write automatically. Never display provider credentials, internal errors or account billing details.

## Checks for changes

Use [the browser flow](../../tests/e2e/driver-flow.spec.ts) against a built client with synthetic data. Verify one location capture, one Briefing, no early Strategy start and one admission when ready. Then move the device, restore the page, refresh Coach, retry a failed chat and check that the main request counts stay unchanged.

The [readiness tests](../../tests/client/strategy-briefing-readiness.test.tsx), [Coach stream tests](../../tests/client/coach-stream-fence.test.tsx) and [saved advice tests](../../tests/strategy/content-blocks-feedback.test.js) cover delayed and conflicting results. See [location](LOCATION.md), [the pipeline](ai-pipeline.md) and [Coach](RIDESHARE_COACH.md) for implementation details.
