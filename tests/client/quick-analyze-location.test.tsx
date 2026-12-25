import React from 'react';
import { jest, test, expect, beforeEach, afterEach } from '@jest/globals';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { API_ROUTES } from '@/constants/apiRoutes';

let owner = 'alpha';
jest.unstable_mockModule('@/contexts/auth-context', () => ({
  useAuth: () => ({ user: { userId: owner }, token: 'fixture-' + owner }),
}));
const { default: QuickAnalyzePage } = await import('@/pages/co-pilot/QuickAnalyzePage');
const app = () => <MemoryRouter><QuickAnalyzePage /></MemoryRouter>;
const gps = jest.fn<Geolocation['getCurrentPosition']>();
const response = (data: object) => ({ ok: true, status: 200, json: async () => data } as Response);
const validPosition = (latitude = 0, longitude = -0.000001) =>
  ({ coords: { latitude, longitude, accuracy: 8 }, timestamp: Date.now() } as GeolocationPosition);
const posts = () => jest.mocked(fetch).mock.calls.filter(([url]) => url === API_ROUTES.OFFER_ANALYZER.ANALYZE);
const upload = async () => {
  await waitFor(() => expect(screen.getByRole('button', { name: 'Choose screenshot and analyze' })).toBeEnabled());
  fireEvent.change(screen.getByLabelText('Offer screenshot'), { target: { files: [new File(['fixture'], 'fixture.png', { type: 'image/png' })] } });
};
beforeEach(() => {
  owner = 'alpha';
  gps.mockReset();
  Object.defineProperty(navigator, 'geolocation', { configurable: true, value: { getCurrentPosition: gps } });
  global.fetch = jest.fn<typeof fetch>(async (url, init) => {
    if (url === API_ROUTES.OFFER_ANALYZER.SHORTCUT_TOKEN) return response({ token: 'synthetic-' + owner });
    if (url === API_ROUTES.OFFER_ANALYZER.ANALYZE && init?.method === 'POST') return response({
      analyzed_at: new Date().toISOString(), success: true, decision: 'ACCEPT', voice: 'Accept this offer.',
      reason: 'Fixture rules matched', personal_rules_verified: true, ruleset_version: 2,
    });
    throw Error('Unexpected fixture request');
  });
});
afterEach(cleanup);
test.each([[1, /permission was denied/], [2, /precise location is unavailable/], [3, /precise location timed out/i]] as const)(
  'GPS error %i preserves the reason without speech and a fresh retry succeeds', async (code, message) => {
    gps.mockImplementationOnce((_ok, fail) => fail!({ code } as GeolocationPositionError));
    gps.mockImplementationOnce(ok => ok(validPosition()));
    render(app()); await upload();
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(posts()).toHaveLength(0);
    await upload();
    expect(await screen.findByRole('heading', { name: 'ACCEPT' })).toBeVisible();
    expect(gps.mock.calls[1][2]).toMatchObject({ maximumAge: 0, enableHighAccuracy: true });
    const data = posts()[0][1]?.body as FormData;
    expect([data.get('latitude'), data.get('longitude')]).toEqual(['0.000000', '-0.000001']);
    expect(data.get('source')).toBe('vecto_browser');
  },
);
test('Offer Analyzer preserves extra GPS digits in the screenshot form', async () => {
  gps.mockImplementationOnce(ok => ok(validPosition(1.123456789, -1.23e-7)));
  render(app()); await upload();
  await screen.findByRole('heading', { name: 'ACCEPT' });
  const data = posts()[0][1]?.body as FormData;
  expect([data.get('latitude'), data.get('longitude')]).toEqual(['1.123456789', '-0.000000123']);
});
test('unsupported browser reports missing GPS before uploading', async () => {
  Object.defineProperty(navigator, 'geolocation', { configurable: true, value: undefined });
  render(app()); await upload();
  expect(await screen.findByRole('alert')).toHaveTextContent(/does not support precise location/);
  expect(posts()).toHaveLength(0);
});
test('an account switch during a GPS request discards its result', async () => {
  let resolve!: PositionCallback;
  gps.mockImplementationOnce(ok => { resolve = ok; });
  const view = render(app()); await upload();
  owner = 'bravo'; view.rerender(app());
  await act(async () => { resolve(validPosition()); });
  expect(posts()).toHaveLength(0);
  gps.mockImplementationOnce(ok => ok(validPosition()));
  await upload();
  await screen.findByRole('heading', { name: 'ACCEPT' });
  expect(posts()[0][1]?.headers).toEqual({ 'X-Shortcut-Token': 'synthetic-bravo' });
});
