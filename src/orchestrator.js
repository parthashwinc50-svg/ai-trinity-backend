import crypto from 'node:crypto';
import {
  AGENT_ORDER,
  AGENT_PROFILES,
  buildAgentPrompt,
  buildSummaryPrompt
} from './prompts.js';
import { invokeProvider } from './providers/index.js';

function createId() {
  return `conv_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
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

/**
 * Manages AI TRINITY turn-by-turn debate orchestration:
 * ChatGPT -> Gemini -> Claude across a configurable number of rounds,
 * with pause/resume/stop controls, live SSE streaming, usage limits, and summaries.
 */
export class DebateOrchestrator {
  constructor({ config, store, fetchImpl = fetch }) {
    this.config = config;
    this.store = store;
    this.fetchImpl = fetchImpl;
    this.activeRuns = new Map(); // conversationId -> { controller, desiredAction, loopPromise }
    this.subscribers = new Map(); // conversationId -> Set<res>
  }

  getMissingProviders() {
    return AGENT_ORDER.filter((id) => !this.config.providers[id]?.apiKey).map((id) => ({
      id,
      name: this.config.providers[id].name,
      vendor: this.config.providers[id].vendor,
      envVar: this.config.providers[id].envVar
    }));
  }

  subscribe(conversationId, res) {
    if (!this.subscribers.has(conversationId)) {
      this.subscribers.set(conversationId, new Set());
    }
    this.subscribers.get(conversationId).add(res);

    const existing = this.store.getConversation(conversationId);
    if (existing) {
      this._sendEvent(res, 'snapshot', {
        conversation: existing,
        usage: this.store.getUsage()
      });
    }

    return () => {
      const set = this.subscribers.get(conversationId);
      if (set) {
        set.delete(res);
        if (set.size === 0) this.subscribers.delete(conversationId);
      }
    };
  }

  _sendEvent(res, event, data) {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      // Closed socket; cleanup handled on req 'close'
    }
  }

  _broadcast(conversationId, event, data) {
    const set = this.subscribers.get(conversationId);
    if (!set) return;
    for (const res of set) {
      this._sendEvent(res, event, data);
    }
  }

  _emitState(conversation) {
    this._broadcast(conversation.id, 'state', {
      id: conversation.id,
      status: conversation.status,
      currentRound: conversation.currentRound,
      nextTurnIndex: conversation.nextTurnIndex,
      activeAgent: conversation.activeAgent,
      totalPlannedTurns: conversation.rounds * AGENT_ORDER.length,
      completedTurns: conversation.messages.length,
      lastError: conversation.lastError,
      usage: conversation.usage,
      updatedAt: conversation.updatedAt
    });
    this._broadcast(conversation.id, 'usage', this.store.getUsage());
  }

  async createAndStart(params) {
    const missing = this.getMissingProviders();
    if (missing.length > 0) {
      const err = new Error(
        `Missing server-side API credentials for: ${missing
          .map((m) => `${m.name} (${m.envVar})`)
          .join(', ')}. Configure .env and restart the server.`
      );
      err.statusCode = 400;
      err.code = 'MISSING_API_KEYS';
      err.missingProviders = missing;
      throw err;
    }

    const budget = this.store.checkBudget(this.config.limits);
    if (!budget.allowed) {
      const err = new Error(budget.reason);
      err.statusCode = 429;
      err.code = 'BUDGET_EXCEEDED';
      throw err;
    }

    const now = new Date().toISOString();
    const conversation = {
      id: createId(),
      topic: params.topic,
      context: params.context || '',
      mode: params.mode,
      rounds: params.rounds,
      maxOutputTokens: params.maxOutputTokens,
      summaryAgent: params.summaryAgent || 'auto',
      autoSummarize: params.autoSummarize !== false,
      rotationOrder: [...AGENT_ORDER],
      status: 'running',
      currentRound: 1,
      nextTurnIndex: 0,
      activeAgent: AGENT_ORDER[0],
      messages: [],
      summary: null,
      lastError: null,
      usage: { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      createdAt: now,
      updatedAt: now
    };

    await this.store.saveConversation(conversation);
    this._launchLoop(conversation);
    return conversation;
  }

  pause(conversationId) {
    const conversation = this.store.getConversation(conversationId);
    if (!conversation) return null;

    const run = this.activeRuns.get(conversationId);
    if (run) {
      run.desiredAction = 'pause';
      run.controller.abort();
      return { conversation, pending: true };
    }

    if (conversation.status === 'running') {
      conversation.status = 'paused';
      conversation.activeAgent = null;
      this.store.saveConversation(conversation);
      this._emitState(conversation);
    }
    return { conversation, pending: false };
  }

  resume(conversationId) {
    const conversation = this.store.getConversation(conversationId);
    if (!conversation) return null;

    if (this.activeRuns.has(conversationId)) {
      return { conversation, alreadyRunning: true };
    }

    if (conversation.status === 'completed' || conversation.status === 'stopped') {
      const err = new Error(
        `Cannot resume a ${conversation.status} conversation. Start a new debate instead.`
      );
      err.statusCode = 409;
      err.code = 'INVALID_STATE';
      throw err;
    }

    const missing = this.getMissingProviders();
    if (missing.length > 0) {
      const err = new Error(
        `Missing server-side API credentials for: ${missing
          .map((m) => `${m.name} (${m.envVar})`)
          .join(', ')}.`
      );
      err.statusCode = 400;
      err.code = 'MISSING_API_KEYS';
      err.missingProviders = missing;
      throw err;
    }

    const totalPlanned = conversation.rounds * AGENT_ORDER.length;
    if (conversation.nextTurnIndex >= totalPlanned) {
      conversation.status = 'completed';
      conversation.activeAgent = null;
      this.store.saveConversation(conversation);
      this._emitState(conversation);
      return { conversation, completed: true };
    }

    conversation.status = 'running';
    conversation.lastError = null;
    this.store.saveConversation(conversation);
    this._emitState(conversation);
    this._launchLoop(conversation);
    return { conversation, resumed: true };
  }

  stop(conversationId) {
    const conversation = this.store.getConversation(conversationId);
    if (!conversation) return null;

    const run = this.activeRuns.get(conversationId);
    if (run) {
      run.desiredAction = 'stop';
      run.controller.abort();
      return { conversation, pending: true };
    }

    if (conversation.status !== 'completed') {
      conversation.status = 'stopped';
      conversation.activeAgent = null;
      this.store.saveConversation(conversation);
      this._emitState(conversation);
    }
    return { conversation, pending: false };
  }

  async generateSummary(conversationId, preferredAgent = null) {
    const conversation = this.store.getConversation(conversationId);
    if (!conversation) return null;

    if (conversation.messages.length === 0) {
      const err = new Error('Cannot summarize a conversation with no completed responses yet.');
      err.statusCode = 400;
      err.code = 'NO_MESSAGES';
      throw err;
    }

    if (this.activeRuns.has(conversationId)) {
      const err = new Error('Pause or stop the active debate before generating a summary.');
      err.statusCode = 409;
      err.code = 'DEBATE_RUNNING';
      throw err;
    }

    const agentId = this._resolveSummaryAgent(preferredAgent || conversation.summaryAgent);
    if (!agentId) {
      const err = new Error('No AI provider API key is configured to generate a summary.');
      err.statusCode = 400;
      err.code = 'MISSING_API_KEYS';
      throw err;
    }

    const budget = this.store.checkBudget(this.config.limits);
    if (!budget.allowed) {
      const err = new Error(budget.reason);
      err.statusCode = 429;
      err.code = 'BUDGET_EXCEEDED';
      throw err;
    }

    const prevStatus = conversation.status;
    conversation.status = 'summarizing';
    conversation.activeAgent = agentId;
    conversation.lastError = null;
    await this.store.saveConversation(conversation);
    this._emitState(conversation);

    try {
      const summary = await this._runSummaryCall(conversation, agentId, undefined);
      conversation.summary = summary;
      conversation.status = prevStatus === 'running' ? 'completed' : prevStatus;
      conversation.activeAgent = null;
      await this.store.saveConversation(conversation);
      this._broadcast(conversation.id, 'summary', { summary });
      this._emitState(conversation);
      return conversation;
    } catch (err) {
      conversation.status = prevStatus === 'running' ? 'paused' : prevStatus;
      conversation.activeAgent = null;
      conversation.lastError = {
        agentId,
        code: err.code || 'SUMMARY_ERROR',
        message: err.message,
        at: new Date().toISOString()
      };
      await this.store.saveConversation(conversation);
      this._broadcast(conversation.id, 'error', conversation.lastError);
      this._emitState(conversation);
      throw err;
    }
  }

  _resolveSummaryAgent(preferred) {
    if (preferred && preferred !== 'auto' && this.config.providers[preferred]?.apiKey) {
      return preferred;
    }
    const order = ['claude', 'chatgpt', 'gemini'];
    return order.find((id) => Boolean(this.config.providers[id]?.apiKey)) || null;
  }

  async _runSummaryCall(conversation, agentId, signal) {
    const { systemPrompt, userPrompt } = buildSummaryPrompt({
      topic: conversation.topic,
      context: conversation.context,
      mode: conversation.mode,
      messages: conversation.messages
    });

    const maxTokens = Math.min(this.config.limits.maxOutputTokensLimit, Math.max(900, conversation.maxOutputTokens + 250));
    const result = await invokeProvider({
      config: this.config,
      providerId: agentId,
      systemPrompt,
      userPrompt,
      maxOutputTokens: maxTokens,
      signal,
      fetchImpl: this.fetchImpl
    });

    await this.store.recordUsage(agentId, {
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens
    });

    conversation.usage.requests += 1;
    conversation.usage.inputTokens += result.usage.inputTokens;
    conversation.usage.outputTokens += result.usage.outputTokens;
    conversation.usage.totalTokens += result.usage.totalTokens;

    return {
      content: result.text,
      agentId,
      agentName: AGENT_PROFILES[agentId].name,
      vendor: AGENT_PROFILES[agentId].vendor,
      model: result.model,
      usage: result.usage,
      latencyMs: result.latencyMs,
      createdAt: new Date().toISOString()
    };
  }

  _launchLoop(conversation) {
    const controller = new AbortController();
    const runState = { controller, desiredAction: null, loopPromise: null };
    this.activeRuns.set(conversation.id, runState);

    runState.loopPromise = (async () => {
      const totalPlanned = conversation.rounds * AGENT_ORDER.length;

      try {
        while (conversation.nextTurnIndex < totalPlanned) {
          if (controller.signal.aborted) break;

          const budget = this.store.checkBudget(this.config.limits);
          if (!budget.allowed) {
            conversation.status = 'paused';
            conversation.activeAgent = null;
            conversation.lastError = {
              agentId: null,
              code: 'BUDGET_EXCEEDED',
              message: budget.reason,
              at: new Date().toISOString()
            };
            await this.store.saveConversation(conversation);
            this._broadcast(conversation.id, 'error', conversation.lastError);
            this._emitState(conversation);
            return;
          }

          const turnIndex = conversation.nextTurnIndex;
          const round = Math.floor(turnIndex / AGENT_ORDER.length) + 1;
          const agentId = AGENT_ORDER[turnIndex % AGENT_ORDER.length];
          const turnNumber = turnIndex + 1;

          conversation.currentRound = round;
          conversation.activeAgent = agentId;
          conversation.status = 'running';
          await this.store.saveConversation(conversation);
          this._emitState(conversation);

          const { systemPrompt, userPrompt } = buildAgentPrompt({
            agentId,
            topic: conversation.topic,
            context: conversation.context,
            mode: conversation.mode,
            round,
            totalRounds: conversation.rounds,
            turnNumber,
            totalTurns: totalPlanned,
            messages: conversation.messages,
            maxHistoryChars: this.config.limits.maxHistoryCharsPerCall
          });

          try {
            const result = await invokeProvider({
              config: this.config,
              providerId: agentId,
              systemPrompt,
              userPrompt,
              maxOutputTokens: conversation.maxOutputTokens,
              signal: controller.signal,
              fetchImpl: this.fetchImpl
            });

            if (controller.signal.aborted) break;

            const message = {
              id: `msg_${turnNumber}_${crypto.randomBytes(3).toString('hex')}`,
              agentId,
              agentName: AGENT_PROFILES[agentId].name,
              vendor: AGENT_PROFILES[agentId].vendor,
              persona: AGENT_PROFILES[agentId].persona,
              model: result.model,
              round,
              turnNumber,
              content: result.text,
              usage: result.usage,
              latencyMs: result.latencyMs,
              createdAt: new Date().toISOString()
            };

            conversation.messages.push(message);
            conversation.nextTurnIndex = turnIndex + 1;
            conversation.lastError = null;
            conversation.usage.requests += 1;
            conversation.usage.inputTokens += result.usage.inputTokens;
            conversation.usage.outputTokens += result.usage.outputTokens;
            conversation.usage.totalTokens += result.usage.totalTokens;

            await this.store.recordUsage(agentId, {
              inputTokens: result.usage.inputTokens,
              outputTokens: result.usage.outputTokens
            });
            await this.store.saveConversation(conversation);

            this._broadcast(conversation.id, 'message', {
              message,
              conversationState: {
                currentRound: conversation.currentRound,
                nextTurnIndex: conversation.nextTurnIndex,
                completedTurns: conversation.messages.length,
                totalPlannedTurns: totalPlanned,
                usage: conversation.usage
              }
            });
            this._broadcast(conversation.id, 'usage', this.store.getUsage());

            if (conversation.nextTurnIndex < totalPlanned && this.config.limits.turnDelayMs > 0) {
              await sleep(this.config.limits.turnDelayMs, controller.signal);
            }
          } catch (err) {
            if (controller.signal.aborted || err.code === 'ABORTED') {
              break;
            }

            await this.store.recordUsage(agentId, { isError: true });

            conversation.status = 'paused';
            conversation.activeAgent = null;
            conversation.lastError = {
              agentId,
              agentName: AGENT_PROFILES[agentId].name,
              code: err.code || 'PROVIDER_ERROR',
              message: err.message,
              at: new Date().toISOString()
            };
            await this.store.saveConversation(conversation);
            this._broadcast(conversation.id, 'error', conversation.lastError);
            this._emitState(conversation);
            return;
          }
        }

        // Loop exited due to admin abort
        if (controller.signal.aborted) {
          conversation.status = runState.desiredAction === 'stop' ? 'stopped' : 'paused';
          conversation.activeAgent = null;
          await this.store.saveConversation(conversation);
          this._emitState(conversation);
          return;
        }

        // All planned turns finished!
        if (conversation.autoSummarize && conversation.messages.length > 0 && !conversation.summary) {
          const summaryAgent = this._resolveSummaryAgent(conversation.summaryAgent);
          if (summaryAgent && this.store.checkBudget(this.config.limits).allowed) {
            conversation.status = 'summarizing';
            conversation.activeAgent = summaryAgent;
            await this.store.saveConversation(conversation);
            this._emitState(conversation);

            try {
              const summary = await this._runSummaryCall(
                conversation,
                summaryAgent,
                controller.signal
              );
              conversation.summary = summary;
              this._broadcast(conversation.id, 'summary', { summary });
            } catch (sumErr) {
              if (!controller.signal.aborted) {
                conversation.lastError = {
                  agentId: summaryAgent,
                  agentName: AGENT_PROFILES[summaryAgent].name,
                  code: sumErr.code || 'SUMMARY_ERROR',
                  message: `Debate completed, but auto-summary failed: ${sumErr.message}`,
                  at: new Date().toISOString()
                };
                this._broadcast(conversation.id, 'error', conversation.lastError);
              }
            }
          }
        }

        conversation.status = runState.desiredAction === 'stop' ? 'stopped' : 'completed';
        conversation.activeAgent = null;
        await this.store.saveConversation(conversation);
        this._emitState(conversation);
      } finally {
        this.activeRuns.delete(conversation.id);
      }
    })();
  }

  async shutdown() {
    const promises = [];
    for (const run of this.activeRuns.values()) {
      run.desiredAction = 'pause';
      run.controller.abort();
      if (run.loopPromise) promises.push(run.loopPromise);
    }
    await Promise.allSettled(promises);
    for (const set of this.subscribers.values()) {
      for (const res of set) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    }
    this.subscribers.clear();
  }
}
