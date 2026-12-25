import { canonicalOfferProduct, PREMIUM_OFFER_PRODUCTS } from '../../../shared/driver-services.js';

// server/lib/offers/parse-offer-text.js
// 2026-02-16: Server-side OCR pre-parser for Uber/Lyft ride offer screenshots.
// Extracts structured data via regex BEFORE sending to LLM.
// Pure CPU — no I/O, runs <1ms. Reduces LLM hallucination on numeric fields.
//
// Why pre-parse?
// 1. Regex is deterministic — same text always gives same numbers
// 2. LLM math is unreliable ("$9.43 / 4.6 mi" sometimes yields wrong $/mi)
// 3. Speed — pre-parsing <1ms, reduces tokens the LLM processes
// 4. Testable — pure functions with no dependencies

/**
 * Extract the primary ride price from OCR text.
 * Uber format: "$9.43" or "$18.67" — always the main price shown on the offer card.
 * Must exclude "$X.XX/active hr" (hourly estimate) and rating values like "* 4.94".
 *
 * @param {string} text - Raw OCR text
 * @returns {number|null}
 */
export function extractPrice(text) {
  return extractPriceDetailed(text).value;
}

/**
 * Same extraction, plus HOW the winning candidate was written.
 * 2026-08-26 (live incident 2026-08-24, memory/todo intake): the phone's OCR dropped the
 * decimal in "$7.50" and sent "$750"; the parser accepted it and the driver was told
 * ACCEPT at $163/mi. Platform prices are always cents-precise, so a winning candidate
 * with NO cents is evidence in its own right — the rules engine's sanity gate
 * (checkSanity) treats an integer price >= $100 as implausible even when the derived
 * rates happen to land in band.
 *
 * @param {string} text
 * @returns {{ value: number|null, format: 'cents'|'integer'|null }}
 */
export function extractPriceDetailed(text) {
  // 2026-08-17: a live prod screenshot's OCR began with the phone's notification shade —
  // our OWN previous verdict banner ("ACCEPT $0.5/minute…") — and the first "$" won,
  // turning a $6.07 offer into a "$0.06/mi" fast-lane REJECT. Strip our own banner
  // lines first, then skip any dollar figure that is a RATE ("$X/…") or is followed by a
  // miles figure (our notification's "$1.40 6.1mi" shape); prefer 2-decimal amounts
  // (platform prices are always cents-precise) over 1-decimal OCR fragments.
  const cleaned = text.replace(/^.*\b(?:ACCEPT|REJECT|NO DATA)(?: \(FALLBACK\))?:.*$/gim, '');
  const candidates = [...cleaned.matchAll(/\$\s?(\d+(?:\.\d{1,2})?)/g)];
  const isRateOrBanner = (m) => {
    const after = cleaned.substring(m.index + m[0].length, m.index + m[0].length + 15);
    return /^\s*\//.test(after)                       // "$17.34/active hr", "$0.5/minute", "$1.40/mi"
      || /^\s*\d+(?:\.\d+)?\s*mi\b/i.test(after)      // "$1.40 6.1mi" (our own notification)
      || /^\s*per\b/i.test(after);                     // "$1.40 per mile"
  };
  const twoDecimal = candidates.filter((m) => /\.\d{2}$/.test(m[1]) && !isRateOrBanner(m) && parseFloat(m[1]) > 0);
  if (twoDecimal.length) return { value: parseFloat(twoDecimal[0][1]), format: 'cents' };
  for (const m of candidates) {
    if (isRateOrBanner(m)) continue;
    const value = parseFloat(m[1]);
    if (value > 0) return { value, format: m[1].includes('.') ? 'cents' : 'integer' };
  }
  return { value: null, format: null };
}

/**
 * Extract estimated hourly rate from OCR text.
 * Uber format: "$23.58/active hr (est.)" or "$19.69/active hr (est.)"
 *
 * @param {string} text - Raw OCR text
 * @returns {number|null}
 */
