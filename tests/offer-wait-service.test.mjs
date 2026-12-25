import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalOfferProduct, offerServiceForProduct } from '../shared/driver-services.js';
import { parseOfferText } from '../server/lib/offers/parse-offer-text.js';
import {
  normalizePhase1Model, adjudicatePhase1, selectedServiceVerdict,
} from '../server/lib/offers/phase1-decision.js';
import {
  DEFAULT_RULESET, buildPhase1Prompt, buildPhase1VisionPrompt, buildPhase2Prompt,
  checkSanity, classifyTier, evaluateDeterministic,
} from '../server/lib/offers/rules-engine.js';

const card = (wait = 'Avg. wait time at pickup: 1 min', leg = '12 mins (6.0 mi)') =>
  ['UberX Exclusive', '$12.00', '8 min (3.0 mi)', 'Example St', wait, leg, 'Example Ave'].join('\n');
const read = (fields = {}, preParsed = null, ruleset = DEFAULT_RULESET, selectedServices = ['economy', 'comfort']) =>
  adjudicatePhase1({ preParsed, ruleset, selectedServices, model: normalizePhase1Model({
    product: 'UberX', price: 12, rating: 4.95, pickup_minutes: 8, pickup_miles: 3,
    ride_minutes: 12, ride_miles: 6, decision: 'ACCEPT', judgment_reject: '', ...fields,
  }) });

test('visible service names survive separated and attached Exclusive badges in OCR and vision', () => {
  for (const [label, product, service] of [
    ['Comfort Exclusive', 'Comfort', 'comfort'],
    ['Uber Comfort\nExclusive', 'Comfort', 'comfort'],
    ['UberComfortExclusive', 'Comfort', 'comfort'],
    ['UberXExclusive', 'UberX Exclusive', 'economy'],
    ['Uber X Priority Exclusive', 'UberX Priority', 'economy'],
    ['UberXPriorityExclusive', 'UberX Priority', 'economy'],
    ['UberX Share Exclusive', 'Share', 'economy'],
    ['UberXXL Exclusive', 'UberXXL Exclusive', 'xxl'],
  ]) {
    assert.equal(canonicalOfferProduct(label), product, label);
    assert.equal(parseOfferText(label).product_type, product, label);
    assert.equal(offerServiceForProduct(label), service, label);
  }
  assert.equal(classifyTier('Comfort Exclusive'), 'premium');
  assert.equal(read({ product_type: ' ', product: 'Comfort Exclusive' }).tier, 'premium');
  assert.equal(read({ product: 'Comfort Exclusive' }, null, DEFAULT_RULESET, ['economy']).reason_kind, 'service_disabled');
  assert.equal(read({ product: 'UberX Share Exclusive' }).reason_kind, 'share');
  assert.equal(read({ product: 'Comfort Exclusive' }, parseOfferText(card())).reason_kind, 'product_conflict');
  for (const label of ['Uber', 'Priority', 'Exclusive', 'Unexpected Exclusive', null]) {
    assert.equal(selectedServiceVerdict(label, ['economy', 'comfort']).reason_kind, 'service_unknown');
  }
});

test('OCR, vision and combined inputs include pickup wait exactly once, even with stale totals', () => {
  const parsed = parseOfferText(card());
  for (const result of [
    parsed, read({}, parsed), read({ pickup_wait_minutes: 1, total_minutes: 20 }),
    read({ pickup_wait_minutes: 1, total_minutes: 21 }, parsed),
    read({ pickup_wait_minutes: '1 min', total_minutes: 22 }, parseOfferText(card(''))),
  ]) {
    assert.equal(result.pickup_wait_minutes, 1);
    assert.equal(result.pickup_minutes, 8);
    assert.equal(result.ride_minutes, 12);
    assert.equal(result.total_minutes, 21);
    assert.equal(result.total_miles, 9);
    assert.equal(result.per_minute, 0.57);
    assert.equal(result.per_mile, 1.33);
  }
});

test('full-ride time gate counts wait, pickup gate and active basis do not', () => {
  const rules = structuredClone(DEFAULT_RULESET);
  rules.global.time_limit = { max_total_minutes: 20 };
  rules.global.pickup_limits = { max_minutes: 8 };
  assert.equal(read({}, parseOfferText(card('')), rules).decision, 'ACCEPT');
  const full = read({}, parseOfferText(card()), rules);
  assert.equal(full.decision, 'REJECT');
  assert.equal(full.reason_kind, 'time_limit');
  assert.equal(full.decision_minutes, 21);
  rules.basis = 'active_time';
  const active = read({}, parseOfferText(card()), rules);
  assert.equal(active.decision, 'ACCEPT');
  assert.equal(active.decision_minutes, 12);
  assert.equal(active.per_minute, 0.57);
});

