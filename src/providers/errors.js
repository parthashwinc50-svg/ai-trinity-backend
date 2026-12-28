export class ProviderError extends Error {
  constructor(message, { code = 'PROVIDER_ERROR', status = null, retryable = false, providerId = null } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.providerId = providerId;
  }
}

export function extractErrorMessage(payload, fallback) {
  if (!payload) return fallback;
  if (typeof payload === 'string') return payload.slice(0, 400);
  const msg =
    payload.error?.message ||
    payload.message ||
    (Array.isArray(payload.errors) ? payload.errors[0]?.message : null);
  return typeof msg === 'string' && msg.trim() ? msg.trim().slice(0, 400) : fallback;
}

export function classifyHttpError(providerName, providerId, status, rawMessage) {
  const detail = rawMessage ? ` — ${rawMessage}` : '';

  if (status === 401) {
    return new ProviderError(
      `${providerName} rejected the API key (HTTP 401 Unauthorized)${detail}. Verify the server-side key in your .env file.`,
      { code: 'AUTH_INVALID', status, retryable: false, providerId }
    );
  }
  if (status === 403) {
    return new ProviderError(
      `${providerName} denied access (HTTP 403 Forbidden)${detail}. Check key permissions, billing, or model access.`,
      { code: 'ACCESS_DENIED', status, retryable: false, providerId }
    );
  }
  if (status === 404) {
    return new ProviderError(
      `${providerName} model or endpoint was not found (HTTP 404)${detail}. Check the configured model ID in .env.`,
      { code: 'MODEL_NOT_FOUND', status, retryable: false, providerId }
    );
  }
  if (status === 429) {
    return new ProviderError(
      `${providerName} rate limit or quota exceeded (HTTP 429)${detail}. Wait briefly or check your provider quota.`,
      { code: 'RATE_LIMITED', status, retryable: true, providerId }
    );
  }
  if (status >= 500) {
    return new ProviderError(
      `${providerName} experienced a temporary server error (HTTP ${status})${detail}.`,
      { code: 'UPSTREAM_5XX', status, retryable: true, providerId }
    );
  }
  return new ProviderError(
    `${providerName} returned HTTP ${status}${detail}.`,
    { code: 'HTTP_ERROR', status, retryable: false, providerId }
  );
}

export function parseRetryAfterMs(headers) {
  const val = headers?.get?.('retry-after');
  if (!val) return null;
  const seconds = Number(val);
  if (!Number.isNaN(seconds) && seconds >= 0 && seconds <= 10) {
    return seconds * 1000;
  }
  return null;
}
