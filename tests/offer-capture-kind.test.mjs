import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { classifyOfferCapture } from '../server/lib/offers/capture-kind.js';
import { parseOfferText } from '../server/lib/offers/parse-offer-text.js';

const legs = '3 min (0.7 mi)\n7 mins (2.9 mi)';
const card = 'UberX Share Exclusive\n$6.93\n4.96 Verified\n' + legs + '\nMatch';
const classify = (text, extra = {}) => classifyOfferCapture({
  source: 'siri_vision', text, preParsed: parseOfferText(text), ...extra,
});
const image = (width, height) => sharp({ create: { width, height, channels: 3, background: 'white' } });

test('a phone offer survives notifications, multiple dollar amounts and no trip/away labels', async () => {
  assert.equal(await classify('CarPlay connected\n$5 promotion\n' + card), null);
  assert.equal(await classify('Photo Library updated\nRemember to add 1 photo today\n' + card), null);
  assert.equal(await classify('ACCEPT $2/mile\nComfort Exclusive\n$13.47\n' + legs + '\nAccept'), null);
  assert.equal(await classify('Exclusive\n$6.93\n' + legs), null);
  assert.equal(await classify('Delivery\n$9.35\n16 min (4.5 mi) total'), null);
  assert.equal(await classify(''), null);
});

test('photo picker and competing offer cards are not a single live offer', async () => {
  assert.equal(await classify(card + '\nAdd 1 photo'), 'gallery');
  assert.equal(await classify('2 photos selected\n' + card), 'gallery');
  assert.equal(await classify('Camera Roll\n' + card), 'gallery');
  assert.equal(await classify('Library attachments\n$6.40 $8.70\n' + legs), 'gallery');
  assert.equal(await classify('$6.40 $8.70 • Add 2 photos >'), 'gallery');
  assert.equal(await classify(card + '\nComfort\n$11.05\n' + legs + '\nAccept'), 'ambiguous_capture');
  assert.equal(await classify('UberX $6.93 4.96 Verified Comfort $11.05'), 'ambiguous_capture');
  assert.equal(await classify('Avg. wait time at pickup: 1 min\nAvg. wait time at pickup: 2 mins'), 'ambiguous_capture');
});

test('clear non-offer screens are screened out without guessing a service', async () => {
  for (const screen of [
    'Trip is no longer available', 'GO\nYou’re offline', 'Driving time available',
    'Set a minimum rider rating for trip requests', 'Net Fare\n$70.21\nTotal Earnings',
    'Take screenshot\nCurrent Location\nUse Model', 'Show Notification\nLatest Photos',
  ]) assert.equal(await classify(screen), 'not_offer', screen);
  assert.equal(await classify('CarPlay\nMaps'), 'carplay');
  assert.equal(await classify('Trip is no longer available\n' + card), null);
});

test('only wide Shortcut captures without phone-card evidence are classified as CarPlay', async () => {
  const buffer = await image(960, 540).png().toBuffer();
  assert.equal(await classify('', { buffer }), 'carplay');
  assert.equal(await classify('$6.93\n' + legs, { buffer, source: 'siri_shortcut' }), 'carplay');
  assert.equal(await classify(card, { buffer }), null);
  for (const source of ['android_vision', 'web', undefined]) {
    assert.equal(await classify('', { source, buffer }), null);
  }
});

test('EXIF rotation, portrait and unreadable metadata do not suppress phone images', async () => {
  const rotated = await image(960, 540).withMetadata({ orientation: 6 }).jpeg().toBuffer();
  const portrait = await image(540, 960).png().toBuffer();
  for (const buffer of [rotated, portrait, Buffer.from('bad header')]) {
    assert.equal(await classify('', { buffer }), null);
  }
});
