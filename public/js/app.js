import { api, getStoredAdminToken, setStoredAdminToken } from './api.js';
import { escapeHtml, renderMarkdown } from './markdown.js';

const AGENTS = ['chatgpt', 'gemini', 'claude'];
const AGENT_LABELS = {
  chatgpt: { name: 'ChatGPT', vendor: 'OpenAI', emptyTitle: 'Opens every round', emptyDesc: 'Frames core assumptions, operational trade-offs, and structured theses for Gemini and Claude to challenge.' },
  gemini: { name: 'Gemini', vendor: 'Google', emptyTitle: 'Responds second each round', emptyDesc: 'Examines second-order effects, technical constraints, and broader patterns across ChatGPT’s and Claude’s arguments.' },
  claude: { name: 'Claude', vendor: 'Anthropic', emptyTitle: 'Closes every round', emptyDesc: 'Stress-tests hidden premises, ethical edge cases, and premature consensus with direct counter-arguments.' }
};

const STATUS_LABELS = {
  idle: 'Ready',
  running: 'Debating',
  summarizing: 'Summarizing',
  paused: 'Paused',
  stopped: 'Stopped',
  completed: 'Completed'
};

const MODE_LABELS = {
  critical_debate: 'Critical Debate',
  socratic_inquiry: 'Socratic Inquiry',
  strategic_council: 'Strategic Council',
  red_team: 'Red Team Challenge'
};

const state = {
  status: null,
  usage: null,
  conversation: null,
  conversationsList: [],
  view: 'split',
  unsubscribeSse: null
};

const el = {};

function cacheElements() {
  const ids = [
    'topbarProviders', 'btnHistory', 'btnSettings', 'btnTheme', 'iconThemeSun', 'iconThemeMoon',
    'setupBanner', 'setupBannerText', 'btnOpenSetupGuide',
    'alertBanner', 'alertBannerTitle', 'alertBannerMessage', 'btnCloseAlert',
    'debateForm', 'topicInput', 'starterRow', 'roundsSelect', 'modeSelect',
    'btnToggleAdvanced', 'advancedOptions', 'contextInput', 'maxTokensSelect',
    'summaryAgentSelect', 'autoSummarizeCheck',
    'btnStart', 'btnPause', 'btnResume', 'btnStop', 'btnSummarize', 'btnNewDebate',
    'sessionStatusBadge', 'progressText', 'sessionTokensText', 'progressFill',
    'activeTopicCard', 'activeTopicTitle', 'activeTopicContext',
    'panelsStage', 'timelineStage', 'timelineEmpty', 'timelineList',
    'btnJumpSummary', 'btnExportMd',
    'summarySection', 'summaryMeta', 'summaryBody', 'btnCopySummary', 'btnDownloadJson',
    'footerUsageText',
    'historyBackdrop', 'historyDrawer', 'btnCloseHistory', 'historySearch', 'historyList',
    'settingsBackdrop', 'settingsModal', 'btnCloseSettings',
    'modalProviderList', 'modalUsageMeters', 'adminTokenSection', 'adminTokenInput', 'btnSaveAdminToken'
  ];
  for (const id of ids) {
    el[id] = document.getElementById(id);
  }
}

function cap(str) {
  return str.charAt(0).toUpperCase() + str.slice(1);
}

function formatNumber(n) {
  return Number(n || 0).toLocaleString();
}

function formatDate(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return iso;
  }
}

function showAlert(title, message) {
  el.alertBannerTitle.textContent = title;
  el.alertBannerMessage.textContent = message;
  el.alertBanner.classList.remove('hidden');
}

function hideAlert() {
  el.alertBanner.classList.add('hidden');
}

function initTheme() {
  let saved = null;
  try {
    saved = localStorage.getItem('ai_trinity_theme');
  } catch {
    // ignore
  }
  const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  const theme = saved || (prefersDark ? 'dark' : 'light');
  applyTheme(theme);
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const isDark = theme === 'dark';
  el.iconThemeSun.classList.toggle('hidden', isDark);
  el.iconThemeMoon.classList.toggle('hidden', !isDark);
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', isDark ? '#121211' : '#F4F2EC');
}

