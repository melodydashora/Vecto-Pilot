// /api/chat accepts 10 MiB of JSON, including UTF-8 text and base64 files.
// The current question always travels intact. A refreshed answer also needs
// the question and its files in the final two history entries.
export function coachRequestBody(
  request: Record<string, unknown>,
  history: ReadonlyArray<{ role: string }>,
  requiredTail = 0,
): string | null {
  const encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;
  const bytes = (json: string) => encoder ? encoder.encode(json).byteLength : new Blob([json]).size;
  let remaining = 10 * 1024 * 1024 - bytes(JSON.stringify({ ...request, threadHistory: [] }));
  if (remaining < 0) return null;
  let start = history.length;
  while (start > 0) {
    const turn = JSON.stringify(history[start - 1]);
    // Each UTF-16 code unit costs at least one UTF-8 byte. Skip allocating
    // a second large buffer for an older upload that already cannot fit.
    if (turn.length > remaining) break;
    const size = bytes(turn) + (start < history.length ? 1 : 0);
    if (size > remaining) break;
    remaining -= size;
    start--;
  }
  if (start > 0 && history[start]?.role === 'assistant') start++;
  if (history.length - start < requiredTail) return null;
  return JSON.stringify({ ...request, threadHistory: history.slice(start) });
}
