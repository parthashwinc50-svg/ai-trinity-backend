import fs from 'node:fs/promises';
import path from 'node:path';

function utcDateKey() {
  return new Date().toISOString().slice(0, 10);
}

function emptyUsage(day = utcDateKey()) {
  return {
    day,
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    byProvider: {
      chatgpt: { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, errors: 0 },
      gemini: { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, errors: 0 },
      claude: { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, errors: 0 }
    }
  };
}

/**
 * Atomic JSON-backed store for conversation history and daily API usage counters.
 * Keeps writes serialized so concurrent turn completions never corrupt disk state.
 */
export class ConversationStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.conversationsFile = path.join(dataDir, 'conversations.json');
    this.usageFile = path.join(dataDir, 'usage.json');
    this.conversations = new Map();
    this.usage = emptyUsage();
    this._writeChain = Promise.resolve();
    this._initialized = false;
  }

  async init() {
    if (this._initialized) return;
    await fs.mkdir(this.dataDir, { recursive: true });

    try {
      const raw = await fs.readFile(this.conversationsFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item.id === 'string') {
            // Normalize conversations interrupted by server restart
            if (item.status === 'running' || item.status === 'summarizing') {
              item.status = 'paused';
              item.activeAgent = null;
            }
            this.conversations.set(item.id, item);
          }
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.warn('[store] Failed to load conversations.json, starting fresh:', err.message);
      }
    }

    try {
      const rawUsage = await fs.readFile(this.usageFile, 'utf8');
      const parsedUsage = JSON.parse(rawUsage);
      if (parsedUsage && parsedUsage.day === utcDateKey()) {
        this.usage = {
          ...emptyUsage(parsedUsage.day),
          ...parsedUsage,
          byProvider: {
            ...emptyUsage(parsedUsage.day).byProvider,
            ...(parsedUsage.byProvider || {})
          }
        };
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.warn('[store] Failed to load usage.json, resetting:', err.message);
      }
    }

    this._initialized = true;
  }

  _rollUsageDayIfNeeded() {
    const today = utcDateKey();
    if (this.usage.day !== today) {
      this.usage = emptyUsage(today);
    }
  }

  _enqueueWrite(filePath, data) {
    this._writeChain = this._writeChain
      .then(async () => {
        const tmp = `${filePath}.${process.pid}.tmp`;
        await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
        await fs.rename(tmp, filePath);
      })
      .catch((err) => {
        console.error('[store] Persist error:', err.message);
      });
    return this._writeChain;
  }

  async flush() {
    await this._writeChain;
  }

  getUsage() {
    this._rollUsageDayIfNeeded();
    return structuredClone(this.usage);
  }

  checkBudget(limits) {
    this._rollUsageDayIfNeeded();
    if (this.usage.requests >= limits.maxDailyRequests) {
      return {
        allowed: false,
        reason: `Daily request limit reached (${this.usage.requests}/${limits.maxDailyRequests} requests for ${this.usage.day} UTC).`
      };
    }
    if (this.usage.totalTokens >= limits.maxDailyTokens) {
      return {
        allowed: false,
        reason: `Daily token budget reached (${this.usage.totalTokens.toLocaleString()}/${limits.maxDailyTokens.toLocaleString()} tokens for ${this.usage.day} UTC).`
      };
    }
    return { allowed: true };
  }

  async recordUsage(providerId, { inputTokens = 0, outputTokens = 0, isError = false } = {}) {
    this._rollUsageDayIfNeeded();
    const safeIn = Math.max(0, Number(inputTokens) || 0);
    const safeOut = Math.max(0, Number(outputTokens) || 0);
    const safeTotal = safeIn + safeOut;

    this.usage.requests += 1;
    this.usage.inputTokens += safeIn;
    this.usage.outputTokens += safeOut;
    this.usage.totalTokens += safeTotal;

    if (!this.usage.byProvider[providerId]) {
      this.usage.byProvider[providerId] = {
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        errors: 0
      };
    }
    const p = this.usage.byProvider[providerId];
    p.requests += 1;
    p.inputTokens += safeIn;
    p.outputTokens += safeOut;
    p.totalTokens += safeTotal;
    if (isError) p.errors += 1;

    await this._enqueueWrite(this.usageFile, this.usage);
  }

  async saveConversation(conversation) {
    conversation.updatedAt = new Date().toISOString();
    this.conversations.set(conversation.id, conversation);
    const list = this._sortedList();
    // Keep up to 100 most recent conversations to bound disk size
    if (list.length > 100) {
      for (const old of list.slice(100)) {
        this.conversations.delete(old.id);
      }
    }
    await this._enqueueWrite(this.conversationsFile, this._sortedList());
  }

  getConversation(id) {
    return this.conversations.get(id) || null;
  }

  _sortedList() {
    return Array.from(this.conversations.values()).sort((a, b) =>
      (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt)
    );
  }

  listSummaries() {
    return this._sortedList().map((c) => ({
      id: c.id,
      topic: c.topic,
      mode: c.mode,
      status: c.status,
      rounds: c.rounds,
      currentRound: c.currentRound,
      completedTurns: c.messages.length,
      totalPlannedTurns: c.rounds * 3,
      hasSummary: Boolean(c.summary),
      totalTokens: c.usage?.totalTokens || 0,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt
    }));
  }

  async deleteConversation(id) {
    const existed = this.conversations.delete(id);
    if (existed) {
      await this._enqueueWrite(this.conversationsFile, this._sortedList());
    }
    return existed;
  }
}