function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme') || 'light';
  const next = current === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  try {
    localStorage.setItem('ai_trinity_theme', next);
  } catch {
    // ignore
  }
}

/* -------------------------------------------------------------------------- */
/* Provider Readiness & Usage Rendering                                       */
/* -------------------------------------------------------------------------- */

function renderProviderStatus() {
  if (!state.status) return;
  const providers = state.status.providers || [];
  const missing = providers.filter((p) => !p.configured);

  // Topbar pills
  el.topbarProviders.innerHTML = providers
    .map((p) => {
      const cls = p.configured ? 'ready' : 'missing';
      const label = p.configured ? 'Ready' : 'No key';
      return `<span class="provider-pill ${cls}" title="${escapeHtml(`${p.vendor} · ${p.model}`)}">
        <span class="provider-dot provider-dot-${escapeHtml(p.id)}"></span>
        <span>${escapeHtml(p.name)}</span>
        <span class="mono-micro">${label}</span>
      </span>`;
    })
    .join('');

  // Panel model labels
  for (const p of providers) {
    const modelEl = document.getElementById(`model${cap(p.id)}`);
    if (modelEl) {
      modelEl.textContent = p.configured ? p.model : `${p.envVar} missing`;
    }
  }

  // Setup warning banner
  if (missing.length > 0) {
    el.setupBanner.classList.remove('hidden');
    const names = missing.map((p) => `${p.name} (${p.envVar})`).join(', ');
    el.setupBannerText.innerHTML = `Missing server-side API credentials for: <strong>${escapeHtml(names)}</strong>. Add them to your <code>.env</code> file and restart the server. No responses are simulated.`;
  } else {
    el.setupBanner.classList.add('hidden');
  }

  // Modal provider cards
  el.modalProviderList.innerHTML = providers
    .map((p) => {
      const chipCls = p.configured ? 'ok' : 'warn';
      const chipText = p.configured ? 'Configured' : 'Key Missing';
      const extra = p.apiMode ? ` · ${p.apiMode}` : p.apiVersion ? ` · v${p.apiVersion}` : '';
      return `<div class="provider-row">
        <div class="provider-row-info">
          <span class="provider-row-name">${escapeHtml(p.name)} <span class="mono-micro">(${escapeHtml(p.vendor)})</span></span>
          <span class="provider-row-model">${escapeHtml(p.model + extra)} · ${escapeHtml(p.envVar)}</span>
        </div>
        <span class="status-chip ${chipCls}">${chipText}</span>
      </div>`;
    })
    .join('');

  // Admin token input section
  el.adminTokenSection.classList.toggle('hidden', !state.status.adminAuthRequired);
  if (state.status.adminAuthRequired) {
    el.adminTokenInput.value = getStoredAdminToken();
  }
}

function renderUsage() {
  const usage = state.usage;
  const limits = state.status?.limits;
  if (!usage || !limits) return;

  el.footerUsageText.textContent = `Daily usage: ${formatNumber(usage.requests)} / ${formatNumber(limits.maxDailyRequests)} req · ${formatNumber(usage.totalTokens)} tokens`;

  const reqPct = Math.min(100, Math.round((usage.requests / Math.max(1, limits.maxDailyRequests)) * 100));
  const tokPct = Math.min(100, Math.round((usage.totalTokens / Math.max(1, limits.maxDailyTokens)) * 100));

  el.modalUsageMeters.innerHTML = `
    <div class="meter">
      <div class="meter-head">
        <span>API Requests (${escapeHtml(usage.day)})</span>
        <span class="mono-micro">${formatNumber(usage.requests)} / ${formatNumber(limits.maxDailyRequests)} (${reqPct}%)</span>
      </div>
      <progress class="meter-progress" max="100" value="${reqPct}" aria-label="Daily API request usage"></progress>
    </div>
    <div class="meter">
      <div class="meter-head">
        <span>Total Tokens (${escapeHtml(usage.day)})</span>
        <span class="mono-micro">${formatNumber(usage.totalTokens)} / ${formatNumber(limits.maxDailyTokens)} (${tokPct}%)</span>
      </div>
      <progress class="meter-progress" max="100" value="${tokPct}" aria-label="Daily token usage"></progress>
    </div>
  `;
}