test('wait is optional, preserves zero, budgets a sub-minute estimate and ignores duplicate labels', () => {
  for (const [line, expected] of [
    ['', null], ['Avg. wait time at pickup: 0 min', 0], ['Wait time at pick-up: <1 minute', 1],
    ['Avg wait time at pickup:\n2 mins\nAvg. wait time at pickup: 2 min', 2],
  ]) {
    const result = parseOfferText(card(line));
    assert.equal(result.pickup_wait_minutes, expected);
    assert.equal(result.total_minutes, 20 + (expected ?? 0));
  }
  assert.equal(read({ pickup_wait_minutes: '<1 min' }).total_minutes, 21);
  const partial = parseOfferText(card('Avg. wait time at pickup: 1 min', ''));
  assert.equal(partial.per_minute, null);
  assert.equal(read({}, partial).total_minutes, 21);
});

test('malformed or conflicting waits do not slip past the gates', () => {
  const conflict = read({ pickup_wait_minutes: 2 }, parseOfferText(card()));
  assert.equal(conflict.decision, 'NO DATA');
  assert.equal(conflict.reason_kind, 'extraction_conflict');
  assert.deepEqual(conflict.extraction_conflicts, [{ field: 'pickup_wait_minutes', ocr: 1, model: 2 }]);
  for (const wait of ['-1 min', '??', '', '1 min\nAvg. wait time at pickup: 2 min']) {
    const result = read({}, parseOfferText(card('Wait time at pickup: ' + wait)));
    assert.equal(result.decision, 'NO DATA');
    assert.equal(result.per_minute, null);
  }
  for (const wait of [-1, true, '1 hour', 'garbage']) {
    assert.equal(read({ pickup_wait_minutes: wait }).decision, 'NO DATA');
  }
  assert.equal(checkSanity({ pickup_wait_minutes: -1 }).ok, false);
  assert.equal(read({ pickup_wait_minutes: 1, ride_minutes: null, total_minutes: 21 }).per_minute, null);
});

test('an unreadable or zero-mile trip cannot get a guessed trip time or acceptance', () => {
  const parsed = parseOfferText('UberX\n$9.00\n4 min (1.2 mi)\nAvg. wait time at pickup: 1 min\n<1 min (0 mi)');
  assert.equal(parsed.ride_minutes, null);
  assert.equal(parsed.per_minute, null);
  assert.equal(evaluateDeterministic('standard', parsed).decision, 'NO DATA');
  for (const result of [
    adjudicatePhase1({ preParsed: parsed, ruleset: DEFAULT_RULESET }),
    read({ ride_minutes: '<1 min' }), read({ ride_miles: 0 }), read({ ride_minutes: 0 }),
  ]) {
    assert.equal(result.decision, 'NO DATA');
    assert.equal(result.per_minute, null);
  }
});

test('delivery retains the single displayed total and ignores wait', () => {
  const parsed = parseOfferText('Delivery Exclusive\n$9.40\n19 min (4.2 mi) total\nIncludes expected tip');
  assert.equal(parsed.offer_kind, 'delivery');
  const result = adjudicatePhase1({ preParsed: parsed, ruleset: DEFAULT_RULESET });
  assert.equal(result.pickup_wait_minutes, null);
  assert.equal(result.total_minutes, 19);
  const vision = read({ product: 'Delivery', total_minutes: 19, total_miles: 4.2,
    pickup_wait_minutes: 1, pickup_minutes: 0, ride_minutes: 0 }, null, DEFAULT_RULESET, ['delivery']);
  assert.equal(vision.total_minutes, 19);
  assert.equal(vision.pickup_wait_minutes, null);
});

test('prompts collect wait separately and vision requests one phone card', () => {
  const vision = buildPhase1VisionPrompt();
  for (const prompt of [vision, buildPhase1Prompt('standard'), buildPhase2Prompt()]) {
    assert.match(prompt, /"pickup_wait_minutes"/);
  }
  assert.match(vision, /Ignore CarPlay, gallery thumbnails/);
  assert.match(vision, /Never guess from fare or map/);
});
