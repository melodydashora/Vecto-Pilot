# Browser checks

## Built client with synthetic driver data

From a clean checkout with development dependencies, run `npm run verify` to
produce `client/dist`. Use the configured Chromium executable if available.
Otherwise install the browser for the locked Playwright version with
`npx playwright install chromium`. Then run from the repository root.

```sh
npx playwright test tests/e2e/driver-flow.spec.ts --workers=1 --retries=0 --reporter=line
```

[Driver flow](driver-flow.spec.ts) serves the bundle through Playwright and
intercepts requests. No gateway, database seed, microphone, secret or real GPS
is needed. It checks one Strategy start after complete Briefing, session reuse,
Coach recovery and Directions, coarse GPS recovery, page loading, saved advice,
theme changes and responsive layout. Count requests as well as rendered results.

This fixture supplies empty venue blocks and disables event streaming. Add
populated, no-qualifier, failed and dismissed venue cases. Real authentication,
stream reconnect, provider results and physical devices have separate
[acceptance criteria](../../docs/MASTER_ROADMAP.md).

## Gateway-dependent checks

[Playwright configuration](../../playwright.config.ts) uses Chromium and a
localhost base URL on port 5000. It does not start the gateway.
[`npm run test:e2e`](../../package.json) selects [the older CoPilot spec](copilot.spec.ts).
That spec assumes seeded data and historical selectors. The
[coverage and event spec](f1-f2-verification.spec.ts) observes browser requests
and console events against a running server. Reconcile their prerequisites with
current routes and an explicitly prepared disposable database before running.
Gateway startup runs migrations. Avoid seeding a shared environment.

## Debugging and coverage

The [Verify workflow](../../.github/workflows/verify.yml) runs `npm run verify`,
which builds the client. Run the browser command above separately.
Use `--headed` or `--debug` with one spec to reproduce a failure. Prefer
observable UI assertions and stable selectors to fixed delays. Chromium
screenshots on failure and traces on first retry can contain confidential data.
Keep them outside Git. The command above disables retries.

For historical fixture intent, see the [January test guide](https://github.com/melodydashora/Vecto-Pilot/blob/109c1ffafde80e408dbd3a21b70603cd7e9e2aba/tests/e2e/README.md).
Its old coverage counts and proposed workflow describe a different test setup.
