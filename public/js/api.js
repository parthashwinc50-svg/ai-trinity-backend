const ADMIN_TOKEN_KEY = 'ai_trinity_admin_token';

export function getStoredAdminToken() {
  try {
    return sessionStorage.getItem(ADMIN_TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

export function setStoredAdminToken(token) {
  try {
    if (token) sessionStorage.setItem(ADMIN_TOKEN_KEY, token.trim());
    else sessionStorage.removeItem(ADMIN_TOKEN_KEY);
  } catch {
    // Ignore storage unavailability
  }
}

async function request(path, options = {}) {
  const headers = {
    ...(options.headers || {})
  };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const token = getStoredAdminToken();
  if (token) {
    headers['X-Admin-Token'] = token;
  }

  const response = await fetch(path, {
    ...options,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(data.error || `Request failed (HTTP ${response.status}).`);
    err.status = response.status;
    err.code = data.code;
    err.missingProviders = data.missingProviders;
    throw err;
  }
  return data;
}

export const api = {
  getStatus: () => request('/api/status'),
  listConversations: () => request('/api/conversations'),
  getConversation: (id) => request(`/api/conversations/${encodeURIComponent(id)}`),
  createConversation: (payload) =>
    request('/api/conversations', { method: 'POST', body: payload }),
  pauseConversation: (id) =>
    request(`/api/conversations/${encodeURIComponent(id)}/pause`, { method: 'POST' }),
  resumeConversation: (id) =>
    request(`/api/conversations/${encodeURIComponent(id)}/resume`, { method: 'POST' }),
  stopConversation: (id) =>
    request(`/api/conversations/${encodeURIComponent(id)}/stop`, { method: 'POST' }),
  summarizeConversation: (id, agent) =>
    request(`/api/conversations/${encodeURIComponent(id)}/summary`, {
      method: 'POST',
      body: { agent }
    }),
  deleteConversation: (id) =>
    request(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  subscribeEvents(conversationId, handlers) {
    const es = new EventSource(`/api/conversations/${encodeURIComponent(conversationId)}/events`);
    for (const [eventName, fn] of Object.entries(handlers)) {
      if (eventName === 'onError') continue;
      es.addEventListener(eventName, (event) => {
        try {
          fn(JSON.parse(event.data));
        } catch (err) {
          console.error('[sse] Failed parsing event:', eventName, err);
        }
      });
    }
    if (handlers.onError) {
      es.onerror = handlers.onError;
    }
    return () => es.close();
  }
};
