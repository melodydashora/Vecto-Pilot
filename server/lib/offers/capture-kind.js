// Reject wrong screens before vision or the OCR decision path can combine
// prices, ratings and routes from unrelated offers. null means continue.
const SHORTCUT_SOURCES = new Set(['siri_shortcut', 'siri_vision', 'siri_text']);
const GALLERY = /^[ \t+]*(?:add \d+ photos?|\d+ (?:photos?|items?) selected|select photos|photo library|camera roll)[ \t]*$/im;
const PICKER_CONTEXT = /\b(?:library attachments?|photo picker|add \d+ photos?|select photos|camera roll)\b/i;
const NON_OFFER = /\b(?:trip is no longer available|driving time available|offline time remaining|set a minimum rider rating|you['’]re offline)\b/i;

export async function classifyOfferCapture({ text, buffer, source, preParsed }) {
  const ocr = typeof text === 'string' ? text.slice(0, 8192).trim() : '';
  if (source === 'carplay') return 'carplay';
  // Sparse OCR on a thumbnail grid may lose the picker button and every
  // product name, but still join several prices with one thumbnail's route.
  if (GALLERY.test(ocr) || (PICKER_CONTEXT.test(ocr) && (ocr.match(/\$\s*\d/g) || []).length > 1)) {
    return 'gallery';
  }

  // Count actual card elements, not prices in notifications or surge bonuses.
  // "UberX Share" is ONE label. "Match" and "Accept" both end phone cards.
  const buttons = ocr.match(/^[ \t]*(?:match|accept)[ \t]*$/gim) || [];
  const waits = ocr.match(/\bavg\.?\s+wait time at pickup\b/gi) || [];
  const headers = ocr.match(/\b(?:uber\s*x(?:\s+(?:share|priority))?|comfort|lyft)(?:\s+exclusive)?\s+\$\s*\d/gi) || [];
  if (buttons.length > 1 || waits.length > 1 || headers.length > 1) {
    return 'ambiguous_capture';
  }

  const phoneCard = buttons.length || waits.length || preParsed?.offer_kind === 'delivery';
  if (!phoneCard && preParsed?.parse_confidence !== 'full') {
    const shortcutEditor = /\b(?:take screenshot|show notification)\b/i.test(ocr)
      && /\b(?:latest photos|current location|as response)\b/i.test(ocr);
    if (shortcutEditor || NON_OFFER.test(ocr) || (/\bnet fare\b/i.test(ocr) && /\btotal earnings\b/i.test(ocr))) {
      return 'not_offer';
    }
    if (/^carplay$/im.test(ocr)) return 'carplay';
  }

  // A compact CarPlay banner can still contain a fare and two leg times.
  // Restrict the shape heuristic to Siri captures without phone card evidence.
  if (phoneCard || !SHORTCUT_SOURCES.has(source) || !buffer?.length) return null;
  return (await imageShape(buffer))?.ratio >= 1.3 ? 'carplay' : null;
}

// The phone and CarPlay captures from the same trigger can arrive in either
// order. Never fall back to "first", "latest" or a frame from another trigger.
async function imageShape(buffer) {
  try {
    const { default: sharp } = await import('sharp');
    const meta = await sharp(buffer).metadata();
    const { width, height } = meta.autoOrient ?? meta;
    if (!height || !width || !['jpeg', 'png', 'webp'].includes(meta.format)) return null;
    return { ratio: width / height, mimeType: `image/${meta.format}` };
  } catch {
    return null;
  }
}

export async function selectPhoneCapture(buffers, source) {
  if (!SHORTCUT_SOURCES.has(source) || buffers.length !== 2) return null;
  const shapes = await Promise.all(buffers.map(imageShape));
  const phone = shapes.findIndex(shape => shape?.ratio < 1);
  if (phone < 0 || !(shapes[1 - phone]?.ratio >= 1.3)) return null;
  return { buffer: buffers[phone], mimeType: shapes[phone].mimeType };
}
