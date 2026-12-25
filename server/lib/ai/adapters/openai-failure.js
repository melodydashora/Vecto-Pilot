// OpenAI can accept a request and then fail inside a 200 Responses stream.
// Only these coarse reasons can reach logs. Never copy a provider's free text,
// request, headers, key or account details into a receipt.
export function openAIFailureReason(payload, status) {
  const error = payload?.response?.error ?? payload?.error ?? payload;
  const codes = [error?.code, error?.type, payload?.code];
  if (codes.some(code => ['insufficient_quota', 'billing_hard_limit_reached'].includes(code))) return 'insufficient_quota';
  if (status === 401 || status === 403 || codes.includes('invalid_api_key')) return 'access_denied';
  if (codes.includes('model_not_found')) return 'model_unavailable';
  if (status === 429 || codes.some(code => ['rate_limit_exceeded', 'rate_limit_error'].includes(code))) return 'rate_limited';
  if (payload?.type === 'response.incomplete') return 'incomplete';
  return 'provider_failed';
}

export async function openAIHttpFailure(response) {
  let payload;
  try { payload = await response.json(); } catch { /* upstream may return HTML or no body */ }
  return openAIFailureReason(payload, response.status);
}

export class CoachProviderError extends Error {
  constructor(reason, status) {
    super((status ? `Coach provider returned HTTP ${status}` : 'Coach provider could not complete the response') +
      '. No requested changes were applied.');
    this.name = 'CoachProviderError';
    this.reason = reason;
  }
}
