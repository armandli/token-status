// token-status — per-request token status lines + end-of-session JSON usage log.
//
// 1. After every model request (main agent or subagent) it prints a dim
//    transcript line: time, who made the request, what the request produced
//    (text / tool calls / inferred thinking) and its token usage.
// 2. It records usage per user prompt and per subagent, and when the session
//    ends (exit, /clear, /resume, /branch) writes a JSON log to
//    <project>/.claude/token-status/. /token-log writes one on demand.

import { atom, read, update } from 'claude-code'

const LOG_DIR = '.claude/token-status'
const PROMPT_TEXT_MAX = 500
// Turns started by these origins continue the previous prompt instead of
// counting as a new user prompt (subagent hand-backs, task notifications).
const FOLLOW_UP_ORIGINS = ['peer', 'task-notification']
const FOLLOW_UP_TEXT = /^\s*<(agent-message|task-notification)\b/

const EMPTY_LEDGER = { sessionStart: 0, pendingSubmit: null, prompts: [], agents: {} }
const ledger = atom({ plugin: 'token-status', key: 'ledger' }, EMPTY_LEDGER)

// ---------- helpers ----------

function zeroUsage() {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 }
}

function toUsage(u) {
  const input = Number(u?.input_tokens) || 0
  const cacheRead = Number(u?.cache_read_input_tokens) || 0
  const cacheWrite = Number(u?.cache_creation_input_tokens) || 0
  const output = Number(u?.output_tokens) || 0
  return { input, cacheRead, cacheWrite, output, total: input + cacheRead + cacheWrite + output }
}

function addUsage(a, b) {
  return {
    input: a.input + b.input,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    output: a.output + b.output,
    total: a.total + b.total,
  }
}

function fmt(n) {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function pad(n, w) {
  return String(n).padStart(w || 2, '0')
}

function clockTime(ms) {
  const d = new Date(ms)
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
}

// Local ISO-8601 with offset, e.g. 2026-11-27T14:02:31.123-08:00
function isoLocal(ms) {
  if (!ms) return null
  const d = new Date(ms)
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  return (
    d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
    'T' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) +
    '.' + pad(d.getMilliseconds(), 3) + sign + pad(Math.floor(abs / 60)) + ':' + pad(abs % 60)
  )
}

function fileStamp(ms) {
  const d = new Date(ms)
  return (
    d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' +
    pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds())
  )
}

// The step result carries the visible text and tool calls but no thinking
// blocks. Thinking is inferred when output tokens clearly exceed what the
// visible text + tool inputs could account for (~3.5 chars/token).
function describeStep(r) {
  const parts = []
  const answer = typeof r?.answer === 'string' ? r.answer : ''
  const toolUses = Array.isArray(r?.toolUses) ? r.toolUses : []
  let visibleChars = answer.length
  for (const t of toolUses) visibleChars += JSON.stringify(t?.input ?? {}).length + String(t?.name ?? '').length
  const visibleTokens = visibleChars / 3.5 + 30 * toolUses.length
  const output = Number(r?.usage?.output_tokens) || 0
  if (output > visibleTokens * 1.3 + 40) parts.push('thinking~')
  if (answer.trim()) parts.push('text')
  for (const t of toolUses) parts.push('tool:' + (t?.name ?? '?'))
  if (parts.length === 0) parts.push(r?.stopReason ? 'stop:' + r.stopReason : 'request')
  return parts.join(' + ')
}

function usageLine(u) {
  return (
    'in ' + fmt(u.input) +
    ' | cache r ' + fmt(u.cacheRead) + ' w ' + fmt(u.cacheWrite) +
    ' | out ' + fmt(u.output) +
    ' | total ' + fmt(u.total)
  )
}

function newAgent(agentId, now) {
  return {
    agentId,
    type: 'unknown',
    description: '',
    background: false,
    promptIndex: null,
    start: now,
    end: now,
    requests: 0,
    usage: zeroUsage(),
    models: [],
  }
}

function usageJson(u) {
  return {
    input_tokens: u.input,
    cache_read_tokens: u.cacheRead,
    cache_write_tokens: u.cacheWrite,
    output_tokens: u.output,
    total_tokens: u.total,
  }
}

