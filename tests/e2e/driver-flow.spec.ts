// Serve the built app and deterministic driver fixtures entirely in the browser.
// No gateway, real tokens, database, microphone, external maps or AI calls.
import { test, expect, type Page, type TestInfo } from '@playwright/test';
import path from 'node:path';
import { API_ROUTES as api } from '../../client/src/constants/apiRoutes';

test.use({
  serviceWorkers: 'block',
  viewport: { width: 390, height: 844 },
  permissions: ['geolocation'],
  geolocation: { latitude: 40.758123456, longitude: -73.985512345, accuracy: 7 },
});

const owner = '00000000-0000-4000-8000-000000000081';
const session = '00000000-0000-4000-8000-000000000082';
const admitted = '00000000-0000-4000-8000-000000000084';
const source = '00000000-0000-4000-8000-000000000083';
const profile = { id: 'driver-profile', userId: owner, firstName: 'Sam', lastName: 'Driver', termsAccepted: true, selectedServices: ['economy'] };
const user = { userId: owner, email: 'driver@example.test' };
const origin = 'http://localhost:5000';
const advice = 'Start near Grand Central. Stay on the east side until traffic clears.';
const unavailable = 'Coach is temporarily unavailable. Please try again later.';
const sections = ['weather', 'traffic', 'events', 'news', 'school_closures', 'airport_conditions', 'holiday'];
const settings = { sessionId: session, settingsRevision: 1, rulesVersion: 1, rulesHash: 'saved-rules', rulesSource: 'saved' };
const receipt = (id: string, coach = false) => ({
  snapshot_id: id, user_id: owner, sessionId: session, sourceSnapshotId: id, status: 'ok', ok: true, ready: true,
  context_kind: coach ? 'coach' : 'upstream', city: coach ? 'Brooklyn' : 'New York', state: 'NY', country: 'US',
  lat: coach ? 40.681234567 : 40.758123456, lng: coach ? -73.961234567 : -73.985512345, accuracy: coach ? 8 : 7, timeZone: 'America/New_York',
  formattedAddress: coach ? 'Brooklyn, NY' : 'Times Square, New York, NY', gps_timestamp: Date.now(),
  weather: { tempF: 68, conditions: 'Clear' }, air: { aqi: 82, category: 'Good' }, created_at: new Date().toISOString(),
});

