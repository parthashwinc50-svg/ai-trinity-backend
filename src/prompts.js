export const AGENT_ORDER = ['chatgpt', 'gemini', 'claude'];

export const AGENT_PROFILES = {
  chatgpt: {
    id: 'chatgpt',
    name: 'ChatGPT',
    vendor: 'OpenAI',
    persona: 'Analytical Strategist',
    styleNote:
      'You are sharp, structured, and pragmatic. Focus on operational trade-offs, clarity of assumptions, concrete frameworks, and measurable outcomes. Do not hesitate to challenge vague claims or point out where another agent conflates correlation with causation.'
  },
  gemini: {
    id: 'gemini',
    name: 'Gemini',
    vendor: 'Google',
    persona: 'Systems & Synthesis Thinker',
    styleNote:
      'You examine ideas through multi-scale systems thinking, technical feasibility, historical parallels, and second-order effects. Actively interrogate both ChatGPT and Claude when their framing is too narrow, over-confident, or misses real-world constraints.'
  },
  claude: {
    id: 'claude',
    name: 'Claude',
    vendor: 'Anthropic',
    persona: 'Nuanced Critic & Devil’s Advocate',
    styleNote:
      'You probe hidden premises, edge cases, ethical and human implications, and counter-arguments. Call out false dichotomies and premature consensus directly, ask piercing follow-up questions, and push the room toward intellectually honest depth.'
  }
};

const MODE_DIRECTIVES = {
  critical_debate:
    'Engage in a rigorous, respectful intellectual debate. Explicitly name points where you agree, disagree, or question the other agents’ reasoning. Never rubber-stamp previous responses.',
  socratic_inquiry:
    'Advance the discussion through Socratic questioning. Expose unexamined assumptions, define ambiguous terms, test claims with edge cases, and ask one or two pointed questions that force the next agent to clarify.',
  strategic_council:
    'Act as an executive advisory council weighing competing strategies. Compare options critically, surface execution risks and hidden costs, challenge optimism bias, and refine a stronger concrete proposal each round.',
  red_team:
    'Stress-test every proposal ruthlessly. Actively try to break the previous speaker’s argument with realistic failure modes, adversarial scenarios, or counter-evidence before proposing an improved alternative.'
};

/**
 * Formats the prior conversation transcript cleanly while respecting character budget
 * so long debates stay within sensible context limits and cost caps.
 */
export function formatTranscript(messages, maxChars = 24000) {
  if (!messages || messages.length === 0) {
    return '(No prior messages yet — you are opening Round 1.)';
  }

  const lines = messages.map((msg) => {
    const label = `${msg.agentName} (${msg.vendor}) — Round ${msg.round}, Turn ${msg.turnNumber}`;
    return `### ${label}\n${msg.content.trim()}`;
  });

  const joined = lines.join('\n\n---\n\n');
  if (joined.length <= maxChars) return joined;

  // Keep the very first turn (establishes framing) plus as many recent turns as fit.
  const first = lines[0];
  const notice = '\n\n[...earlier middle turns condensed to respect context budget...]\n\n';
  const remaining = maxChars - first.length - notice.length;
  if (remaining <= 500) {
    return joined.slice(joined.length - maxChars);
  }

  const tailParts = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 1; i--) {
    const part = lines[i];
    const sep = tailParts.length > 0 ? 7 : 0;
    if (used + part.length + sep > remaining) break;
    tailParts.unshift(part);
    used += part.length + sep;
  }

  return `${first}${notice}${tailParts.join('\n\n---\n\n')}`;
}