/* -------------------------------------------------------------------------- */
/* Debate View, Panels, Timeline & Summary Rendering                          */
/* -------------------------------------------------------------------------- */

function setView(view) {
  state.view = view;
  const isTimeline = view === 'timeline';

  el.panelsStage.classList.toggle('hidden', isTimeline);
  el.timelineStage.classList.toggle('hidden', !isTimeline);

  el.panelsStage.classList.remove('view-split', 'view-chatgpt', 'view-gemini', 'view-claude');
  if (!isTimeline) {
    el.panelsStage.classList.add(`view-${view}`);
  }

  for (const btn of document.querySelectorAll('.tab-btn')) {
    const active = btn.dataset.view === view;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  }
}

function renderControlsAndProgress() {
  const conv = state.conversation;
  const status = conv ? conv.status : 'idle';
  const plannedRounds = conv ? conv.rounds : Number(el.roundsSelect.value || 3);
  const totalPlannedTurns = plannedRounds * 3;
  const completedTurns = conv ? conv.messages.length : 0;
  const currentRound = conv ? conv.currentRound : 0;
  const isBusy = status === 'running' || status === 'summarizing';

  el.sessionStatusBadge.className = `session-badge status-${status}`;
  el.sessionStatusBadge.textContent = STATUS_LABELS[status] || status;

  el.progressText.textContent = `Round ${currentRound} / ${plannedRounds} · Turn ${completedTurns} / ${totalPlannedTurns}`;
  el.sessionTokensText.textContent = `${formatNumber(conv?.usage?.totalTokens || 0)} tokens`;

  const pct = totalPlannedTurns > 0 ? Math.min(100, Math.round((completedTurns / totalPlannedTurns) * 100)) : 0;
  el.progressFill.value = pct;

  // Rotation nodes highlighting
  for (const id of AGENTS) {
    const node = document.getElementById(`rotNode${cap(id)}`);
    if (!node) continue;
    node.classList.toggle('speaking', Boolean(conv && conv.activeAgent === id && isBusy));
  }

  // Admin transport buttons
  el.btnStart.classList.toggle('hidden', Boolean(conv));
  el.btnPause.classList.toggle('hidden', status !== 'running');
  el.btnResume.classList.toggle('hidden', status !== 'paused');
  el.btnStop.classList.toggle('hidden', !(status === 'running' || status === 'paused'));
  el.btnSummarize.classList.toggle(
    'hidden',
    !conv || completedTurns === 0 || isBusy || status === 'summarizing'
  );
  el.btnSummarize.querySelector('span').textContent = conv?.summary
    ? 'Re-summarize'
    : 'Summarize';
  el.btnNewDebate.classList.toggle('hidden', !conv);

  // Lock composer while active conversation is loaded
  el.topicInput.disabled = Boolean(conv);
  el.starterRow.classList.toggle('hidden', Boolean(conv));
  el.roundsSelect.disabled = Boolean(conv);
  el.modeSelect.disabled = Boolean(conv);
  el.contextInput.disabled = Boolean(conv);
  el.maxTokensSelect.disabled = Boolean(conv);
  el.summaryAgentSelect.disabled = Boolean(conv);
  el.autoSummarizeCheck.disabled = Boolean(conv);

  // Export & summary jump buttons
  el.btnExportMd.classList.toggle('hidden', !conv || completedTurns === 0);
  el.btnJumpSummary.classList.toggle('hidden', !conv?.summary);

  // Active topic card
  if (conv) {
    el.activeTopicCard.classList.remove('hidden');
    el.activeTopicTitle.textContent = conv.topic;
    if (conv.context) {
      el.activeTopicContext.classList.remove('hidden');
      el.activeTopicContext.textContent = `Context: ${conv.context}`;
    } else {
      el.activeTopicContext.classList.add('hidden');
    }
  } else {
    el.activeTopicCard.classList.add('hidden');
  }
}