export function extractHourlyRate(text) {
  const match = text.match(/\$\s?(\d+\.?\d{0,2})\/active\s*hr/i);
  return match ? parseFloat(match[1]) : null;
}

/**
 * Extract all "X min (Y.Z mi)" patterns from OCR text.
 * Uber shows two of these:
 *   1. Pickup: "8 min (3.2 mi)" — time/distance to reach passenger
 *   2. Ride:   "15 mins (6.8 mi)" — time/distance of the actual trip
 *
 * OCR sometimes drops the space or uses bullet: "• 17 mins (8.4 mi)"
 * Sometimes pickup time is separated: "9\n5 min (2.2 mi)" — the 9 is unrelated map UI
 *
 * @param {string} text - Raw OCR text
 * @returns {Array<{minutes: number|null, miles: number}>}
 */
export function extractTimeDistancePairs(text) {
  // 2026-04-05: SECURITY — input length limit to prevent ReDoS on pathological OCR input
  if (!text || text.length > 5000) return [];
  const pairs = [];
  // Pattern: X min/mins (Y.Z mi) — handles optional bullet, newline noise, plural
  // 2026-04-05: SECURITY — replaced \d+\.?\d* with \d+(?:\.\d+)? to eliminate ReDoS (CodeQL)
  const regex = /(<\s*)?(\d+)\s*min(?:s|utes?)?\s*\((\d+(?:\.\d+)?)\s*mi\)/gi;
  let match;
  while ((match = regex.exec(text)) !== null) {
    pairs.push({
      // Preserve the pair's position without turning "<1 min" into an exact leg.
      minutes: match[1] ? null : parseInt(match[2], 10),
      miles: parseFloat(match[3]),
    });
  }
  return pairs;
}

/** Wait is an estimate distinct from the driver's pickup leg. A displayed
 * "<1" wait budgets one minute. An absent wait adds nothing. */
export function pickupWaitFields(value) {
  if (value == null) return { pickup_wait_minutes: null };
  const match = /^(<\s*1|\d{1,3})(?:\s*min(?:s|utes?)?)?$/i.exec(
    typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '',
  );
  if (!match) return { pickup_wait_minutes: null, pickup_wait_invalid: true };
  return { pickup_wait_minutes: match[1].startsWith('<') ? 1 : Number(match[1]) };
}

