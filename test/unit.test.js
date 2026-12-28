import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createConfig, getPublicConfig } from '../src/config.js';
import { redactSecrets, createRateLimiter, isValidId, validateCreateConversation } from '../src/security.js';
import { buildAgentPrompt, formatTranscript } from '../src/prompts.js';
import { callOpenAI } from '../src/providers/openai.js';
import { callGemini } from '../src/providers/gemini.js';
import { callClaude } from '../src/providers/claude.js';
import { ConversationStore } from '../src/store.js';

test('getPublicConfig never exposes API keys or adminToken', () => {
  const cfg = createConfig({
    OPENAI_API_KEY: 'sk-test-openai-secret-123456',
    GEMINI_API_KEY: 'AIzaSyTestGoogleSecretKey12345678',
    ANTHROPIC_API_KEY: 'sk-ant-test-claude-secret-123456',
    ADMIN_TOKEN: 'super-secret-admin-token'
  });
  const pub = getPublicConfig(cfg);
  const json = JSON.stringify(pub);

  assert.equal(json.includes('sk-test-openai'), false);
  assert.equal(json.includes('AIzaSyTest'), false);
  assert.equal(json.includes('sk-ant-test'), false);
  assert.equal(json.includes('super-secret-admin-token'), false);
  assert.equal(pub.adminAuthRequired, true);
  assert.equal(pub.providers.every((p) => p.configured === true), true);
  assert.deepEqual(pub.rotationOrder, ['chatgpt', 'gemini', 'claude']);
});

test('redactSecrets scrubs known secrets and key patterns', () => {
  const msg =
    'Upstream failed using sk-test-openai-secret-123456 and AIzaSyTestGoogleSecretKey12345678 and sk-ant-api03-abcdef123456';
  const scrubbed = redactSecrets(msg, ['sk-test-openai-secret-123456']);
  assert.equal(scrubbed.includes('sk-test-openai-secret-123456'), false);
  assert.equal(scrubbed.includes('AIzaSyTestGoogleSecretKey12345678'), false);
  assert.equal(scrubbed.includes('sk-ant-api03-abcdef123456'), false);
});

test('rateLimiter enforces sliding window limit', () => {
  const limiter = createRateLimiter({ maxRequests: 2, windowMs: 60_000 });
  assert.equal(limiter.check('1.2.3.4').allowed, true);
  assert.equal(limiter.check('1.2.3.4').allowed, true);
  const blocked = limiter.check('1.2.3.4');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSec >= 1, true);
  assert.equal(limiter.check('5.6.7.8').allowed, true);
});

test('isValidId blocks path traversal and bad IDs', () => {
  assert.equal(isValidId('conv_abc123_def456'), true);
  assert.equal(isValidId('../etc/passwd'), false);
  assert.equal(isValidId('short'), false);
  assert.equal(isValidId('conv/bad'), false);
});

test('validateCreateConversation validates and clamps inputs', () => {
  const limits = createConfig({}).limits;
  assert.ok(validateCreateConversation({ topic: 'hi' }, limits).error);
  assert.ok(validateCreateConversation({ topic: 'Valid topic here', rounds: 99 }, limits).error);
  const ok = validateCreateConversation(
    { topic: 'Should cities ban gas cars by 2035?', rounds: 4, mode: 'red_team' },
    limits
  );
  assert.equal(ok.error, undefined);
  assert.equal(ok.value.rounds, 4);
  assert.equal(ok.value.mode, 'red_team');
});

test('buildAgentPrompt passes full prior history to subsequent agents', () => {
  const messages = [
    { agentName: 'ChatGPT', vendor: 'OpenAI', round: 1, turnNumber: 1, content: 'Opening thesis alpha.' },
    { agentName: 'Gemini', vendor: 'Google', round: 1, turnNumber: 2, content: 'Counterpoint beta.' }
  ];
  const prompt = buildAgentPrompt({
    agentId: 'claude',
    topic: 'AI safety governance',
    context: 'Focus on open-source teams',
    mode: 'critical_debate',
    round: 1,
    totalRounds: 3,
    turnNumber: 3,
    totalTurns: 9,
    messages
  });
  assert.match(prompt.userPrompt, /Opening thesis alpha\./);
  assert.match(prompt.userPrompt, /Counterpoint beta\./);
  assert.match(prompt.userPrompt, /Focus on open-source teams/);
  assert.match(prompt.systemPrompt, /Claude/);
});

test('formatTranscript trims long middle turns while preserving opening and recent turns', () => {
  const messages = Array.from({ length: 12 }, (_, idx) => ({
    agentName: 'ChatGPT',
    vendor: 'OpenAI',
    round: Math.floor(idx / 3) + 1,
    turnNumber: idx + 1,
    content: `Turn ${idx + 1} content ` + 'x'.repeat(300)
  }));
  const text = formatTranscript(messages, 1500);
  assert.match(text, /Turn 1 content/);
  assert.match(text, /Turn 12 content/);
  assert.match(text, /condensed to respect context budget/);
});

