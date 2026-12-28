import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createApp } from '../src/server.js';

async function startTempServer({ envOverrides = {}, fetchImpl } = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-trinity-int-'));
  const app = await createApp({
    env: {
      HOST: '127.0.0.1',
      PORT: '0',
      DATA_DIR: dataDir,
      TURN_DELAY_MS: '0',
      MAX_RETRIES: '0',
      ...envOverrides
    },
    fetchImpl
  });

  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    app,
    async cleanup() {
      await app.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  };
}

test('server refuses to start debate when API keys are missing', async () => {
  const ctx = await startTempServer({
    envOverrides: {
      OPENAI_API_KEY: '',
      GEMINI_API_KEY: '',
      ANTHROPIC_API_KEY: ''
    }
  });
  try {
    const statusRes = await fetch(`${ctx.baseUrl}/api/status`);
    assert.equal(statusRes.status, 200);
    const status = await statusRes.json();
    assert.equal(status.providers.every((p) => p.configured === false), true);
    assert.equal(statusRes.headers.get('x-content-type-options'), 'nosniff');

    const createRes = await fetch(`${ctx.baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: 'Test topic without keys', rounds: 2 })
    });
    assert.equal(createRes.status, 400);
    const err = await createRes.json();
    assert.equal(err.code, 'MISSING_API_KEYS');
    assert.equal(err.missingProviders.length, 3);
  } finally {
    await ctx.cleanup();
  }
});

test('orchestrator rotates ChatGPT -> Gemini -> Claude, shares prior history, and generates summary', async () => {
  const callLog = [];

  // Test-only injected fetch verifying exact HTTP requests & full rotation contract
  const testFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    let userPrompt = '';
    if (url.includes('api.openai.com')) {
      userPrompt = body.input[0].content;
      callLog.push({ provider: 'chatgpt', userPrompt });
      return new Response(
        JSON.stringify({
          model: 'gpt-5.4-mini',
          output: [{ type: 'message', content: [{ type: 'output_text', text: `ChatGPT point #${callLog.length}` }] }],
          usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70 }
        }),
        { status: 200 }
      );
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      userPrompt = body.contents[0].parts[0].text;
      callLog.push({ provider: 'gemini', userPrompt });
      return new Response(
        JSON.stringify({
          modelVersion: 'gemini-3.8-flash',
          candidates: [{ content: { parts: [{ text: `Gemini critique #${callLog.length}` }] } }],
          usageMetadata: { promptTokenCount: 60, candidatesTokenCount: 25, totalTokenCount: 85 }
        }),
        { status: 200 }
      );
    }
    if (url.includes('api.anthropic.com')) {
      userPrompt = body.messages[0].content;
      callLog.push({ provider: 'claude', userPrompt });
      const isSummary = userPrompt.includes('FULL TRANSCRIPT TO SUMMARIZE');
      return new Response(
        JSON.stringify({
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: isSummary ? '## Executive Verdict\nDebate synthesized.' : `Claude counter #${callLog.length}` }],
          usage: { input_tokens: 70, output_tokens: 30 }
        }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const ctx = await startTempServer({
    envOverrides: {
      OPENAI_API_KEY: 'sk-test-openai-000111',
      GEMINI_API_KEY: 'AIzaTestGemini000111',
      ANTHROPIC_API_KEY: 'sk-ant-test-000111'
    },
    fetchImpl: testFetch
  });

  try {
    const startRes = await fetch(`${ctx.baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic: 'Should AI agents have persistent memory?',
        rounds: 2,
        mode: 'critical_debate',
        autoSummarize: true
      })
    });
    assert.equal(startRes.status, 201);
    const { conversation } = await startRes.json();

    // Poll until background loop finishes
    let current = conversation;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 30));
      const res = await fetch(`${ctx.baseUrl}/api/conversations/${conversation.id}`);
      const data = await res.json();
      current = data.conversation;
      if (current.status === 'completed') break;
    }

    assert.equal(current.status, 'completed');
    assert.equal(current.messages.length, 6);
    assert.deepEqual(
      current.messages.map((m) => m.agentId),
      ['chatgpt', 'gemini', 'claude', 'chatgpt', 'gemini', 'claude']
    );

    // Verify Gemini saw ChatGPT's Turn 1, and Claude saw both
    assert.match(callLog[1].userPrompt, /ChatGPT point #1/);
    assert.match(callLog[2].userPrompt, /ChatGPT point #1/);
    assert.match(callLog[2].userPrompt, /Gemini critique #2/);
    // Verify Round 2 ChatGPT saw Round 1 Claude
    assert.match(callLog[3].userPrompt, /Claude counter #3/);

    // Verify summary ran automatically via Claude
    assert.ok(current.summary);
    assert.equal(current.summary.agentId, 'claude');
    assert.match(current.summary.content, /Executive Verdict/);

    // Verify history listing & deletion
    const listRes = await fetch(`${ctx.baseUrl}/api/conversations`);
    const listData = await listRes.json();
    assert.equal(listData.conversations.length, 1);
    assert.equal(listData.conversations[0].hasSummary, true);

    const delRes = await fetch(`${ctx.baseUrl}/api/conversations/${conversation.id}`, {
      method: 'DELETE'
    });
    assert.equal(delRes.status, 200);
  } finally {
    await ctx.cleanup();
  }
});

test('error from upstream provider pauses gracefully with redacted message', async () => {
  const secretKey = 'sk-test-secret-do-not-leak-999';
  const testFetch = async (url) => {
    if (url.includes('api.openai.com')) {
      return new Response(
        JSON.stringify({
          error: { message: `Incorrect API key provided: ${secretKey}` }
        }),
        { status: 401, headers: { 'content-type': 'application/json' } }
      );
    }
    throw new Error('Should not have reached second provider');
  };

  const ctx = await startTempServer({
    envOverrides: {
      OPENAI_API_KEY: secretKey,
      GEMINI_API_KEY: 'AIzaTestGemini000111',
      ANTHROPIC_API_KEY: 'sk-ant-test-000111'
    },
    fetchImpl: testFetch
  });

  try {
    const startRes = await fetch(`${ctx.baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: 'Error handling verification topic', rounds: 1 })
    });
    const { conversation } = await startRes.json();

    let current = conversation;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 25));
      const res = await fetch(`${ctx.baseUrl}/api/conversations/${conversation.id}`);
      current = (await res.json()).conversation;
      if (current.status === 'paused') break;
    }

    assert.equal(current.status, 'paused');
    assert.equal(current.lastError.code, 'AUTH_INVALID');
    assert.equal(current.lastError.message.includes(secretKey), false);
    assert.match(current.lastError.message, /REDACTED/);
  } finally {
    await ctx.cleanup();
  }
});

test('ADMIN_TOKEN protects mutating endpoints when configured', async () => {
  const ctx = await startTempServer({
    envOverrides: {
      ADMIN_TOKEN: 'admin-gate-secret'
    }
  });
  try {
    const unauth = await fetch(`${ctx.baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: 'Blocked topic attempt' })
    });
    assert.equal(unauth.status, 401);

    const auth = await fetch(`${ctx.baseUrl}/api/conversations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': 'admin-gate-secret'
      },
      body: JSON.stringify({ topic: 'Allowed topic attempt' })
    });
    // Gets past auth and fails cleanly on missing provider keys (400)
    assert.equal(auth.status, 400);
  } finally {
    await ctx.cleanup();
  }
});