function extractPickupWait(text) {
  const label = /\bwait\s+time\s+at\s+pick[\s-]?up\b\s*[:：]?\s*/gi;
  let wait = null;
  for (const m of text.matchAll(label)) {
    // Don't consume the next trip row when the wait itself was unreadable.
    const right = text.slice(m.index + m[0].length, m.index + m[0].length + 50);
    const val = /^(<\s*1|\d{1,3})\s*min(?:s|utes?)?\b(?!\s*\()/i.exec(right)?.[1];
    const observed = pickupWaitFields(val).pickup_wait_minutes;
    if (observed == null || (wait != null && wait !== observed)) {
      return { pickup_wait_minutes: null, pickup_wait_invalid: true };
    }
    wait = observed;
  }
  return { pickup_wait_minutes: wait };
}

/**
 * Extract Uber/Lyft product type from OCR text.
 * 2026-03-29: Returns CANONICAL cased names to prevent DB fragmentation.
 * Examples: "UberX", "UberX Priority", "UberXL", "UberX Exclusive",
 *           "Comfort", "Share", "Lyft", "Lyft XL", "Black", "VIP"
 *
 * @param {string} text - Raw OCR text
 * @returns {string|null}
 */
export function extractProductType(text) {
  // 2026-08-26 (adversarial review): the delivery product is NOT decided here. The word
  // "Delivery" appears in ordinary ride cards (street names — "1200 Delivery Dr" —
  // restaurants, on-screen chrome), and claiming it here routed real UberX/Comfort rides
  // down the delivery lane, skipping the driver's rating/Verified/pickup gates. Delivery
  // is a SHAPE (one "N min (X mi) total" line / a tip line / at most one pair), decided in
  // parseOfferText via isDeliveryCard(); deliveryProduct() names it once the shape agrees.
  const normalized = text.replace(/\n/g, ' ');
  // Keep the longest service label before the short platform/base-product names.
  // In particular XXL and Black SUV must not collapse to UberX or Black: selected
  // services and economic tiers are separate, explicit contracts.
  const labels = normalized.match(/\b(?:Uber\s*(?:X{1,2}L?(?:\s*(?:Priority|Share))?(?:\s*Exclusive)?|Black(?:\s+SUV)?|Comfort(?:\s*Exclusive)?)|Lyft(?:\s+(?:Lux\s+Black(?:\s+(?:XL|SUV))?|Black(?:\s+(?:XL|SUV))?|XL|Lux|Shared|Priority))?|Comfort(?:\s*Exclusive)?|VIP|Black(?:\s+SUV)?|Share|Uber)\b/gi) || [];
  const canonical = labels.map(label => canonicalOfferProduct(
    label.replace(/(X{1,2}L?)(Priority|Exclusive|Share)/i, '$1 $2'),
  )).filter(Boolean);
  return canonical.find(product => product !== 'Uber') || canonical[0] || null;
}

// ═══════════════════════════════════════════════════════════════════════════
// TIER CLASSIFICATION — Maps product types to decision threshold tiers
// 2026-03-29: Three tiers with different $/mi floors and time tolerances.
// Data-driven from 300+ DFW offer_intelligence records.
// ═══════════════════════════════════════════════════════════════════════════

// 2026-07-03 (todo #10): exported so the rules engine can compute which premium
// products remain in the 'premium' tier once a driver enables comfort/xl splits.
export const PREMIUM_PRODUCTS = new Set(PREMIUM_OFFER_PRODUCTS);
const SHARE_PRODUCTS = new Set(['Share', 'Lyft Shared']);

/**
 * Classify a product type into a decision tier.
 *
 * Tiers (from DFW data):
 *   "share"    — Share/Lyft Shared: auto-reject (median $0.69, 0% accept rate)
 *   "standard" — UberX/Exclusive/Priority/Lyft: floor $0.90, tight time limits
 *   "premium"  — Comfort/VIP/Black/XL: floor $1.10, relaxed time limits
 *
 * @param {string|null} productType - Canonical product type from extractProductType()
 * @returns {"share"|"standard"|"premium"|"delivery"}
 */
export function classifyTier(productType) {
  if (!productType) return 'standard';
  if (/^Delivery\b/.test(productType)) return 'delivery'; // 2026-08-26: delivery lane (rules-engine `delivery` block)
  if (SHARE_PRODUCTS.has(productType)) return 'share';
  if (PREMIUM_PRODUCTS.has(productType)) return 'premium';
  return 'standard';
}

/**
 * Extract surge/boost multiplier or bonus from OCR text.
 * Uber formats seen in production:
 *   "$ 4.75" — surge amount (space between $ and amount, separate from main price)
 *   "+$2.40 included for priority pick..." — priority pickup bonus
 *   "+$1.40 included for priority pickup" — priority pickup bonus
 *
 * @param {string} text - Raw OCR text
 * @returns {number|null}
 */
export function extractSurge(text) {
  // Priority pickup bonus: "+$X.XX included for priority"
  const priorityMatch = text.match(/\+\$\s?(\d+\.?\d{0,2})\s*included\s*for\s*priority/i);
  if (priorityMatch) return parseFloat(priorityMatch[1]);

  // Surge amount: "$ X.XX" with space (Uber's surge indicator in OCR)
  // Look for dollar amounts preceded by "* " or isolated "$ " patterns
  // that are NOT the main price and NOT the hourly rate
  const surgePatterns = [
    /\*\s*(\d+\.\d{2})/g,  // "* 4.75" or "*4.84"
    /\$\s+(\d+\.\d{2})/g,  // "$ 4.75" (space between $ and number = surge, not price)
  ];

  for (const pattern of surgePatterns) {
    const matches = [...text.matchAll(pattern)];
    for (const match of matches) {
      const value = parseFloat(match[1]);
      // Surge/rating values are typically 1.00-9.99 range
      // Skip if it looks like a driver rating (4.80-5.00 range)
      if (value >= 4.70 && value <= 5.00) continue;
      // Skip if near "/active hr"
      const after = text.substring(match.index + match[0].length, match.index + match[0].length + 15);
      if (/\/active\s*hr/i.test(after)) continue;
      if (value > 0 && value < 50) return value;
    }
  }

  return null;
}

/**
 * Extract Uber Pro advantage percentage from OCR text.
 * Format: "5% Advantage included" or "• 5% Advantage included"
 *
 * @param {string} text - Raw OCR text
 * @returns {number|null}
 */
export function extractAdvantage(text) {
  // 2026-04-05: SECURITY — input length limit to prevent ReDoS (CodeQL)
  if (!text || text.length > 5000) return null;
  const match = text.match(/(\d+)%\s*Advantage/i);
  return match ? parseInt(match[1], 10) : null;
}

/**
 * Detect platform from OCR text and product type.
 *
 * @param {string} text - Raw OCR text
 * @param {string|null} productType - Extracted product type
 * @returns {string} 'uber' | 'lyft' | 'unknown'
 */
export function detectPlatform(text, productType) {
  if (productType && /uber/i.test(productType)) return 'uber';
  if (productType && /lyft/i.test(productType)) return 'lyft';
  if (/uber/i.test(text)) return 'uber';
  if (/lyft/i.test(text)) return 'lyft';
  return 'unknown';
}

/**
 * Main pre-parser. Extracts all structured data from Uber/Lyft OCR text.
 *
 * @param {string} rawText - Raw OCR text from Siri Shortcuts
 * @returns {Object} PreParsedOffer with extracted fields and confidence level
 */
export function parseOfferText(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    return {
      price: null, hourly_rate: null,
      pickup_minutes: null, pickup_miles: null, pickup_wait_minutes: null,
      ride_minutes: null, ride_miles: null,
      total_miles: null, total_minutes: null,
      per_mile: null, per_minute: null,
      surge: null, product_type: null, advantage_pct: null,
      platform_hint: null, parse_confidence: 'minimal',
      price_format: null, offer_kind: 'ride', tip_included: false,
    };
  }

  const { value: price, format: priceFormat } = extractPriceDetailed(rawText);
  const hourlyRate = extractHourlyRate(rawText);
  const pairs = extractTimeDistancePairs(rawText);
  const productType = extractProductType(rawText);
  const surge = extractSurge(rawText);
  const advantagePct = extractAdvantage(rawText);
  const platformHint = detectPlatform(rawText, productType);

  // 2026-08-26: delivery cards carry ONE "N min (X mi) total" line (restaurant leg +
  // drop leg combined) and no pickup/ride split — see isDeliveryCard(). Their pair is the
  // TOTAL; pickup_* / ride_* stay null and the pickup-vs-trip logic below is skipped.
  const totalPair = extractTotalPair(rawText);
  const tipIncluded = /\bincludes?\s+expected\s+tip\b/i.test(rawText);
  const deliveryLabel = deliveryProduct(rawText);
  const isDelivery = isDeliveryCard(deliveryLabel, pairs, totalPair, tipIncluded);
  // The delivery product name replaces the ride brand ONLY on a confirmed delivery card;
  // a ride card that merely contains the word keeps its own product (or null).
  const effectiveProduct = isDelivery ? deliveryLabel : productType;

  // Disambiguate pickup vs ride from the two time/distance pairs
  // Uber shows pickup first, ride second. If only one pair found, it's ambiguous.
  let pickupMinutes = null, pickupMiles = null;
  let rideMinutes = null, rideMiles = null;
  let deliveryMinutes = null, deliveryMiles = null;

  if (isDelivery) {
    const pair = totalPair || pairs[0] || null;
    deliveryMinutes = pair ? pair.minutes : null;
    deliveryMiles = pair ? pair.miles : null;
  } else if (pairs.length >= 2) {
    // First pair = pickup, second pair = ride
    pickupMinutes = pairs[0].minutes;
    pickupMiles = pairs[0].miles;
    rideMinutes = pairs[1].minutes;
    rideMiles = pairs[1].miles;
  } else if (pairs.length === 1) {
    // Only one pair — could be either. If "Avg. wait time at pickup" appears
    // before it, it's the pickup. Check context.
    // 2026-04-05: SECURITY — replaced \d+\.?\d* with \d+(?:\.\d+)? to eliminate ReDoS (CodeQL)
    const pairIndex = rawText.search(/\d+\s*min(?:s|utes?)?\s*\(\d+(?:\.\d+)?\s*mi\)/i);
    const avgWaitIndex = rawText.search(/Avg\.?\s*wait\s*time/i);
    if (avgWaitIndex !== -1 && avgWaitIndex > pairIndex) {
      // The pair appears before "Avg. wait time" — it's pickup
      pickupMinutes = pairs[0].minutes;
      pickupMiles = pairs[0].miles;
    } else {
      // Ambiguous — treat as ride distance (more useful for $/mi calculation)
      rideMinutes = pairs[0].minutes;
      rideMiles = pairs[0].miles;
    }
  }

  const totalMiles = isDelivery ? deliveryMiles : ((pickupMiles || 0) + (rideMiles || 0) || null);
  const wait = isDelivery ? pickupWaitFields(null) : extractPickupWait(rawText);
  const durationUnknown = !isDelivery && (wait.pickup_wait_invalid || pairs.some(pair => pair.minutes == null)
    || rideMinutes === 0 || rideMiles === 0);
  // A lone leg plus a wait is not a complete time estimate. The model may
  // still supply both legs, so only malformed durations are marked unknown.
  const partialWithWait = pairs.length < 2 && wait.pickup_wait_minutes != null;
  const totalMinutes = isDelivery ? deliveryMinutes : durationUnknown || partialWithWait ? null
    : ((pickupMinutes ?? 0) + (rideMinutes ?? 0) + (wait.pickup_wait_minutes ?? 0) || null);

  // Server-side calculations — deterministic, no LLM math needed
  const perMile = (price && totalMiles && totalMiles > 0)
    ? Math.round((price / totalMiles) * 100) / 100
    : null;
  const perMinute = (price && totalMinutes && totalMinutes > 0)
    ? Math.round((price / totalMinutes) * 100) / 100
    : null;

  // Confidence assessment
  let parseConfidence = 'minimal';
  if (price !== null && isDelivery && deliveryMiles != null && deliveryMinutes != null) {
    parseConfidence = 'full'; // delivery: price + the single total line IS the complete card
  } else if (price !== null && pairs.length >= 2) {
    parseConfidence = 'full';
  } else if (price !== null && pairs.length >= 1) {
    parseConfidence = 'partial';
  } else if (price !== null) {
    parseConfidence = 'partial';
  }

  return {
    price,
    hourly_rate: hourlyRate,
    pickup_minutes: pickupMinutes,
    ...wait,
    ...(durationUnknown ? { duration_unknown: true } : {}),
    pickup_miles: pickupMiles,
    ride_minutes: rideMinutes,
    ride_miles: rideMiles,
    total_miles: totalMiles,
    total_minutes: totalMinutes,
    per_mile: perMile,
    per_minute: perMinute,
    surge,
    product_type: effectiveProduct,
    advantage_pct: advantagePct,
    platform_hint: platformHint,
    parse_confidence: parseConfidence,
    // 2026-08-26 (sanity tripwire + delivery lane)
    price_format: priceFormat,           // 'cents' | 'integer' | null — see extractPriceDetailed
    offer_kind: isDelivery ? 'delivery' : 'ride',
    tip_included: tipIncluded,
  };
}

