import {
  ProviderError,
  classifyHttpError,
  extractErrorMessage,
  parseRetryAfterMs
} from './errors.js';

function extractGeminiText(payload) {
  const candidate = payload?.candidates?.[0];
  if (!candidate) return { text: '', blockReason: payload?.promptFeedback?.blockReason || null };

  const parts = candidate?.content?.parts;
  if (!Array.isArray(parts)) {
    return {
      text: '',
      finishReason: candidate?.finishReason || null,
      blockReason: payload?.promptFeedback?.blockReason || null
    };
  }

  const text = parts
    .filter((part) => !part?.thought && typeof part?.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();

  return {
    text,
    finishReason: candidate?.finishReason || null,
    blockReason: payload?.promptFeedback?.blockReason || null
  };
}

export async function callGemini({
  providerConfig,
  systemPrompt,
  userPrompt,
  maxOutputTokens,
  signal,
  fetchImpl = fetch
}) {
  if (!providerConfig.apiKey) {
    throw new ProviderError(
      'Gemini API key is not configured on the server. Set GEMINI_API_KEY in .env and restart.',
      { code: 'KEY_MISSING', providerId: 'gemini', retryable: false }
    );
  }

  // Send key via header rather than query string so it never appears in URL logs.
  const endpoint = `${providerConfig.baseUrl}/models/${encodeURIComponent(providerConfig.model)}:generateContent`;

  const body = {
    systemInstruction: {
      parts: [{ text: systemPrompt }]
    },
    contents: [
      {
        role: 'user',
        parts: [{ text: userPrompt }]
      }
    ],
    generationConfig: {
      maxOutputTokens
    }
  };

  const startedAt = Date.now();
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': providerConfig.apiKey
    },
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
      'Gemini (Google)',
      'gemini',
      response.status,
      extractErrorMessage(payload, response.statusText)
    );
    err.retryAfterMs = parseRetryAfterMs(response.headers);
    throw err;
  }

  const { text, finishReason, blockReason } = extractGeminiText(payload);
  if (!text) {
    const reason = blockReason
      ? `Prompt blocked (${blockReason}).`
      : finishReason
        ? `Generation stopped (${finishReason}).`
        : 'No text candidate returned.';
    throw new ProviderError(`Gemini (Google) returned an empty response. ${reason}`, {
      code: 'EMPTY_RESPONSE',
      providerId: 'gemini',
      retryable: false
    });
  }

  const inputTokens = payload?.usageMetadata?.promptTokenCount ?? 0;
  const outputTokens = payload?.usageMetadata?.candidatesTokenCount ?? 0;
  const totalTokens = payload?.usageMetadata?.totalTokenCount ?? inputTokens + outputTokens;

  return {
    text,
    model: payload?.modelVersion || providerConfig.model,
    usage: { inputTokens, outputTokens, totalTokens },
    latencyMs: Date.now() - startedAt
  };
}
