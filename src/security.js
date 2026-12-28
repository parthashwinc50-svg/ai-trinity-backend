import crypto from 'node:crypto';

/**
 * Redacts configured secrets and common API key patterns from any error string or log.
 */
export function redactSecrets(input, knownSecrets = []) {
  let text = typeof input === 'string' ? input : String(input ?? '');

  for (const secret of knownSecrets) {
    if (secret && secret.length >= 6) {
      text = text.split(secret).join('[REDACTED]');
    }
  }

  // Fallback pattern scrubbing for accidental key echoes from upstream APIs
  text = text
    .replace(/\bsk-ant-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_ANTHROPIC_KEY]')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_OPENAI_KEY]')
    .replace(/\bAIza[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_GOOGLE_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{16,}/gi, 'Bearer [REDACTED]');

  return text;
}

/**
 * Constant-time token comparison to protect optional ADMIN_TOKEN verification.
 */
export function safeTokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Extracts bearer or X-Admin-Token header from an incoming HTTP request.
 */
export function extractAdminToken(req) {
  const headerToken = req.headers['x-admin-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}

/**
 * Sliding-window in-memory rate limiter keyed by client IP.
 */
export function createRateLimiter({ maxRequests = 30, windowMs = 60_000 } = {}) {
  const buckets = new Map();

  // Opportunistic cleanup so memory stays bounded
  function prune(now) {
    if (buckets.size < 200) return;
    for (const [key, timestamps] of buckets) {
      const fresh = timestamps.filter((t) => now - t < windowMs);
      if (fresh.length === 0) buckets.delete(key);
      else buckets.set(key, fresh);
    }
  }

  return {
    check(key) {
      const now = Date.now();
      prune(now);
      const timestamps = (buckets.get(key) || []).filter((t) => now - t < windowMs);
      if (timestamps.length >= maxRequests) {
        const retryAfterSec = Math.max(
          1,
          Math.ceil((timestamps[0] + windowMs - now) / 1000)
        );
        return { allowed: false, retryAfterSec, remaining: 0 };
      }
      timestamps.push(now);
      buckets.set(key, timestamps);
      return {
        allowed: true,
        retryAfterSec: 0,
        remaining: Math.max(0, maxRequests - timestamps.length)
      };
    }
  };
}

/**
 * Standard defensive HTTP response headers.
 */
export function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com data:",
      "img-src 'self' data:",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'"
    ].join('; ')
  );
}

/**
 * Validates conversation IDs against path traversal or unexpected characters.
 */
export function isValidId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{6,64}$/.test(id);
}

const VALID_MODES = new Set([
  'critical_debate',
  'socratic_inquiry',
  'strategic_council',
  'red_team'
]);

const VALID_SUMMARY_AGENTS = new Set(['auto', 'chatgpt', 'gemini', 'claude']);

export function validateCreateConversation(body, limits) {
  if (!body || typeof body !== 'object') {
    return { error: 'Request body must be a JSON object.' };
  }

  const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
  if (topic.length < 4) {
    return { error: 'Please enter a debate topic (at least 4 characters).' };
  }
  if (topic.length > limits.maxTopicLength) {
    return { error: `Topic must be ${limits.maxTopicLength} characters or fewer.` };
  }

  const context = typeof body.context === 'string' ? body.context.trim() : '';
  if (context.length > limits.maxContextLength) {
    return { error: `Additional context must be ${limits.maxContextLength} characters or fewer.` };
  }

  const rawRounds = body.rounds ?? limits.defaultRounds;
  const rounds = Number.parseInt(rawRounds, 10);
  if (Number.isNaN(rounds) || rounds < 1 || rounds > limits.maxRounds) {
    return { error: `Rounds must be a number between 1 and ${limits.maxRounds}.` };
  }

  const rawMaxTokens = body.maxOutputTokens ?? limits.defaultMaxOutputTokens;
  const maxOutputTokens = Number.parseInt(rawMaxTokens, 10);
  if (
    Number.isNaN(maxOutputTokens) ||
    maxOutputTokens < 128 ||
    maxOutputTokens > limits.maxOutputTokensLimit
  ) {
    return {
      error: `Max output tokens must be between 128 and ${limits.maxOutputTokensLimit}.`
    };
  }

  const mode = VALID_MODES.has(body.mode) ? body.mode : 'critical_debate';
  const summaryAgent = VALID_SUMMARY_AGENTS.has(body.summaryAgent)
    ? body.summaryAgent
    : 'auto';

  const autoSummarize = body.autoSummarize !== false;

  return {
    value: {
      topic,
      context,
      rounds,
      maxOutputTokens,
      mode,
      summaryAgent,
      autoSummarize
    }
  };
}
