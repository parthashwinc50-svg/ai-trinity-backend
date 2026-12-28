import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ROOT_DIR,
  createConfig,
  getPublicConfig,
  loadEnvFile
} from './config.js';
import {
  applySecurityHeaders,
  createRateLimiter,
  extractAdminToken,
  isValidId,
  safeTokenEquals,
  validateCreateConversation
} from './security.js';
import { ConversationStore } from './store.js';
import { DebateOrchestrator } from './orchestrator.js';

const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json'
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        const err = new Error('Request payload too large.');
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (total === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const err = new Error('Invalid JSON body.');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function getClientIp(req) {
  return req.socket?.remoteAddress || 'unknown';
}

function requireAdminAuth(req, res, config) {
  if (!config.adminToken) return true;
  const provided = extractAdminToken(req);
  if (!provided || !safeTokenEquals(provided, config.adminToken)) {
    sendJson(res, 401, {
      error: 'Valid admin token required. Enter your ADMIN_TOKEN in Settings.',
      code: 'ADMIN_UNAUTHORIZED'
    });
    return false;
  }
  return true;
}

async function serveStatic(res, pathname) {
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.resolve(PUBLIC_DIR, `.${safePath}`);
  if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== path.join(PUBLIC_DIR, 'index.html')) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }

  try {
    const data = await fs.readFile(resolved);
    const ext = path.extname(resolved).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache'
    });
    res.end(data);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'EISDIR') {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    sendJson(res, 500, { error: 'Internal server error' });
  }
}

