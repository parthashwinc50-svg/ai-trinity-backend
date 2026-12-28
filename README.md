# AI TRINITY

A mobile-first multi-agent AI debate platform that orchestrates structured, multi-round discussions between three independent AI agents in strict turn rotation:

**ChatGPT (OpenAI) → Gemini (Google) → Claude (Anthropic)**

Each agent receives the prior conversation history, challenges assumptions, disagrees constructively, answers questions from previous turns, and works toward a final executive summary.

> **Important:** All three integrations are genuine server-side REST API calls. **No responses are mocked or simulated.** Live provider calls must be tested with your own valid API keys configured in `.env`.

---

## Key Features

- **Strict Turn Rotation**: Automatically cycles `ChatGPT → Gemini → Claude` for a configurable number of rounds (1–10 by default, capped via `MAX_ROUNDS`).
- **Full Conversation Context**: Every turn passes the prior transcript (with speaker attribution, round, and turn numbers) within a configurable character budget (`maxHistoryCharsPerCall`).
- **Debate Modes**: *Critical Debate*, *Socratic Inquiry*, *Strategic Council*, and *Red Team Challenge*.
- **Admin Controls**: Start, Pause, Resume, Stop, Summarize / Re-summarize, and New Debate — backed by immediate `AbortController` cancellation.
- **Visually Distinct Panels**: Separate color-coded panels for ChatGPT (Emerald Slate), Gemini (Cobalt Azure), and Claude (Terracotta Sienna), plus a unified chronological **Timeline** view.
- **Mobile-First Responsive UI**: Side-by-side 3-column layout on desktop (`>= 1024px`) and crisp segmented tabs (`All` / `ChatGPT` / `Gemini` / `Claude` / `Timeline`) on mobile.
- **History & Summaries**: Persistent server-side JSON history drawer with search/open/delete, automated or on-demand Executive Synthesis summary, Copy Markdown, Export `.md`, and Export `.json`.
- **Security & Limits**:
  - Server-side API keys only — never exposed in frontend code or `/api/status`.
  - Secret redaction on errors and logs (`sk-...`, `AIza...`, `sk-ant-...`, `Bearer ...`).
  - Strict Content Security Policy (zero inline scripts or styles), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`.
  - XSS-safe Markdown renderer (escapes all HTML before formatting).
  - Sliding-window HTTP rate limiter, daily request & token usage budgets (UTC), request timeouts, and bounded retries for transient `429`/`5xx` errors.
  - Optional `ADMIN_TOKEN` protection for all mutating/control endpoints.
- **Zero External Runtime Dependencies**: Built with pure Node.js 22 ES modules (`http`, `fs/promises`, `crypto`, native `fetch`, `node:test`).

---

## Project Structure

```text
ai-trinity/
├── package.json
├── .env.example
├── .gitignore
├── README.md
├── src/
│   ├── config.js              # .env loader, clamped limits, safe public status projection
│   ├── security.js            # Secret redaction, rate limiter, admin token check, validation, CSP headers
│   ├── store.js               # Atomic JSON persistence for conversations & daily usage meters
│   ├── prompts.js             # Debate personas, mode directives, transcript budget formatter, summary prompt
│   ├── orchestrator.js        # Turn-rotation state machine, SSE streaming, pause/resume/stop, summaries
│   ├── server.js              # HTTP + SSE API server & static file server
│   └── providers/
│       ├── index.js           # Timeout, abort propagation, transient retry & secret-redacted error dispatch
│       ├── errors.js          # HTTP error classification (401, 403, 404, 429, 5xx)
│       ├── openai.js          # OpenAI REST adapter (Responses API default, optional Chat Completions)
│       ├── gemini.js          # Google Gemini v1beta generateContent adapter (x-goog-api-key header)
│       └── claude.js          # Anthropic Messages API adapter (2026-10-21 Bearer / 2023-06-01 x-api-key)
├── public/
│   ├── index.html             # Semantic, mobile-first HTML5 interface
│   ├── favicon.svg            # Three-dot Trinity emblem favicon
│   ├── css/
│   │   └── styles.css         # Warm alabaster editorial light theme + warm charcoal dark mode
│   └── js/
│       ├── api.js             # Client API wrapper & SSE subscriber (zero keys)
│       ├── markdown.js        # XSS-safe Markdown renderer
│       └── app.js             # UI controller for panels, mobile tabs, controls, history & settings
└── test/
    ├── unit.test.js           # Unit tests for config, redaction, rate limiter, prompts, adapters & store
    └── integration.test.js    # HTTP integration tests with injected test fetch (no live keys needed)