function renderPanels() {
  const conv = state.conversation;
  const messages = conv?.messages || [];
  const providersById = Object.fromEntries(
    (state.status?.providers || []).map((p) => [p.id, p])
  );

  for (const agentId of AGENTS) {
    const bodyEl = document.getElementById(`body${cap(agentId)}`);
    const statusEl = document.getElementById(`status${cap(agentId)}`);
    const statsEl = document.getElementById(`stats${cap(agentId)}`);
    const agentMessages = messages.filter((m) => m.agentId === agentId);
    const agentTokens = agentMessages.reduce((sum, m) => sum + (m.usage?.totalTokens || 0), 0);

    statsEl.textContent = `${agentMessages.length} ${agentMessages.length === 1 ? 'turn' : 'turns'} · ${formatNumber(agentTokens)} tok`;

    const isThinking =
      conv &&
      (conv.status === 'running' || conv.status === 'summarizing') &&
      conv.activeAgent === agentId;
    const hasAgentError = conv?.lastError?.agentId === agentId;
    const isConfigured = providersById[agentId]?.configured ?? true;

    statusEl.className = 'agent-status-pill';
    if (isThinking) {
      statusEl.classList.add('thinking');
      statusEl.textContent = conv.status === 'summarizing' ? 'Summarizing' : 'Thinking';
    } else if (hasAgentError) {
      statusEl.classList.add('error');
      statusEl.textContent = 'Error';
    } else if (!isConfigured && !conv) {
      statusEl.textContent = 'No API key';
    } else if (agentMessages.length > 0) {
      statusEl.textContent = `Round ${agentMessages[agentMessages.length - 1].round}`;
    } else {
      statusEl.textContent = 'Standby';
    }

    const parts = [];
    if (agentMessages.length === 0 && !isThinking && !hasAgentError) {
      const info = AGENT_LABELS[agentId];
      parts.push(`<div class="panel-empty">
        <p class="empty-title">${escapeHtml(info.emptyTitle)}</p>
        <p class="empty-desc">${escapeHtml(info.emptyDesc)}</p>
      </div>`);
    } else {
      for (const msg of agentMessages) {
        const latencySec = msg.latencyMs ? `${(msg.latencyMs / 1000).toFixed(1)}s` : '';
        const tokLabel = msg.usage?.totalTokens ? `${formatNumber(msg.usage.totalTokens)} tok` : '';
        const metaStats = [latencySec, tokLabel].filter(Boolean).join(' · ');
        parts.push(`<article class="turn-card agent-${escapeHtml(agentId)}" data-msg-id="${escapeHtml(msg.id)}">
          <div class="turn-card-header">
            <span class="turn-round-tag">Round ${msg.round} · Turn ${msg.turnNumber}</span>
            <span class="turn-meta-stats">${escapeHtml(metaStats)}</span>
          </div>
          <div class="markdown-body">${renderMarkdown(msg.content)}</div>
        </article>`);
      }

      if (isThinking) {
        const label =
          conv.status === 'summarizing'
            ? `${AGENT_LABELS[agentId].name} is synthesizing the final discussion summary…`
            : `${AGENT_LABELS[agentId].name} is reviewing prior turns and crafting a response…`;
        parts.push(`<div class="thinking-card" role="status">
          <span class="typing-dots" aria-hidden="true"><span></span><span></span><span></span></span>
          <span>${escapeHtml(label)}</span>
        </div>`);
      }

      if (hasAgentError) {
        parts.push(`<div class="panel-error-card" role="alert">
          <strong>${escapeHtml(conv.lastError.code || 'API Error')}</strong>
          <span>${escapeHtml(conv.lastError.message)}</span>
        </div>`);
      }
    }

    bodyEl.innerHTML = parts.join('');
    if (isThinking || agentMessages.length > 0) {
      bodyEl.scrollTop = bodyEl.scrollHeight;
    }
  }
}