test('OpenAI adapter builds Responses API request and parses output_text and usage', async () => {
  let captured = null;
  const fakeFetch = async (url, init) => {
    captured = { url, init, body: JSON.parse(init.body) };
    return new Response(
      JSON.stringify({
        model: 'gpt-5.4-mini',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'OpenAI reply.' }] }],
        usage: { input_tokens: 120, output_tokens: 45, total_tokens: 165 }
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  };

  const result = await callOpenAI({
    providerConfig: {
      apiKey: 'sk-test-key',
      model: 'gpt-5.4-mini',
      apiMode: 'responses',
      baseUrl: 'https://api.openai.com/v1'
    },
    systemPrompt: 'Sys',
    userPrompt: 'Usr',
    maxOutputTokens: 500,
    fetchImpl: fakeFetch
  });

  assert.equal(captured.url, 'https://api.openai.com/v1/responses');
  assert.equal(captured.init.headers.Authorization, 'Bearer sk-test-key');
  assert.equal(captured.body.store, false);
  assert.equal(captured.body.max_output_tokens, 500);
  assert.equal(result.text, 'OpenAI reply.');
  assert.equal(result.usage.totalTokens, 165);
});

test('Gemini adapter sends x-goog-api-key header (never query param) and parses candidates', async () => {
  let captured = null;
  const fakeFetch = async (url, init) => {
    captured = { url, init, body: JSON.parse(init.body) };
    return new Response(
      JSON.stringify({
        modelVersion: 'gemini-3.8-flash',
        candidates: [
          {
            content: {
              parts: [
                { thought: true, text: 'internal reasoning ignored' },
                { text: 'Gemini visible reply.' }
              ]
            }
          }
        ],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 55, totalTokenCount: 155 }
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  };

  const result = await callGemini({
    providerConfig: {
      apiKey: 'AIzaTestKey12345',
      model: 'gemini-3.8-flash',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta'
    },
    systemPrompt: 'Sys',
    userPrompt: 'Usr',
    maxOutputTokens: 600,
    fetchImpl: fakeFetch
  });

  assert.equal(captured.url.includes('AIzaTestKey12345'), false);
  assert.equal(captured.init.headers['x-goog-api-key'], 'AIzaTestKey12345');
  assert.equal(captured.body.generationConfig.maxOutputTokens, 600);
  assert.equal(result.text, 'Gemini visible reply.');
  assert.equal(result.usage.totalTokens, 155);
});

test('Claude adapter uses Bearer auth & omits temperature on 2026-10-21', async () => {
  let captured = null;
  const fakeFetch = async (url, init) => {
    captured = { url, init, body: JSON.parse(init.body) };
    return new Response(
      JSON.stringify({
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'Claude reply.' }],
        usage: { input_tokens: 90, output_tokens: 60 }
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  };

  const result = await callClaude({
    providerConfig: {
      apiKey: 'sk-ant-test-key',
      model: 'claude-sonnet-5-5',
      apiVersion: '2026-10-21',
      baseUrl: 'https://api.anthropic.com/v1'
    },
    systemPrompt: 'Sys',
    userPrompt: 'Usr',
    maxOutputTokens: 700,
    fetchImpl: fakeFetch
  });

  assert.equal(captured.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(captured.init.headers['anthropic-version'], '2026-10-21');
  assert.equal(captured.init.headers.Authorization, 'Bearer sk-ant-test-key');
  assert.equal('temperature' in captured.body, false);
  assert.equal(result.text, 'Claude reply.');
  assert.equal(result.usage.totalTokens, 150);
});

test('Adapters reject missing API keys without simulating responses', async () => {
  await assert.rejects(
    () =>
      callOpenAI({
        providerConfig: { apiKey: '', model: 'm', baseUrl: 'https://api.openai.com/v1' },
        systemPrompt: 's',
        userPrompt: 'u',
        maxOutputTokens: 200
      }),
    (err) => err.code === 'KEY_MISSING'
  );
  await assert.rejects(
    () =>
      callGemini({
        providerConfig: { apiKey: '', model: 'm', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' },
        systemPrompt: 's',
        userPrompt: 'u',
        maxOutputTokens: 200
      }),
    (err) => err.code === 'KEY_MISSING'
  );
  await assert.rejects(
    () =>
      callClaude({
        providerConfig: { apiKey: '', model: 'm', baseUrl: 'https://api.anthropic.com/v1' },
        systemPrompt: 's',
        userPrompt: 'u',
        maxOutputTokens: 200
      }),
    (err) => err.code === 'KEY_MISSING'
  );
});

test('ConversationStore persists conversations and enforces budget limits', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-trinity-store-'));
  try {
    const store = new ConversationStore(dir);
    await store.init();
    await store.recordUsage('chatgpt', { inputTokens: 800, outputTokens: 300 });
    assert.equal(store.checkBudget({ maxDailyRequests: 1, maxDailyTokens: 5000 }).allowed, false);
    assert.equal(store.checkBudget({ maxDailyRequests: 5, maxDailyTokens: 1000 }).allowed, false);
    assert.equal(store.checkBudget({ maxDailyRequests: 5, maxDailyTokens: 5000 }).allowed, true);
    await store.flush();

    const store2 = new ConversationStore(dir);
    await store2.init();
    assert.equal(store2.getUsage().totalTokens, 1100);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
