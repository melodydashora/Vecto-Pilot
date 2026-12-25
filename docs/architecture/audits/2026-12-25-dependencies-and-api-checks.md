# Publish and service checks, December 25, 2026

Codex checked the workspace based on `main` at `c1d5a0a8`, including local edits. This records workspace tests and a limited public read. No publish, production migration or production data edit was performed.

## Publish evidence

The supplied November 29 build history predates the December 2 failure. The December log shows npm receiving HTTP 403 from the package firewall for a `cross-spawn` tarball. A separate workspace log shows a successful Vite build and gateway startup, followed by an OpenAI quota failure during Coach. Those are different events. The current Replit build history was unavailable in this session.

The [publish configuration](../../../.replit) uses `npm ci --omit=dev && npm run build:client`, then `node gateway-server.js` on Cloud Run. The clean production install resolved the current tarball through the configured registry, installed 574 packages and reported zero vulnerabilities. Vite 7.3.8 built the client. Rollup's warnings about comments in Zod did not stop compilation. Loading secondary pages on demand brought the main JavaScript file from about 1,636 kB to 705 kB before compression.

An automated GET of the root returned 403 on both existing servers. This is a potential promotion issue, separate from the package failure. In an isolated Express check with production dependencies, the revised [bot blocker](../../../server/middleware/bot-blocker.js) and [health handler](../../../server/bootstrap/health.js) returned a non-cacheable 200 for a ready client. The [route test](../../../tests/bot-blocker.test.js) covers missing output, browser traffic, HEAD and protected paths. The check did not start a second gateway or run database migrations.

## Dependency coverage

A filesystem walk pruned dependency, VCS and output directories before descent. It included hidden and untracked paths. The second pass parsed 56 JavaScript manifests and locks in 43 directories, with no unreadable or unparsed entries. The reported findings reduce to 12 advisories, 15 advisory and version combinations and nine distinct package versions. None of those versions remain pinned in the walked manifests or locks.