function renderTimeline() {
  const messages = state.conversation?.messages || [];
  el.timelineEmpty.classList.toggle('hidden', messages.length > 0);
  if (messages.length === 0) {
    el.timelineList.innerHTML = '';
    return;
  }

  el.timelineList.innerHTML = messages
    .map((msg) => {
      const latencySec = msg.latencyMs ? `${(msg.latencyMs / 1000).toFixed(1)}s` : '';
      const tokLabel = msg.usage?.totalTokens ? `${formatNumber(msg.usage.totalTokens)} tok` : '';
      const meta = [`Round ${msg.round}`, `Turn ${msg.turnNumber}`, latencySec, tokLabel]
        .filter(Boolean)
        .join(' · ');
      return `<article class="timeline-card agent-${escapeHtml(msg.agentId)}">
        <header class="timeline-card-header">
          <div class="timeline-card-title">
            <span class="rot-dot dot-${escapeHtml(msg.agentId)}"></span>
            <span>${escapeHtml(msg.agentName)}</span>
            <span class="mono-micro">${escapeHtml(msg.vendor)}</span>
          </div>
          <span class="mono-micro">${escapeHtml(meta)}</span>
        </header>
        <div class="timeline-card-body markdown-body">${renderMarkdown(msg.content)}</div>
      </article>`;
    })
    .join('');
}

function renderSummary() {
  const summary = state.conversation?.summary;
  if (!summary) {
    el.summarySection.classList.add('hidden');
    return;
  }
  el.summarySection.classList.remove('hidden');
  el.summaryMeta.textContent = `Synthesized by ${summary.agentName} (${summary.vendor} · ${summary.model}) · ${formatNumber(summary.usage?.totalTokens || 0)} tokens · ${formatDate(summary.createdAt)}`;
  el.summaryBody.innerHTML = renderMarkdown(summary.content);
}

function renderAll() {
  renderProviderStatus();
  renderUsage();
  renderControlsAndProgress();
  renderPanels();
  renderTimeline();
  renderSummary();
}

/* -------------------------------------------------------------------------- */
/* SSE Streaming & Actions                                                    */
/* -------------------------------------------------------------------------- */

function disconnectSse() {
  if (state.unsubscribeSse) {
    state.unsubscribeSse();
    state.unsubscribeSse = null;
  }
}

function connectSse(conversationId) {
  disconnectSse();
  state.unsubscribeSse = api.subscribeEvents(conversationId, {
    snapshot: ({ conversation, usage }) => {
      state.conversation = conversation;
      if (usage) state.usage = usage;
      renderAll();
    },
    state: (patch) => {
      if (!state.conversation || state.conversation.id !== patch.id) return;
      Object.assign(state.conversation, patch);
      renderControlsAndProgress();
      renderPanels();
    },
    message: ({ message, conversationState }) => {
      if (!state.conversation) return;
      if (!state.conversation.messages.some((m) => m.id === message.id)) {
        state.conversation.messages.push(message);
      }
      if (conversationState) {
        state.conversation.currentRound = conversationState.currentRound;
        state.conversation.nextTurnIndex = conversationState.nextTurnIndex;
        state.conversation.usage = conversationState.usage;
      }
      renderControlsAndProgress();
      renderPanels();
      renderTimeline();
    },
    summary: ({ summary }) => {
      if (!state.conversation) return;
      state.conversation.summary = summary;
      renderControlsAndProgress();
      renderSummary();
    },
    error: (errPayload) => {
      if (state.conversation) {
        state.conversation.lastError = errPayload;
      }
      showAlert(
        errPayload.agentName ? `${errPayload.agentName} Error (${errPayload.code || 'ERROR'})` : 'Debate Paused',
        errPayload.message || 'An upstream API error occurred.'
      );
      renderPanels();
    },
    usage: (usage) => {
      state.usage = usage;
      renderUsage();
    }
  });
}

