import { redactSecrets } from '../security.js';
import { getSecretValues } from '../config.js';
import { ProviderError } from './errors.js';
import { callOpenAI } from './openai.js';
import { callGemini } from './gemini.js';
import { callClaude } from './claude.js';

const ADAPTERS = {
  chatgpt: callOpenAI,
  gemini: callGemini,
  claude: callClaude
};

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function combineSignals(timeoutMs, externalSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new ProviderError('Request timed out.', { code: 'TIMEOUT', retryable: true }));
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort(externalSignal.reason || new DOMException('Aborted', 'AbortError'));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  };
}

/**
 * Invokes a configured provider with timeout, limited retry on transient errors,
 * abort support (for immediate Pause/Stop), and strict secret redaction.
 */
export async function invokeProvider({
  config,
  providerId,
  systemPrompt,
  userPrompt,
  maxOutputTokens,
  signal,
  fetchImpl = fetch
}) {
  const adapter = ADAPTERS[providerId];
  const providerConfig = config.providers[providerId];
  if (!adapter || !providerConfig) {
    throw new ProviderError(`Unknown provider: ${providerId}`, { code: 'UNKNOWN_PROVIDER', providerId });
  }

  const knownSecrets = getSecretValues(config);
  const maxRetries = config.limits.maxRetries;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const combined = combineSignals(config.limits.requestTimeoutMs, signal);
    try {
      const result = await adapter({
        providerConfig,
        systemPrompt,
        userPrompt,
        maxOutputTokens,
        signal: combined.signal,
        fetchImpl
      });
      return result;
    } catch (err) {
      // Immediate stop/pause cancellation bubbles up cleanly
      if (signal?.aborted) {
        const abortErr = new ProviderError('Turn cancelled by admin control.', {
          code: 'ABORTED',
          providerId,
          retryable: false
        });
        throw abortErr;
      }

      if (combined.signal.aborted && combined.signal.reason?.code === 'TIMEOUT') {
        const timeoutErr = new ProviderError(
          `${providerConfig.name} (${providerConfig.vendor}) timed out after ${Math.round(
            config.limits.requestTimeoutMs / 1000
          )}s.`,
          { code: 'TIMEOUT', providerId, retryable: true }
        );
        if (attempt < maxRetries) {
          await sleep(1000 * (attempt + 1), signal);
          continue;
        }
        throw timeoutErr;
      }

      const isRetryable =
        err instanceof ProviderError
          ? err.retryable
          : err?.name === 'TypeError'; // network failure from fetch

      if (isRetryable && attempt < maxRetries) {
        const delayMs = err?.retryAfterMs ?? 1200 * (attempt + 1);
        await sleep(delayMs, signal);
        continue;
      }

      if (err instanceof ProviderError) {
        err.message = redactSecrets(err.message, knownSecrets);
        throw err;
      }

      const safeMessage = redactSecrets(err?.message || 'Unexpected network error', knownSecrets);
      throw new ProviderError(
        `Failed to reach ${providerConfig.name} (${providerConfig.vendor}): ${safeMessage}`,
        { code: 'NETWORK_ERROR', providerId, retryable: false }
      );
    } finally {
      combined.cleanup();
    }
  }
}