/**
 * The delivery product string, IF the card carries one. Tolerant of leading OCR glyph junk
 * (the live 2026-08-24 card read "YP Delivery Exclusive" — the fork icon became "YP").
 * Only meaningful together with isDeliveryCard(); never call it as a tier decider.
 * @returns {'Delivery'|'Delivery Exclusive'|null}
 */
export function deliveryProduct(text) {
  const m = String(text ?? '').replace(/\n/g, ' ').match(/\bDelivery\b(\s+Exclusive\b)?/i);
  return m ? (m[1] ? 'Delivery Exclusive' : 'Delivery') : null;
}

/**
 * The delivery card's single "N min (X mi) total" line (restaurant leg + drop leg).
 * @returns {{minutes:number, miles:number}|null}
 */
export function extractTotalPair(text) {
  if (!text || text.length > 5000) return null;
  const m = text.match(/(\d+)\s*min(?:s|utes?)?\s*\((\d+(?:\.\d+)?)\s*mi\)\s*total\b/i);
  return m ? { minutes: parseInt(m[1], 10), miles: parseFloat(m[2]) } : null;
}

/**
 * Delivery card = the "Delivery" chip plus the delivery SHAPE (one total line, or a tip
 * line, or at most one pair). A two-pair ride card that merely contains the word
 * "Delivery" (an address) is NOT a delivery — that shape has pickup + trip legs.
 */