async function handleStartDebate(event) {
  event.preventDefault();
  hideAlert();

  const topic = el.topicInput.value.trim();
  if (topic.length < 4) {
    showAlert('Topic required', 'Please enter a question or topic (at least 4 characters) to begin.');
    el.topicInput.focus();
    return;
  }

  el.btnStart.disabled = true;
  try {
    const payload = {
      topic,
      context: el.contextInput.value.trim(),
      rounds: Number(el.roundsSelect.value),
      mode: el.modeSelect.value,
      maxOutputTokens: Number(el.maxTokensSelect.value),
      summaryAgent: el.summaryAgentSelect.value,
      autoSummarize: el.autoSummarizeCheck.checked
    };

    const data = await api.createConversation(payload);
    state.conversation = data.conversation;
    state.usage = data.usage || state.usage;
    renderAll();
    connectSse(state.conversation.id);
  } catch (err) {
    if (err.code === 'MISSING_API_KEYS') {
      openSettings();
    }
    showAlert('Could not start debate', err.message);
  } finally {
    el.btnStart.disabled = false;
  }
}

async function handlePause() {
  if (!state.conversation) return;
  hideAlert();
  el.btnPause.disabled = true;
  try {
    const res = await api.pauseConversation(state.conversation.id);
    if (res.conversation) {
      state.conversation = res.conversation;
      renderAll();
    }
  } catch (err) {
    showAlert('Pause failed', err.message);
  } finally {
    el.btnPause.disabled = false;
  }
}

async function handleResume() {
  if (!state.conversation) return;
  hideAlert();
  el.btnResume.disabled = true;
  try {
    const res = await api.resumeConversation(state.conversation.id);
    if (res.conversation) {
      state.conversation = res.conversation;
      renderAll();
    }
    connectSse(state.conversation.id);
  } catch (err) {
    showAlert('Resume failed', err.message);
  } finally {
    el.btnResume.disabled = false;
  }
}

async function handleStop() {
  if (!state.conversation) return;
  hideAlert();
  el.btnStop.disabled = true;
  try {
    const res = await api.stopConversation(state.conversation.id);
    if (res.conversation) {
      state.conversation = res.conversation;
      renderAll();
    }
  } catch (err) {
    showAlert('Stop failed', err.message);
  } finally {
    el.btnStop.disabled = false;
  }
}

async function handleSummarize() {
  if (!state.conversation) return;
  hideAlert();
  el.btnSummarize.disabled = true;
  try {
    const res = await api.summarizeConversation(
      state.conversation.id,
      el.summaryAgentSelect.value
    );
    state.conversation = res.conversation;
    state.usage = res.usage || state.usage;
    renderAll();
    el.summarySection.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    showAlert('Summary failed', err.message);
  } finally {
    el.btnSummarize.disabled = false;
  }
}

function handleNewDebate() {
  disconnectSse();
  hideAlert();
  state.conversation = null;
  el.topicInput.value = '';
  el.contextInput.value = '';
  renderAll();
  el.topicInput.focus();
}

/* -------------------------------------------------------------------------- */
/* History Drawer                                                             */
/* -------------------------------------------------------------------------- */

async function openHistory() {
  el.historyBackdrop.classList.remove('hidden');
  el.historyDrawer.classList.remove('hidden');
  try {
    const data = await api.listConversations();
    state.conversationsList = data.conversations || [];
    if (data.usage) state.usage = data.usage;
    renderUsage();
    renderHistoryList();
  } catch (err) {
    el.historyList.innerHTML = `<div class="history-empty">${escapeHtml(err.message)}</div>`;
  }
}

function closeHistory() {
  el.historyBackdrop.classList.add('hidden');
  el.historyDrawer.classList.add('hidden');
}

