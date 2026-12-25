// client/src/utils/coach/linkify.tsx
// Only links and simple bold text become React elements. Other markup stays
// escaped, and a website cannot acquire a Directions label.

import React from 'react';
import { navigationLinkKind } from '@shared/navigation-links.js';

// A model may put a URL or a Markdown link in backticks. Neither delimiter
// belongs in the destination or the visible label.
const LINK_RE = /`?(?:\[([^\]\n]+)\]\(`?(https?:\/\/[^\s<>"')\]`]+)`?\)|(https?:\/\/[^\s<>"')\]`]+))`?/g;
// Trailing sentence punctuation that shouldn't be swallowed into the URL.
const TRAILING_PUNCT = /[.,;:!?)]+$/;
const NAVIGATION_LABEL = /^(?:get\s+)?(?:directions?|navigation|navigate|driving|drive|route)(?:\s|$)/i;
const DIRECTIONS_HEADING = /\*\*Directions:\*\*\s*$/i;

function formatText(text: string, offset: number) {
  return text.split(/\*\*([^*\n]+)\*\*/g).map((piece, i) =>
    i % 2 ? <strong key={`bold-${offset}-${i}`}>{piece}</strong> : piece);
}

export function linkifyText(message: string): React.ReactNode[] {
  // A copied or saved reply can contain only a broken label. Never infer a
  // route from the venue name or other text that happens to follow it.
  const text = message.replace(/^\*\*Directions:\*\*[ \t]*\r?\n[ \t]*`Directions`?[ \t]*$/gim, 'Directions link unavailable.');
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(LINK_RE)) {
    const rawUrl = match[2] ?? match[3];
    const trailing = match[2] ? '' : rawUrl.match(TRAILING_PUNCT)?.[0] ?? '';
    const url = trailing ? rawUrl.slice(0, -trailing.length) : rawUrl;
    const kind = navigationLinkKind(url);
    let preceding = text.slice(cursor, match.index);
    const hasHeading = DIRECTIONS_HEADING.test(preceding);
    if (hasHeading) preceding = preceding.replace(DIRECTIONS_HEADING, '');
    // Correct an old plain-text "Navigate: <website>" without inventing a route.
    if (kind !== 'directions') preceding = preceding.replace(
      /\b(?:Directions?|Navigation|Navigate)(?:\s+link)?\s*:\s*$/i,
      kind === 'map' ? 'Map: ' : 'Website: ',
    );
    parts.push(...formatText(preceding, cursor));
    const suppliedLabel = match[1]?.trim().replace(/^\*\*(.+)\*\*$/, '$1') || (hasHeading ? 'Directions' : undefined);
    const label = kind === 'directions' ? (suppliedLabel && !NAVIGATION_LABEL.test(suppliedLabel)
      ? `Directions — ${suppliedLabel}` : suppliedLabel || 'Directions')
      : suppliedLabel && NAVIGATION_LABEL.test(suppliedLabel)
        ? kind === 'map' ? 'Map' : 'Website'
        : suppliedLabel || url;
    parts.push(
      <React.Fragment key={match.index}>
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="underline decoration-dotted underline-offset-2 break-all text-blue-600 dark:text-blue-400"
        >
          {label}
        </a>
        {trailing}
      </React.Fragment>
    );
    cursor = match.index! + match[0].length;
  }
  parts.push(...formatText(text.slice(cursor), cursor));
  return parts;
}