export function isDeliveryCard(deliveryLabel, pairs, totalPair, tipIncluded) {
  if (!deliveryLabel) return false;                 // no "Delivery" chip at all
  if (pairs.length >= 2) return false;              // pickup + trip legs = a RIDE card, always
  return Boolean(totalPair) || tipIncluded || pairs.length <= 1;
}

// ═══════════════════════════════════════════════════════════════════════════
// VOICE FORMATTING — Convert $/mile to spoken English for Siri TTS
// ═══════════════════════════════════════════════════════════════════════════

const ONES = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen',
  'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

/**
 * Convert a number 0-99 to English words.
 * @param {number} n - Integer 0-99
 * @returns {string}
 */
function numberToWords(n) {
  if (n < 0 || n > 99) return String(n);
  if (n < 20) return ONES[n];
  const ten = Math.floor(n / 10);
  const one = n % 10;
  return one === 0 ? TENS[ten] : `${TENS[ten]}-${ONES[one]}`;
}

/**
 * Convert a $/mile value to spoken English for Siri TTS.
 *
 * Examples:
 *   1.57 → "dollar fifty-seven per mile"
 *   0.93 → "ninety-three cents per mile"
 *   2.00 → "two dollars per mile"
 *   1.00 → "one dollar per mile"
 *   0.50 → "fifty cents per mile"
 *   3.10 → "three dollars ten cents per mile"
 *
 * @param {number} perMile - $/mile value
 * @returns {string} Spoken English representation
 */
export function formatPerMileForVoice(perMile) {
  if (perMile == null || isNaN(perMile)) return '';

  const dollars = Math.floor(perMile);
  const cents = Math.round((perMile - dollars) * 100);

  if (dollars === 0 && cents === 0) return 'zero per mile';

  let spoken = '';

  // 2026-08-26: ≥ $100/mi only ever comes from a broken parse (the sanity gate answers
  // NO DATA before this is spoken) — but never let TTS read "163 dollars four".
  if (dollars > 99) {
    return cents > 0
      ? `${dollars} dollars ${numberToWords(cents)} cents per mile`
      : `${dollars} dollars per mile`;
  }

  if (dollars > 0 && cents > 0) {
    if (dollars === 1) {
      spoken = `dollar ${numberToWords(cents)}`;
    } else {
      spoken = `${numberToWords(dollars)} dollars ${numberToWords(cents)}`;
    }
  } else if (dollars > 0) {
    spoken = dollars === 1 ? 'one dollar' : `${numberToWords(dollars)} dollars`;
  } else {
    spoken = `${numberToWords(cents)} cents`;
  }

  return `${spoken} per mile`;
}