function renderHistoryList() {
  const query = el.historySearch.value.trim().toLowerCase();
  const filtered = state.conversationsList.filter((item) =>
    !query || item.topic.toLowerCase().includes(query)
  );

  if (filtered.length === 0) {
    el.historyList.innerHTML = `<div class="history-empty">${query ? 'No matching debates found.' : 'No saved conversations yet.'}</div>`;
    return;
  }

  el.historyList.innerHTML = filtered
    .map((item) => {
      const modeName = MODE_LABELS[item.mode] || item.mode;
      const summaryBadge = item.hasSummary ? '· Summary ready' : '';
      return `<div class="history-item" data-id="${escapeHtml(item.id)}">
        <div class="history-item-topic" data-action="load">${escapeHtml(item.topic)}</div>
        <div class="history-item-meta">
          <span class="session-badge status-${escapeHtml(item.status)}">${escapeHtml(STATUS_LABELS[item.status] || item.status)}</span>
          <span>${escapeHtml(modeName)}</span>
          <span>${item.completedTurns}/${item.totalPlannedTurns} turns</span>
          <span>${formatNumber(item.totalTokens)} tok ${summaryBadge}</span>
        </div>
        <div class="history-item-actions">
          <span class="mono-micro">${escapeHtml(formatDate(item.updatedAt))}</span>
          <div class="history-btn-group">
            <button type="button" class="btn btn-secondary btn-sm" data-action="load">Open</button>
            <button type="button" class="btn btn-danger btn-sm" data-action="delete">Delete</button>
          </div>
        </div>
      </div>`;
    })
    .join('');
}