async function driver(page: Page, start: 'new' | 'saved' | 'venue-failure' = 'new') {
  const dist = path.resolve(process.cwd(), 'client/dist');
  const requests: string[] = [];
  const chatRequests: Array<{ message: string; snapshotId?: string; coachSnapshotId?: string; threadHistory: unknown[] }> = [];
  const errors: string[] = [];
  const unknown = new Set<string>();
  let saved = start === 'new' ? null : receipt(source);
  let coach: ReturnType<typeof receipt> | null = null;
  let ready = !!saved;
  let running = !!saved;
  const failed = start === 'venue-failure';
  const run = () => ({ ...settings, snapshotId: admitted, sourceSnapshotId: saved!.snapshot_id,
    runId: '00000000-0000-4000-8000-000000000085', status: failed ? 'failed' : 'complete' });
  let complete!: () => void;
  const finish = new Promise<void>(resolve => { complete = resolve; });
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem('vectopilot_auth_token', 'synthetic-token');
    // Deliberately no live channel. The same REST polling fallback must work.
    class OfflineEvents extends EventTarget { close() {} }
    Object.defineProperty(window, 'EventSource', { value: OfflineEvents });
  });
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    const method = req.method();
    if (url.origin !== origin) return route.abort();
    if (req.isNavigationRequest()) return route.fulfill({ path: path.join(dist, 'index.html') });
    if (/^\/assets\/[\w.-]+$/.test(p)) return route.fulfill({ path: path.join(dist, p) });
    if (!p.startsWith('/api/') && !p.startsWith('/agent/')) return route.fulfill({ status: 204 });
    const json = (value: unknown, status = 200) => route.fulfill({ status, json: value });
    requests.push(method + ' ' + p);

    if (p === api.AUTH.ME) return json({ user, profile, sessionId: session, vehicle: null });
    if (p === api.MAIN_RUNS.SETUP) return json({
      ...settings, profile, vehicle: null, rules: {}, ready: true, missingFields: [], currentRun: running ? run() : null,
      currentSnapshot: saved && { ...saved, snapshot_id: running ? admitted : saved.snapshot_id, briefingReady: ready,
        briefingStatus: ready ? 'complete' : 'pending' },
    });
    if (p === api.LOCATION.SNAPSHOT && method === 'POST') {
      saved = receipt(req.postDataJSON().captureId);
      ready = false;
      running = false;
      return json(saved);
    }
    if (p === api.LOCATION.NEWS_BRIEFING && method === 'POST') {
      await finish;
      ready = true;
      return json({ success: true, complete: true });
    }
    if (saved && p === api.BRIEFING.AGGREGATE(saved.snapshot_id)) {
      return json({ snapshot_id: saved.snapshot_id, status: ready ? 'complete' : 'pending', updated_at: new Date().toISOString(),
        briefing: Object.fromEntries(sections.map(k => [k, { _pending: !ready, items: [] }])) });
    }
    if (p === api.MAIN_RUNS.CONTINUE && method === 'POST') {
      if (!saved || !ready || running || req.postDataJSON().expectedSnapshotId !== saved.snapshot_id) {
        errors.push('Premature, duplicate or mismatched Strategy admission');
        return json({}, 409);
      }
      running = true;
      return json(run());
    }
    if (p === api.BLOCKS.FAST && method === 'POST') return json({ status: 'ok', snapshotId: admitted });
    if (p === api.SNAPSHOT.GET(admitted)) return json({ ...saved, snapshot_id: admitted, timezone: saved!.timeZone });
    if (p === api.BLOCKS.STRATEGY(admitted)) return json({
      snapshotId: admitted, briefingStatus: 'complete', snapshotCreatedAt: saved!.created_at,
      strategyUpdatedAt: saved!.created_at, generatedAt: saved!.created_at,
      ...(failed ? { status: 'error', error: 'strategy_failed', failedStep: 'venues', strategyFresh: false, savedStrategyForNow: advice, phase: 'venues' }
        : { status: 'ok', strategyFresh: true, strategy: { strategyForNow: advice }, blocks: [], phase: 'complete' }),
    });
    if (p.startsWith('/api/briefing/events/')) return json({ events: [] });
    if (p === api.COACH.SNAPSHOT) {
      if (method === 'POST') coach = receipt(req.postDataJSON().captureId, true);
      return json(coach ?? { ok: true, snapshot: null });
    }
    if (p === api.CHAT.SEND && method === 'POST') {
      chatRequests.push(req.postDataJSON());
      const events = chatRequests.length === 1 ? [{ done: true, code: 'coach_unavailable', error: unavailable }]
        : [{ delta: 'Stay near ' }, { delta: 'the station.' }, { done: true, response_text: 'Stay near the station.' }];
      return route.fulfill({ contentType: 'text/event-stream', body: events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') });
    }
    if (p.startsWith(api.CHAT.SEND + '/context/')) {
      const state = { state: 'complete', timezone: 'America/New_York', updated_at: new Date().toISOString() };
      return json({ read_at: state.updated_at, strategy: state, briefing: state, snapshot: { ...state, observed_at: state.updated_at },
        offers: { ...state, state: 'available', count: 2, limit: 20 } });
    }
    if (p === '/api/coach/notes') return json({ notes: [] });
    if (p === '/api/coach/memos') return json({ memos: [] });
    if (p === '/api/traffic/incidents') return json({ incidents: [] });
    if (p === '/api/venues/nearby' || p === '/api/venues/last-call') return json({ venues: [], lastCallVenues: [] });
    if (p === '/api/actions' || p === '/agent/conversation') return json({ success: true });
    unknown.add(method + ' ' + p);
    return json({}, 404);
  });
  return {
    complete, requests, errors, unknown, chatRequests, coachId: () => coach?.snapshot_id,
    count: (p: string) => requests.filter(x => x === 'POST ' + p).length,
  };
}

async function view(page: Page, info: TestInfo, name: string) {
  await expect(page.getByTestId('bottom-tabs')).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, 'horizontal overflow').toBeLessThanOrEqual(1);
  await page.screenshot({ path: info.outputPath(name + '.png'), animations: 'disabled' });
}


async function assertComfortableComposer(page: Page) {
  const input = page.getByTestId('input-chat-message');
  await expect(input).toBeVisible();
  await expect(input).toBeEnabled();
  const panel = page.getByRole('log', { name: 'Coach conversation' });
  const chat = await panel.boundingBox();
  const field = await input.boundingBox();
  const tabs = await page.getByTestId('bottom-tabs').boundingBox();
  expect(chat!.height, 'space to read messages').toBeGreaterThan(96);
  expect(field!.y + field!.height, 'input clear of tabs').toBeLessThanOrEqual(tabs!.y);
  expect(field!.height).toBeGreaterThanOrEqual(43);
}

