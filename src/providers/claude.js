import {
  ProviderError,
  classifyHttpError,
  extractErrorMessage,
  parseRetryAfterMs
} from './errors.js';

function usesBearerAuth(apiVersion) {
  return typeof apiVersion === 'string' && apiVersion >= '2026-10-21';
}

function extractClaudeText(payload) {
  if (!Array.isArray(payload?.content)) return '';
  return payload.content
    .filter((block) => block?.type === 'text' && typeof block?.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

export async function callClaude({
  providerConfig,
  systemPrompt,
  userPrompt,
  maxOutputTokens,
  signal,
  fetchImpl = fetch
}) {
  if (!providerConfig.apiKey) {
    throw new ProviderError(
      'Anthropic API key is not configured on the server. Set ANTHROPIC_API_KEY in .env and restart.',
      { code: 'KEY_MISSING', providerId: 'claude', retryable: false }
    );
  }

  const apiVersion = providerConfig.apiVersion || '2026-10-21';
  const endpoint = `${providerConfig.baseUrl}/messages`;

  const headers = {
    'Content-Type': 'application/json',
    'anthropic-version': apiVersion
  };

  if (usesBearerAuth(apiVersion)) {
    headers.Authorization = `Bearer ${providerConfig.apiKey}`;
  } else {
    headers['x-api-key'] = providerConfig.apiKey;
  }

  // Note: Omit temperature/top_p/top_k for compatibility with API version 2026-10-21
  // and newer Claude models that reject explicit sampling parameters with HTTP 400.
  const body = {
    model: providerConfig.model,
    max_tokens: maxOutputTokens,
    system: systemPrompt,
    messages: [{ role: 'user', content: userPrompt }]
  };

  const startedAt = Date.now();
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal
  });

  const rawText = await response.text();
  let payload = null;
  try {
    payload = rawText ? JSON.parse(rawText) : null;
  } catch {
    payload = rawText;
  }

  if (!response.ok) {
    const err = classifyHttpError(
      'Claude (Anthropic)',
      'claude',
      response.status,
      extractErrorMessage(payload, response.statusText)
    );
    err.retryAfterMs = parseRetryAfterMs(response.headers);
    throw err;
  }

  const text = extractClaudeText(payload);
  if (!text) {
    const stopReason = payload?.stop_reason ? ` Stop reason: ${payload.stop_reason}.` : '';
    throw new ProviderError(`Claude (Anthropic) returned an empty text response.${stopReason}`, {
      code: 'EMPTY_RESPONSE',
      providerId: 'claude',
      retryable: false
    });
  }

  const inputTokens = payload?.usage?.input_tokens ?? 0;
  const outputTokens = payload?.usage?.output_tokens ?? 0;

  return {
    text,
    model: payload?.model || providerConfig.model,
    usage: {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens
    },
    latencyMs: Date.now() - startedAt
  };
}