function buildReport(l, meta) {
  const agents = Object.values(l.agents)
  let sessionUsage = zeroUsage()
  let requests = 0
  let lastEnd = 0

  const prompts = l.prompts.map((p) => {
    const subs = agents.filter((a) => a.promptIndex === p.index)
    let subUsage = zeroUsage()
    let end = p.requests > 0 ? p.end : 0
    for (const a of subs) {
      subUsage = addUsage(subUsage, a.usage)
      if (a.requests > 0 && a.end > end) end = a.end
    }
    return {
      index: p.index,
      prompt: p.text,
      origin: p.origin,
      start: isoLocal(p.start),
      end: isoLocal(end || p.start),
      duration_ms: Math.max(0, (end || p.start) - p.start),
      requests: p.requests,
      usage: usageJson(p.usage),
      subagent_usage: usageJson(subUsage),
      total_usage: usageJson(addUsage(p.usage, subUsage)),
      subagents: subs.map((a) => a.agentId),
    }
  })

  for (const p of l.prompts) {
    sessionUsage = addUsage(sessionUsage, p.usage)
    requests += p.requests
    if (p.requests > 0 && p.end > lastEnd) lastEnd = p.end
  }

  const subagents = agents
    .slice()
    .sort((a, b) => a.start - b.start)
    .map((a) => {
      sessionUsage = addUsage(sessionUsage, a.usage)
      requests += a.requests
      if (a.requests > 0 && a.end > lastEnd) lastEnd = a.end
      return {
        agent_id: a.agentId,
        type: a.type,
        description: a.description,
        background: a.background,
        prompt_index: a.promptIndex,
        models: a.models,
        start: isoLocal(a.start),
        end: isoLocal(a.requests > 0 ? a.end : a.start),
        duration_ms: Math.max(0, (a.requests > 0 ? a.end : a.start) - a.start),
        requests: a.requests,
        usage: usageJson(a.usage),
      }
    })

  return {
    session_id: meta.sessionId,
    cwd: meta.cwd,
    end_reason: meta.reason,
    session_start: isoLocal(l.sessionStart),
    last_token_at: isoLocal(lastEnd || null),
    generated_at: isoLocal(meta.now),
    totals: { requests, ...usageJson(sessionUsage) },
    prompts,
    subagents,
  }
}

async function writeReport($, reason) {
  const l = await read($, ledger)
  if (l.prompts.length === 0 && Object.keys(l.agents).length === 0) return null
  const now = await $.clock.now()
  const sessionId = String((await $.session.id()) ?? 'unknown')
  const cwd = String((await $.session.cwd()) ?? '.')
  const report = buildReport(l, { sessionId, cwd, reason, now })
  const dir = cwd.replace(/\/+$/, '') + '/' + LOG_DIR
  await $.process.run(['mkdir', '-p', dir])
  const path = dir + '/' + fileStamp(l.sessionStart || now) + '_' + sessionId + '.json'
  await $.fs.write(path, JSON.stringify(report, null, 2) + '\n')
  return { path, report }
}

// ---------- hooks ----------