test('a complete Briefing starts Strategy once and returning keeps the session location', async ({ page }, info) => {
  const mock = await driver(page);
  const capture = page.waitForRequest(r => r.method() === 'POST' && new URL(r.url()).pathname === api.LOCATION.SNAPSHOT);
  await page.goto('/co-pilot/strategy');
  expect((await capture).postDataJSON()).toMatchObject({ lat: 40.758123456, lng: -73.985512345, accuracy: 7 });
  await expect.poll(() => mock.count(api.LOCATION.NEWS_BRIEFING)).toBe(1);
  expect(mock.count(api.MAIN_RUNS.CONTINUE)).toBe(0);
  await expect(page.getByText(/Enable GPS/i)).toHaveCount(0);
  await view(page, info, 'briefing-pending');
  mock.complete();
  await expect(page.getByTestId('immediate-strategy-card')).toContainText(advice, { timeout: 10_000 });
  await expect(page.getByTestId('map-unavailable')).toBeVisible();
  await page.getByRole('button', { name: 'Retry map' }).click();
  await expect(page.getByTestId('map-unavailable')).toBeVisible();
  await view(page, info, 'strategy');
  await page.getByTestId('tab-briefing').click();
  await expect(page.getByTestId('briefing-page')).toBeVisible();
  await page.getByTestId('tab-strategy').click();
  await expect(page.getByTestId('immediate-strategy-card')).toContainText(advice);
  await page.context().setGeolocation({ latitude: 40.68, longitude: -73.96, accuracy: 8 });
  await page.reload();
  await expect(page.getByTestId('immediate-strategy-card')).toContainText(advice);
  await expect(page.getByText(/Enable GPS/i)).toHaveCount(0);
  expect(mock.count(api.LOCATION.SNAPSHOT)).toBe(1);
  expect(mock.count(api.LOCATION.NEWS_BRIEFING)).toBe(1);
  expect(mock.count(api.MAIN_RUNS.CONTINUE)).toBe(1);
  expect(mock.count(api.BLOCKS.FAST)).toBe(1);
  expect(mock.errors).toEqual([]);
  expect([...mock.unknown]).toEqual([]);
});

test('Coach location, details, failed reply and edited retry leave Strategy alone', async ({ page }, info) => {
  const mock = await driver(page, 'saved');
  await page.goto('/co-pilot/strategy');
  await expect(page.getByTestId('immediate-strategy-card')).toContainText(advice);
  await page.context().setGeolocation({ latitude: 40.681234567, longitude: -73.961234567, accuracy: 8 });
  const capture = page.waitForRequest(r => r.method() === 'POST' && new URL(r.url()).pathname === api.COACH.SNAPSHOT);
  await page.getByTestId('tab-coach').click();
  expect((await capture).postDataJSON()).toMatchObject({ lat: 40.681234567, lng: -73.961234567, accuracy: 8 });
  await expect.poll(() => mock.count(api.COACH.SNAPSHOT)).toBe(1);
  await expect(page.getByLabel('Coach location')).toContainText('Brooklyn');
  await expect(page.getByRole('heading', { name: 'Coach details' })).toHaveCount(0);
  await assertComfortableComposer(page);
  await view(page, info, 'coach');
  await page.getByRole('button', { name: 'Coach details' }).click();
  await expect(page.getByRole('heading', { name: 'Coach details' })).toBeVisible();
  await view(page, info, 'details');
  await page.keyboard.press('Escape');
  await page.getByTestId('button-toggle-notes').click();
  await expect(page.getByRole('heading', { name: 'Coach notes' })).toBeVisible();
  await page.keyboard.press('Escape');
  const first = mock.coachId();
  await page.getByRole('button', { name: 'Refresh Coach context' }).click();
  await expect.poll(() => mock.coachId()).not.toBe(first);
  const input = page.getByTestId('input-chat-message');
  await input.fill('Where now?');
  await input.press('Enter');
  await expect(page.getByRole('log')).toContainText(unavailable);
  await view(page, info, 'unavailable');
  expect(mock.chatRequests).toHaveLength(1);
  await page.getByRole('button', { name: 'Edit message' }).click();
  await expect(input).toHaveValue('Where now?');
  await input.fill('Is the station close?');
  await page.getByTestId('button-send-message').click();
  await expect(page.getByRole('log')).toContainText('Stay near the station.');
  await view(page, info, 'reply');
  expect(mock.chatRequests).toHaveLength(2);
  expect(mock.chatRequests[1]).toMatchObject({ message: 'Is the station close?', threadHistory: [], coachSnapshotId: mock.coachId(), snapshotId: admitted });
  await page.getByTestId('tab-strategy').click();
  await expect(page.getByTestId('immediate-strategy-card')).toContainText(advice);
  expect(mock.count(api.LOCATION.SNAPSHOT)).toBe(0);
  expect(mock.count(api.LOCATION.NEWS_BRIEFING)).toBe(0);
  expect(mock.count(api.MAIN_RUNS.CONTINUE)).toBe(0);
  expect(mock.count(api.BLOCKS.FAST)).toBe(0);
  expect(mock.errors).toEqual([]);
  expect([...mock.unknown]).toEqual([]);
});