```

---

## Setup & Configuration

### 1. Requirements
- **Node.js 20+** (tested on Node.js `v22.23.5`)
- Valid API keys for all three providers:
  1. **OpenAI (ChatGPT)**: <https://platform.openai.com/api-keys>
  2. **Google (Gemini)**: <https://aistudio.google.com/api-keys>
  3. **Anthropic (Claude)**: <https://console.anthropic.com/settings/keys>

### 2. Configure `.env`
Copy the template file and fill in your credentials on the server:

```bash
cd ai-trinity
cp .env.example .env
```

Edit `.env`:

```env
OPENAI_API_KEY=sk-...
OPENAI_MODEL=gpt-5.4-mini
OPENAI_API_MODE=responses

GEMINI_API_KEY=AIza...
GEMINI_MODEL=gemini-3.8-flash

ANTHROPIC_API_KEY=sk-ant-...
ANTHROPIC_MODEL=claude-sonnet-5-5
ANTHROPIC_VERSION=2026-10-21
```

> **Provider API notes:**
> - **OpenAI**: Uses `POST https://api.openai.com/v1/responses` with `store: false` by default. Set `OPENAI_API_MODE=chat_completions` if you use an older endpoint or OpenAI-compatible gateway.
> - **Gemini**: Sends the key in the `x-goog-api-key` header (never in the URL query string). Ensure your Gemini API key has the required restrictions configured in Google AI Studio.
> - **Claude**: Defaults to `anthropic-version: 2026-10-21` using `Authorization: Bearer` and omitting `temperature`/`top_p`/`top_k` (which `2026-10-21` rejects with HTTP 400). Set `ANTHROPIC_VERSION=2023-06-01` if targeting a legacy proxy expecting `x-api-key`.
> - **Model IDs**: Update `OPENAI_MODEL`, `GEMINI_MODEL`, or `ANTHROPIC_MODEL` in `.env` if your account has access to different model snapshots.

### 3. Run the Application

```bash
# Production start
npm start

# Development auto-reload
npm run dev
```

Open `http://<host-ip>:3000` (or `http://127.0.0.1:3000` on the same computer). By default the server listens on `HOST=0.0.0.0` so it is reachable from other devices on the same Wi-Fi LAN (such as an Android phone running Chrome) or through a port-forward / reverse proxy.

To open it on an **Android phone on the same Wi-Fi network**:
1. Find your computer's local IP (`ipconfig` on Windows, `ip addr` on Linux, `ipconfig getifaddr en0` on macOS).
2. Allow TCP port `3000` through your OS firewall if prompted.
3. Open `http://<YOUR-COMPUTER-LAN-IP>:3000` in Android Chrome.

---

## Automated Tests

Run the unit and integration suite (uses injected test fetch functions — makes no live billable API calls):

```bash
npm test
```

## Optional Security Hardening

To restrict debate creation and control endpoints (Pause/Resume/Stop/Summarize/Delete), set `ADMIN_TOKEN` in `.env`:

```env
ADMIN_TOKEN=replace-with-a-strong-random-token
```

Then enter the token inside the **Limits** modal in the UI (stored only in that browser tab’s `sessionStorage`).