async function handleHistoryClick(event) {
  const actionBtn = event.target.closest('[data-action]');
  if (!actionBtn) return;
  const itemEl = actionBtn.closest('.history-item');
  if (!itemEl) return;
  const id = itemEl.dataset.id;
  const action = actionBtn.dataset.action;

  if (action === 'load') {
    try {
      const data = await api.getConversation(id);
      state.conversation = data.conversation;
      state.usage = data.usage || state.usage;
      closeHistory();
      renderAll();
      if (state.conversation.status === 'running' || state.conversation.status === 'summarizing') {
        connectSse(id);
      } else {
        disconnectSse();
      }
    } catch (err) {
      showAlert('Failed to load conversation', err.message);
    }
  } else if (action === 'delete') {
    try {
      await api.deleteConversation(id);
      state.conversationsList = state.conversationsList.filter((c) => c.id !== id);
      if (state.conversation?.id === id) {
        disconnectSse();
        state.conversation = null;
        renderAll();
      }
      renderHistoryList();
    } catch (err) {
      showAlert('Delete failed', err.message);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Settings Modal & Export                                                    */
/* -------------------------------------------------------------------------- */

function openSettings() {
  renderProviderStatus();
  renderUsage();
  el.settingsBackdrop.classList.remove('hidden');
  el.settingsModal.classList.remove('hidden');
}

function closeSettings() {
  el.settingsBackdrop.classList.add('hidden');
  el.settingsModal.classList.add('hidden');
}

function buildMarkdownTranscript(conv) {
  const lines = [
    `# AI TRINITY Debate: ${conv.topic}`,
    '',
    `- **Mode:** ${MODE_LABELS[conv.mode] || conv.mode}`,
    `- **Status:** ${STATUS_LABELS[conv.status] || conv.status}`,
    `- **Rounds:** ${conv.rounds} (${conv.messages.length} completed turns)`,
    `- **Total Tokens:** ${formatNumber(conv.usage?.totalTokens || 0)}`,
    `- **Created:** ${conv.createdAt}`,
    ''
  ];

  if (conv.context) {
    lines.push('## Context', '', conv.context, '');
  }

  lines.push('## Transcript', '');
  for (const msg of conv.messages) {
    lines.push(
      `### Round ${msg.round} · Turn ${msg.turnNumber} — ${msg.agentName} (${msg.vendor} · ${msg.model})`,
      '',
      msg.content.trim(),
      ''
    );
  }

  if (conv.summary) {
    lines.push(
      '---',
      '',
      `# Final Discussion Summary`,
      `*Synthesized by ${conv.summary.agentName} (${conv.summary.vendor} · ${conv.summary.model})*`,
      '',
      conv.summary.content.trim(),
      ''
    );
  }

  return lines.join('\n');
}

function triggerDownload(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/* -------------------------------------------------------------------------- */
/* Initialization                                                             */
/* -------------------------------------------------------------------------- */

function bindEvents() {
  el.btnTheme.addEventListener('click', toggleTheme);
  el.btnCloseAlert.addEventListener('click', hideAlert);

  el.debateForm.addEventListener('submit', handleStartDebate);
  el.btnPause.addEventListener('click', handlePause);
  el.btnResume.addEventListener('click', handleResume);
  el.btnStop.addEventListener('click', handleStop);
  el.btnSummarize.addEventListener('click', handleSummarize);
  el.btnNewDebate.addEventListener('click', handleNewDebate);

  el.btnToggleAdvanced.addEventListener('click', () => {
    const isHidden = el.advancedOptions.classList.toggle('hidden');
    el.btnToggleAdvanced.setAttribute('aria-expanded', String(!isHidden));
    el.btnToggleAdvanced.textContent = isHidden ? 'More options' : 'Fewer options';
  });

  const autoResizeTopic = () => {
    const val = el.topicInput.value || '';
    const charsPerLine = window.innerWidth < 640 ? 34 : 78;
    const estLines = val
      .split('\n')
      .reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / charsPerLine)), 0);
    el.topicInput.rows = Math.min(6, Math.max(2, estLines));
  };
  el.topicInput.addEventListener('input', autoResizeTopic);

  el.starterRow.addEventListener('click', (event) => {
    const chip = event.target.closest('.starter-chip');
    if (!chip) return;
    el.topicInput.value = chip.dataset.topic || '';
    autoResizeTopic();
    el.topicInput.focus();
  });

  for (const btn of document.querySelectorAll('.tab-btn')) {
    btn.addEventListener('click', () => setView(btn.dataset.view));
  }

  el.btnJumpSummary.addEventListener('click', () => {
    el.summarySection.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  el.btnExportMd.addEventListener('click', () => {
    if (!state.conversation) return;
    const md = buildMarkdownTranscript(state.conversation);
    triggerDownload(`ai-trinity-${state.conversation.id}.md`, md, 'text/markdown;charset=utf-8');
  });

  el.btnCopySummary.addEventListener('click', async () => {
    const content = state.conversation?.summary?.content;
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      const orig = el.btnCopySummary.textContent;
      el.btnCopySummary.textContent = 'Copied!';
      setTimeout(() => {
        el.btnCopySummary.textContent = orig;
      }, 1500);
    } catch {
      showAlert('Copy failed', 'Clipboard access was denied. Use Export .md instead.');
    }
  });

  el.btnDownloadJson.addEventListener('click', () => {
    if (!state.conversation) return;
    triggerDownload(
      `ai-trinity-${state.conversation.id}.json`,
      JSON.stringify(state.conversation, null, 2),
      'application/json;charset=utf-8'
    );
  });

  // History drawer
  el.btnHistory.addEventListener('click', openHistory);
  el.btnCloseHistory.addEventListener('click', closeHistory);
  el.historyBackdrop.addEventListener('click', closeHistory);
  el.historySearch.addEventListener('input', renderHistoryList);
  el.historyList.addEventListener('click', handleHistoryClick);

  // Settings modal
  el.btnSettings.addEventListener('click', openSettings);
  el.btnOpenSetupGuide.addEventListener('click', openSettings);
  el.btnCloseSettings.addEventListener('click', closeSettings);
  el.settingsBackdrop.addEventListener('click', closeSettings);
  el.btnSaveAdminToken.addEventListener('click', () => {
    setStoredAdminToken(el.adminTokenInput.value);
    const orig = el.btnSaveAdminToken.textContent;
    el.btnSaveAdminToken.textContent = 'Saved';
    setTimeout(() => {
      el.btnSaveAdminToken.textContent = orig;
    }, 1200);
  });

  // Keyboard Escape closes overlays
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeHistory();
      closeSettings();
    }
  });
}

async function init() {
  cacheElements();
  initTheme();
  bindEvents();

  try {
    const data = await api.getStatus();
    state.status = data;
    state.usage = data.usage;
    if (data.limits?.defaultRounds) {
      el.roundsSelect.value = String(data.limits.defaultRounds);
    }
    renderAll();
  } catch (err) {
    showAlert('Backend unreachable', `Could not connect to AI TRINITY server: ${err.message}`);
  }
}

init();