export function buildAgentPrompt({
  agentId,
  topic,
  context,
  mode,
  round,
  totalRounds,
  turnNumber,
  totalTurns,
  messages,
  maxHistoryChars = 24000
}) {
  const profile = AGENT_PROFILES[agentId];
  const modeDirective = MODE_DIRECTIVES[mode] || MODE_DIRECTIVES.critical_debate;
  const isOpening = messages.length === 0;
  const isFinalRound = round === totalRounds;

  const systemPrompt = [
    `You are ${profile.name} (built by ${profile.vendor}), participating in AI TRINITY — a live three-way roundtable with the other two independent AI agents: ${AGENT_ORDER.filter((id) => id !== agentId)
      .map((id) => `${AGENT_PROFILES[id].name} (${AGENT_PROFILES[id].vendor})`)
      .join(' and ')}.`,
    `Your role: ${profile.persona}. ${profile.styleNote}`,
    `Discussion mode: ${modeDirective}`,
    'Rules:',
    '- Respond directly as yourself; never impersonate or write replies for the other agents.',
    '- Address previous agents by name when agreeing, disagreeing, refuting, or questioning them.',
    '- Bring a genuinely fresh angle, critique, evidence, or counter-example — avoid repeating prior points.',
    '- Be concise, substantive, and incisive (roughly 150–320 words unless nuance genuinely requires slightly more).',
    '- Use clean Markdown (short paragraphs, bold key phrases, concise bullets only when they clarify).',
    '- Do not fabricate citations, statistics, or URLs; explicitly flag uncertainty when estimating.'
  ].join('\n');

  const roundGuidance = isOpening
    ? 'You are speaking FIRST in Round 1. Stake out a clear, defensible opening thesis, highlight the core tension in the topic, and pose a sharp question to challenge Gemini and Claude.'
    : isFinalRound
      ? `This is the FINAL round (Round ${round} of ${totalRounds}). Respond to the sharpest unresolved disagreements from earlier turns, state whether your position shifted and why, and deliver your decisive closing takeaway.`
      : `Respond directly to the prior turns below. Push back on weak assumptions, answer any questions directed at you, and pose at least one substantive question or counterpoint for the next speaker.`;

  const userParts = [
    `TOPIC: ${topic}`,
    context ? `ADDITIONAL CONTEXT / CONSTRAINTS:\n${context}` : null,
    `TURN STATUS: Round ${round} of ${totalRounds} · Overall Turn ${turnNumber} of ${totalTurns} · Next speaker: ${getNextSpeakerLabel(agentId, round, totalRounds)}`,
    `TASK FOR THIS TURN: ${roundGuidance}`,
    '',
    'CONVERSATION HISTORY SO FAR:',
    formatTranscript(messages, maxHistoryChars)
  ].filter((part) => part !== null);

  return {
    systemPrompt,
    userPrompt: userParts.join('\n')
  };
}

function getNextSpeakerLabel(currentAgentId, round, totalRounds) {
  const idx = AGENT_ORDER.indexOf(currentAgentId);
  if (idx < AGENT_ORDER.length - 1) {
    const next = AGENT_PROFILES[AGENT_ORDER[idx + 1]];
    return `${next.name} (Round ${round})`;
  }
  if (round < totalRounds) {
    return `${AGENT_PROFILES[AGENT_ORDER[0]].name} (Round ${round + 1})`;
  }
  return 'End of debate (Summary stage)';
}

export function buildSummaryPrompt({ topic, context, mode, messages, maxHistoryChars = 28000 }) {
  const systemPrompt = [
    'You are the impartial Executive Synthesizer for AI TRINITY, summarizing a completed three-way AI debate between ChatGPT (OpenAI), Gemini (Google), and Claude (Anthropic).',
    'Be strictly faithful to what each agent actually argued — never invent claims an agent did not make.',
    'Produce a crisp, high-signal Markdown report using EXACTLY these section headings:',
    '## Executive Verdict',
    '## Points of Consensus',
    '## Key Disagreements',
    '## Strongest Arguments by Agent',
    '## Unresolved Questions',
    '## Recommended Synthesis',
    'Under "Strongest Arguments by Agent", give one concise bullet each for **ChatGPT**, **Gemini**, and **Claude**.'
  ].join('\n');

  const userPrompt = [
    `DEBATE TOPIC: ${topic}`,
    context ? `CONTEXT: ${context}` : null,
    `MODE: ${mode}`,
    `TOTAL TURNS RECORDED: ${messages.length}`,
    '',
    'FULL TRANSCRIPT TO SUMMARIZE:',
    formatTranscript(messages, maxHistoryChars)
  ]
    .filter((p) => p !== null)
    .join('\n');

  return { systemPrompt, userPrompt };
}
