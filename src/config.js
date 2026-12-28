import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..');

/**
 * Minimal, dependency-free `.env` parser.
 * Loads values into `process.env` only when not already set externally,
 * so explicit shell/deployment environment variables take precedence.
 */
export function loadEnvFile(envPath = path.join(ROOT_DIR, '.env')) {
  if (!fs.existsSync(envPath)) return false;

  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;

    const key = line.slice(0, eqIndex).trim();
    if (!/^[A-Z0-9_]+$/i.test(key)) continue;

    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      const commentIdx = value.indexOf(' #');
      if (commentIdx >= 0) value = value.slice(0, commentIdx).trim();
    }

    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
  return true;
}

function parseIntClamped(val, fallback, min, max) {
  const n = Number.parseInt(val, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeUrl(url, fallback) {
  const raw = (url || fallback).trim().replace(/\/+$/, '');
  return raw;
}

function cleanSecret(val) {
  return typeof val === 'string' ? val.trim() : '';
}

export function createConfig(env = process.env) {
  const openaiApiMode =
    env.OPENAI_API_MODE === 'chat_completions' ? 'chat_completions' : 'responses';

  const anthropicVersion = (env.ANTHROPIC_VERSION || '2026-10-21').trim();

  const dataDirRaw = env.DATA_DIR || './data';
  const dataDir = path.isAbsolute(dataDirRaw)
    ? dataDirRaw
    : path.resolve(ROOT_DIR, dataDirRaw);

  return {
    port: parseIntClamped(env.PORT, 3000, 0, 65535),
    host: (env.HOST || '0.0.0.0').trim(),
    adminToken: cleanSecret(env.ADMIN_TOKEN),
    dataDir,
    limits: {
      defaultRounds: parseIntClamped(env.DEFAULT_ROUNDS, 3, 1, 10),
      maxRounds: parseIntClamped(env.MAX_ROUNDS, 10, 1, 20),
      defaultMaxOutputTokens: parseIntClamped(env.DEFAULT_MAX_OUTPUT_TOKENS, 700, 128, 4096),
      maxOutputTokensLimit: parseIntClamped(env.MAX_OUTPUT_TOKENS_LIMIT, 2500, 256, 8192),
      requestTimeoutMs: parseIntClamped(env.REQUEST_TIMEOUT_MS, 60000, 1000, 180000),
      maxRetries: parseIntClamped(env.MAX_RETRIES, 1, 0, 3),
      turnDelayMs: parseIntClamped(env.TURN_DELAY_MS, 600, 0, 10000),
      maxDailyRequests: parseIntClamped(env.MAX_DAILY_REQUESTS, 150, 1, 10000),
      maxDailyTokens: parseIntClamped(env.MAX_DAILY_TOKENS, 250000, 1000, 50000000),
      rateLimitPerMin: parseIntClamped(env.RATE_LIMIT_PER_MIN, 30, 5, 300),
      maxTopicLength: 600,
      maxContextLength: 2000,
      maxHistoryCharsPerCall: 24000
    },
    providers: {
      chatgpt: {
        id: 'chatgpt',
        name: 'ChatGPT',
        vendor: 'OpenAI',
        apiKey: cleanSecret(env.OPENAI_API_KEY),
        model: (env.OPENAI_MODEL || 'gpt-5.4-mini').trim(),
        apiMode: openaiApiMode,
        baseUrl: normalizeUrl(env.OPENAI_BASE_URL, 'https://api.openai.com/v1'),
        envVar: 'OPENAI_API_KEY'
      },
      gemini: {
        id: 'gemini',
        name: 'Gemini',
        vendor: 'Google',
        apiKey: cleanSecret(env.GEMINI_API_KEY),
        model: (env.GEMINI_MODEL || 'gemini-3.8-flash').trim(),
        baseUrl: normalizeUrl(
          env.GEMINI_BASE_URL,
          'https://generativelanguage.googleapis.com/v1beta'
        ),
        envVar: 'GEMINI_API_KEY'
      },
      claude: {
        id: 'claude',
        name: 'Claude',
        vendor: 'Anthropic',
        apiKey: cleanSecret(env.ANTHROPIC_API_KEY),
        model: (env.ANTHROPIC_MODEL || 'claude-sonnet-5-5').trim(),
        apiVersion: anthropicVersion,
        baseUrl: normalizeUrl(env.ANTHROPIC_BASE_URL, 'https://api.anthropic.com/v1'),
        envVar: 'ANTHROPIC_API_KEY'
      }
    }
  };
}

/**
 * Produces strictly non-sensitive provider metadata safe for frontend responses.
 * Never returns API keys, key fragments, lengths, or internal base URLs.
 */
export function getPublicConfig(config) {
  const providerSummary = Object.values(config.providers).map((p) => ({
    id: p.id,
    name: p.name,
    vendor: p.vendor,
    model: p.model,
    envVar: p.envVar,
    configured: Boolean(p.apiKey),
    apiMode: p.apiMode || undefined,
    apiVersion: p.apiVersion || undefined
  }));

  return {
    adminAuthRequired: Boolean(config.adminToken),
    providers: providerSummary,
    limits: {
      defaultRounds: config.limits.defaultRounds,
      maxRounds: config.limits.maxRounds,
      defaultMaxOutputTokens: config.limits.defaultMaxOutputTokens,
      maxOutputTokensLimit: config.limits.maxOutputTokensLimit,
      requestTimeoutMs: config.limits.requestTimeoutMs,
      maxDailyRequests: config.limits.maxDailyRequests,
      maxDailyTokens: config.limits.maxDailyTokens,
      rateLimitPerMin: config.limits.rateLimitPerMin,
      maxTopicLength: config.limits.maxTopicLength,
      maxContextLength: config.limits.maxContextLength
    },
    rotationOrder: ['chatgpt', 'gemini', 'claude']
  };
}

export function getSecretValues(config) {
  const secrets = [];
  if (config.adminToken) secrets.push(config.adminToken);
  for (const p of Object.values(config.providers)) {
    if (p.apiKey) secrets.push(p.apiKey);
  }
  return secrets;
}
