// Include response parsing and settle even if the transport ignores cancellation.
export async function withRequestDeadline<T>(
  signal: AbortSignal, milliseconds: number, message: string, request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let rejectPending!: (reason: Error) => void;
  const pending = new Promise<never>((_resolve, reject) => { rejectPending = reject; });
  const stop = (error: Error) => { rejectPending(error); controller.abort(); };
  const aborted = () => stop(new DOMException('Aborted', 'AbortError'));
  const timer = setTimeout(() => stop(new Error(message)), milliseconds);
  signal.addEventListener('abort', aborted, { once: true });
  try {
    if (signal.aborted) { aborted(); return await pending; }
    return await Promise.race([request(controller.signal), pending]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', aborted);
  }
}