export async function createApp({ env = process.env, fetchImpl = fetch } = {}) {
  const config = createConfig(env);
  const store = new ConversationStore(config.dataDir);
  await store.init();
  const orchestrator = new DebateOrchestrator({ config, store, fetchImpl });
  const rateLimiter = createRateLimiter({
    maxRequests: config.limits.rateLimitPerMin,
    windowMs: 60_000
  });

  const server = http.createServer(async (req, res) => {
    applySecurityHeaders(res);

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    try {
      // Health & non-sensitive server configuration
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, service: 'ai-trinity', time: new Date().toISOString() });
        return;
      }

      if (method === 'GET' && pathname === '/api/status') {
        sendJson(res, 200, {
          ...getPublicConfig(config),
          usage: store.getUsage()
        });
        return;
      }

      // Conversation history list
      if (method === 'GET' && pathname === '/api/conversations') {
        sendJson(res, 200, {
          conversations: store.listSummaries(),
          usage: store.getUsage()
        });
        return;
      }

      // Apply rate limiting to mutating/control API routes
      if (pathname.startsWith('/api/') && method !== 'GET') {
        const limitResult = rateLimiter.check(getClientIp(req));
        res.setHeader('X-RateLimit-Remaining', String(limitResult.remaining));
        if (!limitResult.allowed) {
          res.setHeader('Retry-After', String(limitResult.retryAfterSec));
          sendJson(res, 429, {
            error: `Too many requests. Retry in ${limitResult.retryAfterSec}s.`,
            code: 'HTTP_RATE_LIMITED'
          });
          return;
        }
        if (!requireAdminAuth(req, res, config)) return;
      }

      // Start a new debate
      if (method === 'POST' && pathname === '/api/conversations') {
        const body = await readJsonBody(req);
        const { value, error } = validateCreateConversation(body, config.limits);
        if (error) {
          sendJson(res, 400, { error, code: 'VALIDATION_ERROR' });
          return;
        }
        const conversation = await orchestrator.createAndStart(value);
        sendJson(res, 201, { conversation, usage: store.getUsage() });
        return;
      }

      // Match /api/conversations/:id[/:action]
      const convMatch = pathname.match(/^\/api\/conversations\/([^/]+)(?:\/(events|pause|resume|stop|summary))?$/);
      if (convMatch) {
        const id = decodeURIComponent(convMatch[1]);
        const action = convMatch[2] || '';

        if (!isValidId(id)) {
          sendJson(res, 400, { error: 'Invalid conversation ID.' });
          return;
        }

        if (method === 'GET' && !action) {
          const conversation = store.getConversation(id);
          if (!conversation) {
            sendJson(res, 404, { error: 'Conversation not found.' });
            return;
          }
          sendJson(res, 200, { conversation, usage: store.getUsage() });
          return;
        }

        if (method === 'GET' && action === 'events') {
          const conversation = store.getConversation(id);
          if (!conversation) {
            sendJson(res, 404, { error: 'Conversation not found.' });
            return;
          }

          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no'
          });
          res.flushHeaders?.();

          const unsubscribe = orchestrator.subscribe(id, res);
          const heartbeat = setInterval(() => {
            try {
              res.write(': heartbeat\n\n');
            } catch {
              clearInterval(heartbeat);
            }
          }, 20_000);

          req.on('close', () => {
            clearInterval(heartbeat);
            unsubscribe();
          });
          return;
        }

        if (method === 'DELETE' && !action) {
          orchestrator.stop(id);
          const deleted = await store.deleteConversation(id);
          if (!deleted) {
            sendJson(res, 404, { error: 'Conversation not found.' });
            return;
          }
          sendJson(res, 200, { deleted: true, id });
          return;
        }

        if (method === 'POST' && action === 'pause') {
          const result = orchestrator.pause(id);
          if (!result) {
            sendJson(res, 404, { error: 'Conversation not found.' });
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        if (method === 'POST' && action === 'resume') {
          const result = orchestrator.resume(id);
          if (!result) {
            sendJson(res, 404, { error: 'Conversation not found.' });
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        if (method === 'POST' && action === 'stop') {
          const result = orchestrator.stop(id);
          if (!result) {
            sendJson(res, 404, { error: 'Conversation not found.' });
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        if (method === 'POST' && action === 'summary') {
          const body = await readJsonBody(req);
          const preferred =
            body && ['auto', 'chatgpt', 'gemini', 'claude'].includes(body.agent)
              ? body.agent
              : null;
          const conversation = await orchestrator.generateSummary(id, preferred);
          if (!conversation) {
            sendJson(res, 404, { error: 'Conversation not found.' });
            return;
          }
          sendJson(res, 200, { conversation, usage: store.getUsage() });
          return;
        }
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'API route not found.' });
        return;
      }

      if (method === 'GET' && pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === 'GET' || method === 'HEAD') {
        await serveStatic(res, pathname);
        return;
      }

      sendJson(res, 405, { error: 'Method not allowed.' });
    } catch (err) {
      const status = err.statusCode || 500;
      const body = {
        error: err.message || 'Internal server error.',
        code: err.code || 'INTERNAL_ERROR'
      };
      if (err.missingProviders) body.missingProviders = err.missingProviders;
      if (status >= 500) console.error('[server]', err.message);
      sendJson(res, status, body);
    }
  });

  async function close() {
    await orchestrator.shutdown();
    await store.flush();
    await new Promise((resolve) => server.close(resolve));
  }

  return { server, config, store, orchestrator, close };
}

// Start server when executed directly
const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  loadEnvFile();
  const app = await createApp();
  const { port, host } = app.config;

  app.server.listen(port, host, () => {
    const publicInfo = getPublicConfig(app.config);
    console.log(`\n  AI TRINITY server listening on http://${host}:${port}`);
    if (host === '0.0.0.0' || host === '::') {
      console.log(`  Bound to all network interfaces (loopback: http://127.0.0.1:${port})`);
    }
    console.log('  Provider credential status (server-side only):');
    for (const p of publicInfo.providers) {
      const badge = p.configured ? 'CONFIGURED' : 'MISSING   ';
      console.log(`    - ${p.name.padEnd(8)} (${p.vendor.padEnd(9)}) [${badge}] model=${p.model}`);
    }
    console.log(
      `  Limits: max ${publicInfo.limits.maxRounds} rounds, ${publicInfo.limits.maxDailyRequests} req/day, ${publicInfo.limits.maxDailyTokens.toLocaleString()} tokens/day\n`
    );
  });

  const shutdown = async () => {
    console.log('\n  Shutting down AI TRINITY gracefully...');
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