export function register(on) {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'token-log',
      description: 'Write the token-usage log for this session now and show totals',
    })
    const now = await $.clock.now()
    await update($, ledger, (l) => (l.sessionStart ? l : { ...l, sessionStart: now }))
    return next(e)
  })

  // Remember when a real prompt was submitted and where it came from. A
  // submit that carries a turnId (e.g. a subagent hand-back) continues an
  // existing turn and is not a new prompt.
  on('prompt.submit', async ($, e, next) => {
    const origin = String(e.origin?.kind ?? 'user')
    if (!e.turnId && !e.isMeta && !FOLLOW_UP_ORIGINS.includes(origin)) {
      const now = await $.clock.now()
      await update($, ledger, (l) => ({ ...l, pendingSubmit: { time: now, origin } }))
    }
    return next(e)
  })

  // A main-agent turn start opens a new prompt record, unless it is a
  // follow-up turn (hand-back / notification), which joins the last prompt.
  on('turn.start', async ($, e, next) => {
    const now = await $.clock.now()
    if (e.agentId) {
      const id = e.agentId
      await update($, ledger, (l) =>
        l.agents[id] ? l : { ...l, agents: { ...l.agents, [id]: newAgent(id, now) } })
      return next(e)
    }
    const text = String(e.text ?? '')
    const turnId = String(e.turnId ?? '')
    await update($, ledger, (l) => {
      const pending = l.pendingSubmit
      const last = l.prompts[l.prompts.length - 1]
      if (last && (!pending || FOLLOW_UP_TEXT.test(text))) {
        if (last.turnIds.includes(turnId)) return l
        const prompts = l.prompts.slice()
        prompts[prompts.length - 1] = { ...last, turnIds: [...last.turnIds, turnId] }
        return { ...l, prompts }
      }
      const start = pending ? pending.time : now
      const record = {
        index: l.prompts.length + 1,
        turnIds: [turnId],
        text: text.length > PROMPT_TEXT_MAX ? text.slice(0, PROMPT_TEXT_MAX) + '…' : text,
        origin: pending ? pending.origin : 'unknown',
        start,
        end: start,
        requests: 0,
        usage: zeroUsage(),
        subagents: [],
      }
      return { ...l, sessionStart: l.sessionStart || start, pendingSubmit: null, prompts: [...l.prompts, record] }
    })
    return next(e)
  })

  // Every model request: print the status line and add to the ledger.
  on('turn.step', async function* ($, e, next) {
    const r = yield* next(e)
    const usage = r && r.usage ? toUsage(r.usage) : null
    if (!usage) return r
    const now = await $.clock.now()
    const agentId = e.agentId ? String(e.agentId) : null
    const turnId = String(e.turnId ?? '')
    const model = String(r.usage.model ?? e.model ?? '')

    let who = 'main'
    await update($, ledger, (l) => {
      if (agentId) {
        const prev = l.agents[agentId] ?? newAgent(agentId, now)
        who = prev.type !== 'unknown' ? 'agent:' + prev.type : 'agent:' + agentId.slice(0, 8)
        const a = {
          ...prev,
          end: now,
          requests: prev.requests + 1,
          usage: addUsage(prev.usage, usage),
          models: model && !prev.models.includes(model) ? [...prev.models, model] : prev.models,
        }
        return { ...l, agents: { ...l.agents, [agentId]: a } }
      }
      let i = -1
      for (let k = l.prompts.length - 1; k >= 0; k--) {
        if (l.prompts[k].turnIds.includes(turnId)) { i = k; break }
      }
      if (i < 0) i = l.prompts.length - 1
      if (i < 0) return l
      const p = l.prompts[i]
      const prompts = l.prompts.slice()
      prompts[i] = { ...p, end: now, requests: p.requests + 1, usage: addUsage(p.usage, usage) }
      return { ...l, prompts }
    })

    $.ui.log('[' + clockTime(now) + '] ' + who + ' · ' + describeStep(r) + '  ' + usageLine(usage))
    return r
  })

  // Subagent metadata: type, description, start time, owning prompt.
  on('agent.spawn', async ($, e, next) => {
    const now = await $.clock.now()
    const result = await next(e)
    const agentId = result && result.agentId ? String(result.agentId) : null
    if (!agentId) return result
    await update($, ledger, (l) => {
      const prev = l.agents[agentId] ?? newAgent(agentId, now)
      const promptIndex = l.prompts.length ? l.prompts[l.prompts.length - 1].index : null
      const a = {
        ...prev,
        type: String(e.subagentType ?? (e.isTeammate ? 'teammate' : 'subagent')),
        description: String(e.description ?? ''),
        background: Boolean(e.background),
        promptIndex,
        start: Math.min(prev.start, now),
      }
      const prompts = l.prompts.map((p) =>
        p.index === promptIndex && !p.subagents.includes(agentId)
          ? { ...p, subagents: [...p.subagents, agentId] }
          : p)
      return { ...l, prompts, agents: { ...l.agents, [agentId]: a } }
    })
    return result
  })

  on('command.run', { command: 'token-log' }, async ($) => {
    const out = await writeReport($, 'manual')
    if (!out) return { text: 'token-status: no usage recorded yet.' }
    const t = out.report.totals
    return {
      text:
        'token-status: ' + out.report.prompts.length + ' prompt(s), ' +
        out.report.subagents.length + ' subagent(s), ' + fmt(t.requests) + ' request(s)\n' +
        'in ' + fmt(t.input_tokens) + ' | cache r ' + fmt(t.cache_read_tokens) +
        ' w ' + fmt(t.cache_write_tokens) + ' | out ' + fmt(t.output_tokens) +
        ' | total ' + fmt(t.total_tokens) + '\n' +
        'Log written to ' + out.path,
    }
  })

  // Session end (exit, /clear, /resume, /branch): write the log, then reset.
  on('session.end', async ($, e, next) => {
    await writeReport($, String(e.reason ?? 'other'))
    await $.state.set({ plugin: 'token-status', key: 'ledger' }, EMPTY_LEDGER)
    return next(e)
  }).catch(async ($, e, next) => next(e))
}