test('a Coach reply keeps Directions usable and reports a coarse refresh without reusing an old fix', async ({ page }, info) => {
  const mock = await driver(page, 'saved');
  const destination = 'https://www.google.com/maps/dir/?api=1&destination=12+Main+St&travelmode=driving&dir_action=navigate';
  let replies = 0;
  await page.route(origin + api.CHAT.SEND, route => {
    replies++;
    const result = {
      done: true, response_text: '**Directions:**  \n`' + destination + '`\n\n**Fixture Hotel**\n12 Main St',
      actions_result: { saved: 0, coach_snapshot_refresh: { requested: true, reason: 'Check current location' } },
    };
    return route.fulfill({ contentType: 'text/event-stream', body: 'data: ' + JSON.stringify(result) + '\n\n' });
  });
  await page.clock.install();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/co-pilot/coach');
  await expect(page.getByLabel('Coach location')).toContainText('Brooklyn');
  await page.context().setGeolocation({ latitude: 40.71, longitude: -73.94, accuracy: 1400 });
  const input = page.getByTestId('input-chat-message');
  await input.fill('Where should I go right now?');
  await input.press('Enter');
  const log = page.getByRole('log', { name: 'Coach conversation' });
  await expect(log.getByRole('link', { name: 'Directions' })).toHaveAttribute('href', destination);
  await expect(log).not.toContainText('`');
  await expect(page.getByRole('button', { name: 'Refresh Coach context' })).toHaveAttribute('aria-busy', 'true');
  await page.clock.runFor(18_000);
  await expect(log).toContainText('GPS accuracy is ±1400 m');
  await expect(log).toContainText('last known location');
  await expect(page.getByLabel('Coach location')).toContainText('Last observed');
  expect(replies).toBe(1);
  expect(mock.count(api.COACH.SNAPSHOT)).toBe(1);
  expect(mock.count(api.LOCATION.SNAPSHOT)).toBe(0);
  expect(mock.count(api.LOCATION.NEWS_BRIEFING)).toBe(0);
  expect(mock.count(api.MAIN_RUNS.CONTINUE)).toBe(0);
  await view(page, info, 'coach-directions');
  expect(mock.errors).toEqual([]);
});

for (const embedded of [false, true]) {
  test(`granted GPS recovers after a coarse reading in ${embedded ? 'an embedded preview' : 'a standalone tab'}`, async ({ page }) => {
    const mock = await driver(page);
    await page.clock.install();
    await page.context().setGeolocation({ latitude: 40.758, longitude: -73.9855, accuracy: 500 });
    if (embedded) {
      await page.route('**/preview', route => route.fulfill({ contentType: 'text/html',
        body: '<iframe src="/co-pilot/strategy" allow="geolocation" width="365" height="800"></iframe>' }));
    }
    await page.goto(embedded ? '/preview' : '/co-pilot/strategy');
    const app = embedded ? page.frameLocator('iframe') : page;
    await expect(app.getByTestId('button-refresh-location')).toHaveAttribute('aria-busy', 'true');
    // Give Chrome time to deliver the original coarse reading before the deadline.
    await expect.poll(() => mock.requests.includes('GET ' + api.MAIN_RUNS.SETUP)).toBe(true);
    await page.clock.runFor(18_000);
    await expect(app.getByText(/GPS accuracy is ±500 m/)).toBeVisible();
    await expect(app.getByRole('link', { name: 'Open in tab' })).toHaveCount(embedded ? 1 : 0);
    await expect(app.getByText(/Enable GPS|Enable precise location/i)).toHaveCount(0);
    expect(mock.count(api.LOCATION.SNAPSHOT)).toBe(0);
    expect(mock.count(api.LOCATION.NEWS_BRIEFING)).toBe(0);
    await page.context().setGeolocation({ latitude: 40.758, longitude: -73.9855, accuracy: 7 });
    await app.getByRole('button', { name: 'Retry location' }).click();
    await expect.poll(() => mock.count(api.LOCATION.NEWS_BRIEFING)).toBe(1);
    mock.complete();
    await expect(app.getByTestId('immediate-strategy-card')).toContainText(advice, { timeout: 10_000 });
    await expect(app.getByText(/GPS accuracy is/)).toHaveCount(0);
    expect(mock.count(api.LOCATION.SNAPSHOT)).toBe(1);
    expect(mock.count(api.MAIN_RUNS.CONTINUE)).toBe(1);
    expect(mock.errors).toEqual([]);
    expect([...mock.unknown]).toEqual([]);
  });
}