| Package | Reported versions | App resolution | GitHub advisories |
|---|---|---|---|
| http-proxy-middleware | 3.0.7 | Absent at root. Three nested app locks use 3.0.11. | [GHSA-hvp5-3mrg-q5hg](https://github.com/advisories/GHSA-hvp5-3mrg-q5hg), [GHSA-vp89-2qrg-8fwc](https://github.com/advisories/GHSA-vp89-2qrg-8fwc) |
| cross-spawn | 6.0.6, 7.0.6 | 6.0.10 and 7.1.2 | [GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) |
| minimatch | 7.4.9, 9.0.8, 10.2.6 | 11.0.23 for modern callers. The older callable API for depcheck uses 6.2.3, outside the affected range. | [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4) |
| ws | 8.21.3 | 8.23.4 | [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) |
| react-router | 7.18.2 | 7.18.8 through react-router-dom | [GHSA-qhgm-jj2j-75wj](https://github.com/advisories/GHSA-qhgm-jj2j-75wj), [GHSA-8wpx-2pj4-ggvx](https://github.com/advisories/GHSA-8wpx-2pj4-ggvx), [GHSA-mjj8-rxh9-q8f5](https://github.com/advisories/GHSA-mjj8-rxh9-q8f5), [GHSA-x8j4-g9rr-8j87](https://github.com/advisories/GHSA-x8j4-g9rr-8j87), [GHSA-2rq8-3rm6-2w8f](https://github.com/advisories/GHSA-2rq8-3rm6-2w8f), [GHSA-7m2v-44vx-v55w](https://github.com/advisories/GHSA-7m2v-44vx-v55w) |
| glob | 13.0.6 | 14.0.9 | [GHSA-qxr8-q827-836c](https://github.com/advisories/GHSA-qxr8-q827-836c) |

- Ran npm's lockfile-only audit fix separately in the root, `.worktrees/logger-tier3` and both extracted copies under `astra/recovery/source-evidence-20261005`. Updated the remaining direct and transitive pins, regenerated locks and checked npm's dependency tree and clean-install resolution in each directory. All four npm audits reported zero. The saved logger copy's development Electron requires Node 22.12 or newer. The original recovery ZIP was preserved and the extracted copies carry a refresh note.
- Checked the root Python environment using `uv lock --check` and `uv audit`. Installed UV source checkouts and test fixtures were inventoried separately from the app.
- Four installed Bun templates received lockfile repairs and passed frozen resolution. The paired Vinext npm and pnpm template locks were refreshed together, with 843 common registry integrity values agreeing. Cached templates can be replaced by tool updates.
- Thirty unpaired JavaScript manifests are installed resources or examples without npm locks. npm cannot auto-fix them without creating locks. Unrelated tool resources received dry runs or isolated checks, including the inactive pnpm package in plugin trash. Some third-party templates retain other advisories. A cached UV dependency's upstream VuePress documentation lock contains `http-proxy-middleware` 1.3.1, in the broader range of [GHSA-hvp5-3mrg-q5hg](https://github.com/advisories/GHSA-hvp5-3mrg-q5hg). Its npm dry run returned `ERESOLVE`. That upstream checkout is outside the app build and was left intact.

## Service checks

The curl checks used synthetic questions and public places. HTTP status alone was insufficient for streaming services. These checks used workspace credentials. Production credentials, personal device GPS and authenticated production transactions remain unverified.

| Surface | Observed result |
|---|---|
| OpenAI | Model list and speech model lookup succeeded. Coach Responses returned HTTP 200 followed by a failed stream with `insufficient_quota`. The venue scorer returned HTTP 429 with the same reason. Check [API billing](https://platform.openai.com/settings/organization/billing/overview) and [OpenAI error guidance](https://developers.openai.com/api/docs/guides/error-codes). Retest actual generation after restoring quota. |
| Other AI providers | Small Gemini, Anthropic, Perplexity and Concierge requests succeeded. The Gemini search check returned text without grounding chunks, so source attribution was unverified. |
| Location and vehicles | All 18 initial provider checks succeeded across geocoding, timezone, address validation, Street View metadata, weather, air, pollen, Places, Routes, TomTom, FAA and NHTSA. Additional checks covered Places details and field selection, the Maps JavaScript loader, Street View image response type, NHTSA makes and SerpApi web and news. |
| Account services | Google and Apple discovery endpoints responded. Apple sign-in remains disabled. Workspace SendGrid and Twilio reset credentials and Stripe test settings were missing. Resend rejected a domain listing as restricted, which is compatible with [sending-only permissions](https://resend.com/docs/dashboard/api-keys/permissions). No email, SMS or payment was sent. |
| Gateway | The running workspace answered all four health paths. Public `/health`, `/ready` and `/api/health` returned 200 and `/healthz` returned 404. The automated client received 403 on the public route sample of 34 reads and on sign-in and session checks. These responses provide no evidence of authenticated handler success or failure. |

### OpenAI retest after the workspace secret changed

The initial results above used the credential inherited by the shell. A separate
curl check using the value retrieved directly from Replit Secrets initially
returned HTTP 401. The latest direct check succeeded on all five requests.
The model list included all four configured chat and voice models. The
`gpt-6-astra` Coach Responses stream completed with the expected text and
`gpt-5.5-2026-04-23` returned the expected scoring test reply. Both speech
model lookups succeeded. No audio session, real venue ranking or production
credential was tested. The driver also reported a successful Coach answer.

### Model assignments during the retest

The [strict provider check](../../../scripts/check-model-pins.mjs) matched all 27
role assignments in the [registry](../../../server/lib/ai/model-registry.js)
to the live OpenAI, Google and Anthropic model lists. Several roles share a
model. A listing confirms availability to the account. Only the generation
checks above tested actual answers.

| App function | Configured model |
|---|---|
| Coach answers, attachments and questions from voice | `gpt-6-astra` |
| [Default live voice](../../../client/src/hooks/coach/useVoiceSession.ts) | `gpt-live-1` |
| Immediate Strategy, venue scoring and market parsing | `gpt-5.5-2026-04-23` |
| AI Briefing sections, venue traffic and verification, Offer Analyzer, research and translation | `gemini-3.8-flash` |
| Concierge search and chat | `gemini-3.1-pro-preview` |
| Venue filtering | `claude-haiku-4-5-20251001` |
| [Welcome](../../../server/api/welcome-ai/welcome-ai.js) and eligible fallback calls | `gemini-3.5-flash` |
| Alternate voice routes | `gpt-realtime-2.1`, `gemini-3.1-flash-live-preview` |
| [Speech synthesis](../../../server/lib/external/tts-handler.js) and [alternate transcription](../../../server/api/chat/realtime.js) | `tts-1-hd`, `whisper-1` |
| Internal tasks and the separate registered Strategy Core role | `claude-opus-4-8` |

### Location and readability follow-up

Synthetic sign-in and Coach requests preserved nine decimal places in Chromium.
The workspace snapshot latitude and longitude columns are double precision.
A read-only query returned both nine-decimal test values unchanged. No driver
rows were needed. See [location](../LOCATION.md) for the separate device
accuracy, freshness and formatting rules.

On a 390-pixel viewport the contrast sweep measured visible text and placeholders
across 16 routes in both themes. The measured pairs reached at least 4.5 to 1.
This sweep excluded gradients, disabled controls and hidden text. It used synthetic
states and cannot establish contrast for every possible response or interaction.

## Regression checks

The final isolated `npm run verify` passed JSON validation, lint, TypeScript, all
test phases and the client build. Its test phases reported 3,968 passes,
including 664 client checks and 19 startup checks. Thirteen additional Offer
Analyzer tests passed. Nine Chromium scenarios passed against the output of a
clean `npm ci --omit=dev && npm run build:client`, including a Coach reply with
a working Directions link and a deliberately coarse 1,400-meter reading. The
failed refresh did not create a new location, Briefing or Strategy run.

The running workspace returned HTTP 200 for the root readiness probe, `/health`,
`/ready`, `/healthz` and `/api/health`. Its bot filter returned 403 for automated
asset requests. A regular Chromium window at `http://localhost:5000` loaded the
rebuilt app, all four entry assets and the sign-in page with no page errors.
Codex did not restart the gateway or publish. New server behavior was tested
in isolation.

See [driver session rules](../DRIVER_SESSION_RULES.md) and the [browser checks](../../../tests/e2e/driver-flow.spec.ts) for the synthetic driver flows and their limits.
