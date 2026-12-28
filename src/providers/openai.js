import {
  ProviderError,
  classifyHttpError,
  extractErrorMessage,
  parseRetryAfterMs
} from './errors.js';

function extractResponsesText(data) {
  if (typeof data?.output_text === 'string' && data.output_text.trim()) {
    return data.output_text.trim();
  }
  const chunks = [];
  if (Array.isArray(data?.output)) {
    for (const item of data.output) {
      if (!Array.isArray(item?.content)) continue;
      for (const part of item.content) {
        if ((part?.type === 'output_text' || part?.type === 'text') && typeof part.text === 'string') {
          chunks.push(part.text);
        }
      }
    }
  }
  return chunks.join('\n').trim();
}

function extractChatCompletionsText(data) {
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .join('\n')
      .trim();
  }
  return '';
}

export async function callOpenAI({
  providerConfig,
  systemPrompt,
  userPrompt,
  maxOutputTokens,
  signal,
  fetchImpl = fetch
}) {
  if (!providerConfig.apiKey) {
    throw new ProviderError(
      'OpenAI API key is not configured on the server. Set OPENAI_API_KEY in .env and restart.',
      { code: 'KEY_MISSING', providerId: 'chatgpt', retryable: false }
    );
  }

  const useChatCompletions = providerConfig.apiMode === 'chat_completions';
  const endpoint = useChatCompletions
    ? `${providerConfig.baseUrl}/chat/completions`
    : `${providerConfig.baseUrl}/responses`;

  const body = useChatCompletions
    ? {
        model: providerConfig.model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        max_completion_tokens: maxOutputTokens
      }
    : {
        model: providerConfig.model,
        instructions: systemPrompt,
        input: [{ role: 'user', content: userPrompt }],
        max_output_tokens: maxOutputTokens,
        store: false
      };

  const startedAt = Date.now();
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${providerConfig.apiKey}`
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
      'ChatGPT (OpenAI)',
      'chatgpt',
      response.status,
      extractErrorMessage(payload, response.statusText)
    );
    err.retryAfterMs = parseRetryAfterMs(response.headers);
    throw err;
  }

  const text = useChatCompletions
    ? extractChatCompletionsText(payload)
    : extractResponsesText(payload);

  if (!text) {
    throw new ProviderError(
      'ChatGPT (OpenAI) returned an empty text response.',
      { code: 'EMPTY_RESPONSE', providerId: 'chatgpt', retryable: false }
    );
  }

  const inputTokens = useChatCompletions
    ? payload?.usage?.prompt_tokens ?? 0
    : payload?.usage?.input_tokens ?? 0;
  const outputTokens = useChatCompletions
    ? payload?.usage?.completion_tokens ?? 0
    : payload?.usage?.output_tokens ?? 0;

  return {
    text,
    model: payload?.model || providerConfig.model,
    usage: {
      inputTokens,
      outputTokens,
      totalTokens: payload?.usage?.total_tokens ?? inputTokens + outputTokens
    },
    latencyMs: Date.now() - startedAt
  };
}