test('public pages load independently and a missing Coach page leaves the other tabs usable', async ({ page }) => {
  const mock = await driver(page, 'saved');
  await page.goto('/privacy');
  await expect(page.getByRole('heading', { name: 'Privacy Policy', exact: true })).toBeVisible();
  await page.goto('/co-pilot/strategy');
  await expect(page.getByTestId('immediate-strategy-card')).toContainText(advice);
  await page.route('**/assets/CoachPage-*.js', route => route.abort());
  await page.getByTestId('tab-coach').click();
  await expect(page.getByText('This page hit an error')).toBeVisible();
  await page.getByTestId('tab-strategy').click();
  await expect(page.getByTestId('immediate-strategy-card')).toContainText(advice);
  expect(mock.count(api.LOCATION.SNAPSHOT)).toBe(0);
  expect(mock.count(api.MAIN_RUNS.CONTINUE)).toBe(0);
  expect([...mock.unknown]).toEqual([]);
});

test('page titles and account labels stay readable when the device changes theme', async ({ page }) => {
  await driver(page, 'saved');
  // A canvas resolves the browser's HSL and OKLCH colors into sRGB for comparison.
  function contrast(label: Element) {
    const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    const paint = (color: string) => {
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
    };
    const luminance = () => {
      const [r, g, b] = Array.from(canvas.getImageData(0, 0, 1, 1).data, v => v / 255)
        .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const layers: string[] = [];
    for (let el: Element | null = label; el; el = el.parentElement) layers.unshift(getComputedStyle(el).backgroundColor);
    paint('white');
    layers.forEach(paint);
    const bg = luminance();
    paint(getComputedStyle(label).color);
    const fg = luminance();
    return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
  }

  for (const [route, labels] of Object.entries({
    settings: ['Settings', 'Personal Info', 'Your account information'],
    about: ['What is Vecto Pilot?'],
    'offer-analyzer': ['Offer Analyzer', 'Analyze a screenshot'],
  })) {
    await page.goto('/co-pilot/' + route);
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(colorScheme === 'dark');
      for (const label of labels) {
        const element = page.getByText(label, { exact: true }).first();
        await expect(element).toBeVisible();
        await expect.poll(() => element.evaluate(contrast), { message: label + ' in ' + colorScheme }).toBeGreaterThanOrEqual(4.5);
      }
    }
  }
});

test('saved advice is dated and read-only when the venue step fails', async ({ page }, info) => {
  const mock = await driver(page, 'venue-failure');
  await page.goto('/co-pilot/strategy');
  const card = page.getByTestId('strategy-saved-advice');
  await expect(card).toContainText(advice);
  await expect(card).toContainText('Venue recommendations are unavailable');
  await expect(page.getByTestId('immediate-strategy-card')).toHaveCount(0);
  await expect(page.getByTestId('button-strategy-feedback-static')).toHaveCount(0);
  await view(page, info, 'saved-advice');
  expect(mock.count(api.MAIN_RUNS.CONTINUE)).toBe(0);
  expect(mock.errors).toEqual([]);
  expect([...mock.unknown]).toEqual([]);
});

test('Coach remains usable on a small phone, a tablet and a desktop', async ({ page }, info) => {
  const mock = await driver(page, 'saved');
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto('/co-pilot/coach');
  await expect(page.getByLabel('Coach location')).toContainText('Brooklyn');
  for (const [width, height] of [[320, 568], [768, 1024], [1440, 900]]) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: width === 320 ? 'dark' : 'light' });
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(width === 320);
    const voice = page.getByTestId('select-coach-voice');
    await expect(voice).toBeVisible();
    expect(await voice.evaluate(el => {
      const label = el.querySelector('#coach-voice-label')!;
      const value = label.nextElementSibling!;
      return label.getBoundingClientRect().bottom <= value.getBoundingClientRect().top &&
        [label, value].every(node => node.scrollWidth <= node.clientWidth + 1);
    })).toBe(true);
    await expect(page.getByTestId('button-suggested-0')).toBeInViewport({ ratio: 1 });
    await assertComfortableComposer(page);
    await view(page, info, 'coach-' + width);
  }
  expect(mock.errors).toEqual([]);
  expect([...mock.unknown]).toEqual([]);
});
