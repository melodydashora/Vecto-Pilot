import assert from 'node:assert/strict';
import { parseOfferText } from '../../server/lib/offers/parse-offer-text.js';
import { checkSanity, DEFAULT_RULESET } from '../../server/lib/offers/rules-engine.js';
import { adjudicatePhase1, mergePhase1Extraction } from '../../server/lib/offers/phase1-decision.js';
import { requestFingerprint } from '../../server/lib/offers/request-dedup.js';

// Sanitized manual transcriptions of October 17 screenshots, NOT captured OCR.
// Addresses, passenger details, map labels and unrelated notifications are omitted.
// These fixtures verify parsing and request identity, not production delivery or
// whether two screenshots represent one platform offer. No offer IDs were visible.
const uberMatch = [
  'UberX', '$7.06', '$21.18/active hr (est.)', '4.92', '5% Pro Perk included',
  '11 min (7.3 mi)', 'Avg. wait time at pickup: 1 min', '8 mins (4.3 mi)', 'Match',
].join('\n');
const comfortMatch = [
  'Comfort', '$14.05', '$33.72/active hr (est.)', '4.92 Verified',
  '5% Pro Perk included', '11 min (8.9 mi)',
  'Avg. wait time at pickup: 1 min', '13 mins (6.8 mi)', 'Match',
].join('\n');
const comfortReserve = [
  'Comfort Reserve', '$41.79', '5.00 Verified', '19 min (12.0 mi)',
  '49 mins (35.9 mi)', 'Long trip (45+ min)', 'Match',
].join('\n');
const fingerprint = text => requestFingerprint({ identity: 'synthetic-format-fixture', text });

describe('October 17 observed formats — manual transcriptions', () => {
  test('the visible $7.06 offer is plausible with both observed legs', () => {
    const parsed = parseOfferText(uberMatch);
    assert.equal(parsed.price, 7.06);
    assert.equal(parsed.total_miles, 11.6);
    assert.equal(parsed.pickup_wait_minutes, 1);
    assert.equal(parsed.total_minutes, 20);
    assert.equal(parsed.per_mile, 0.61);
    assert.equal(parsed.product_type, 'UberX');
    assert.equal(checkSanity(parsed, DEFAULT_RULESET).ok, true);
  });

  test('a synthetic lost decimal ($706) fails closed instead of accepting inflated pay', () => {
    // Synthetic text mutation matching the stored price-706 incidents; not verbatim OCR.
    const parsed = parseOfferText(uberMatch.replace('$7.06', '$706'));
    assert.equal(parsed.price, 706);
    assert.equal(checkSanity(parsed, DEFAULT_RULESET).ok, false);
    const result = adjudicatePhase1({ preParsed: parsed, ruleset: DEFAULT_RULESET, selectedServices: ['economy'] });
    assert.equal(result.decision, 'NO DATA');
    assert.equal(result.reason_kind, 'implausible_parse');
  });

  test('a genuine whole-dollar $6 display remains valid without inventing cents', () => {
    const parsed = parseOfferText([
      'UberX', '$6', '$18.95/active hr (est.)', '4.92', '5% Pro Perk included',
      '10 min (6.3 mi)', 'Avg. wait time at pickup: 1 min', '8 mins (2.5 mi)', 'Match',
    ].join('\n'));
    assert.equal(parsed.price, 6);
    assert.equal(parsed.price_format, 'integer');
    assert.equal(parsed.total_miles, 8.8);
    assert.equal(checkSanity(parsed, DEFAULT_RULESET).ok, true);
  });

  test('Comfort without an Uber word preserves its service and unknown platform', () => {
    const parsed = parseOfferText(comfortMatch);
    assert.equal(parsed.product_type, 'Comfort');
    assert.equal(parsed.price, 14.05);
    assert.equal(parsed.total_miles, 15.7);
    assert.equal(parsed.pickup_wait_minutes, 1);
    assert.equal(parsed.total_minutes, 25);
    assert.equal(parsed.platform_hint, 'unknown');
    assert.equal(mergePhase1Extraction(parsed, null).platform, 'unknown');
    assert.equal(checkSanity(parsed, DEFAULT_RULESET).ok, true);
  });

  test('Comfort Reserve preserves price and both legs without inferring a platform', () => {
    const parsed = parseOfferText(comfortReserve);
    // Service identity alone is not support for reservation timing or policy.
    assert.equal(parsed.product_type, 'Comfort');
    assert.equal(parsed.price, 41.79);
    assert.equal(parsed.total_miles, 47.9);
    assert.equal(parsed.total_minutes, 68);
    assert.equal(parsed.platform_hint, 'unknown');
    assert.equal(checkSanity(parsed, DEFAULT_RULESET).ok, true);
  });

  test('a navigation-only transcription cannot become a usable offer', () => {
    const parsed = parseOfferText('Navigate\nTurn right\n4 min\n2.1 mi\n55 LIMIT');
    assert.equal(parsed.price, null);
    assert.equal(parsed.product_type, null);
    assert.equal(parsed.platform_hint, 'unknown');
    const result = adjudicatePhase1({ preParsed: parsed, ruleset: DEFAULT_RULESET, selectedServices: ['economy'] });
    assert.equal(result.decision, 'NO DATA');
  });
});

describe('Observed repeat/revision shapes — transport identity only', () => {
  test('identical transcribed content reuses a fingerprint despite whitespace changes', () => {
    assert.equal(fingerprint(uberMatch), fingerprint(`  ${uberMatch.replaceAll('\n', '  \n')}  `));
  });

  test('Match and Exclusive/Accept differ even with identical fare and legs', () => {
    // Isolate the modifier change; the observed rerelease also changed its pickup.
    const exclusive = uberMatch.replace('UberX\n', 'UberX Exclusive\n').replace(/Match$/, 'Accept');
    assert.equal(parseOfferText(exclusive).price, parseOfferText(uberMatch).price);
    assert.equal(parseOfferText(exclusive).total_miles, parseOfferText(uberMatch).total_miles);
    assert.equal(parseOfferText(exclusive).product_type, 'UberX Exclusive');
    assert.notEqual(fingerprint(exclusive), fingerprint(uberMatch));
  });

  test('a pickup estimate revision is not hidden by equal price and trip distance', () => {
    const revised = uberMatch.replace('11 min (7.3 mi)', '10 min (6.9 mi)');
    assert.equal(parseOfferText(revised).price, 7.06);
    assert.equal(parseOfferText(revised).ride_miles, 4.3);
    assert.notEqual(fingerprint(revised), fingerprint(uberMatch));
  });

  test('a Reserve price revision keeps a distinct request fingerprint', () => {
    const revised = comfortReserve.replace('$41.79', '$42.79');
    assert.equal(parseOfferText(revised).price, 42.79);
    assert.notEqual(fingerprint(revised), fingerprint(comfortReserve));
  });

  test('adding the analyzer banner changes request identity, not the visible offer fields', () => {
    const withBanner = `NO DATA: implausible — decide manually\n${uberMatch}`;
    const parsed = parseOfferText(withBanner);
    assert.equal(parsed.price, 7.06);
    assert.equal(parsed.total_miles, 11.6);
    assert.notEqual(fingerprint(withBanner), fingerprint(uberMatch));
  });
});
