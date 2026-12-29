/**
 * 下一步建议（dsh-next-move）—— Host 半边。
 *
 * 只做一件事：注册 `suggest_next_steps` 工具。模型调它，参数里带 2-4 条建议，
 * 工具立刻返回，这一轮正常结束——不等人、不打断。
 *
 * 为什么不 import 宿主的包：本插件以**本地目录**安装，模块解析从插件目录
 * 往上走，拿不到 dsh 安装目录里的 @deepseek-ai/*。所以这里只用明文 JSON
 * Schema 直接注册，零依赖；排序/去重/截断也在这里算一次，客户端照抄。
 */

const name = 'dsh-next-move'
const inject = ['tools']

/** 客户端按这个前缀认领数据段；换版本就换前缀，旧客户端会自然忽略。 */
const MARKER = 'dsh-next-move/v1'
const ANGLES = ['cautious', 'standard', 'bold', 'alternative', 'stop']
const MAX_ACTIONS = 4
/** 理由小字最多 40 字：再多会挤压按钮文字，反而不易扫读。 */
const WHY_MAX = 40

const description = [
  'Show the user up to four clickable next-step suggestions under your reply.',
  'Clicking one sends its text as the user\'s next message, so phrase each as the action it performs.',
  'Give them in the order you want them read: the single `recommended` entry is moved to the first cell of a 2x2 grid.',
  'Use at most one entry per stance, chosen from: cautious (smaller step, verify first), standard (the sensible move),',
  'bold (push the same route harder), alternative (a different route — the current approach is given up), stop (this need not be done at all).',
  'Call it at the end of every reply, after the prose, and only after all work for this turn is complete; never run more tools after calling it.',
  'Two to four is the usual number; never pad. Omit `prompt` when the button text is already a sentence the user could send.',
  'This never waits for an answer: it returns immediately and your turn ends normally.',
].join(' ')

/** 常驻提示：让模型每轮都调用一次工具，而不是靠它自己记得。 */
const PROMPT_TEXT = [
  "Every reply MUST end with a `suggest_next_steps` call before you stop. The only exception is a bare acknowledgement (for example \"ok\").",
  "If you do not call it, the user sees generic fallback buttons instead of suggestions grounded in this turn — that is a worse experience, so call it.",
  "A turn that only ran tools still counts: the reply is what you write after them, so it ends with a call too.",
  "The first item is the next action and carries `recommended`: what the user would do next if they only said continue. Never restate finished work.",
  "Call it only after all work for this turn is complete; after calling it, do not run more tools.",
  "If that action happens outside the chat, write the item as the message the user sends afterwards, not as an instruction.",
  "Ground each item in this turn: name the file, command, error or value involved. One real item beats four padded ones.",
  "`label` is the action in the conversation language; `prompt` is the exact message to send, with the detail a fresh turn needs.",
  "No generic filler; never ask to confirm what is already confirmed.",
].join(" ")

const parameters = {
  type: 'object',
  additionalProperties: false,
  required: ['actions'],
  properties: {
    actions: {
      type: 'array',
      description: 'Suggestions rendered as a 2x2 grid under the reply. The recommended entry is moved to the first cell.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['angle', 'label'],
        properties: {
          angle: {
            type: 'string',
            enum: ANGLES,
            description: 'cautious | standard | bold | alternative | stop. Never repeat a stance.',
          },
          label: { type: 'string', description: 'Button text the user reads. Short and concrete.' },
          prompt: { type: 'string', description: 'Text sent when clicked. Defaults to the label.' },
          recommended: { type: 'boolean', description: 'Set true on the single suggestion you recommend most.' },
        },
      },
    },
  },
}

/**
 * 清洗：过滤非法/空标签、按立场去重、只保留一个推荐、推荐置顶、stop 沉底、
 * 截断到上限。纯函数，顺序完全确定，客户端不需要再算一次。
 */
function normalizeActions(raw, max) {
  const limit = Number.isInteger(max) && max > 0 ? Math.min(max, MAX_ACTIONS) : MAX_ACTIONS
  const seen = new Set()
  const items = []
  let recommended = false

  for (const candidate of Array.isArray(raw) ? raw : []) {
    if (candidate === null || typeof candidate !== 'object') continue
    const angle = String(candidate.angle ?? '')
    if (!ANGLES.includes(angle) || seen.has(angle)) continue
    const label = typeof candidate.label === 'string' ? candidate.label.trim() : ''
    if (label === '') continue
    seen.add(angle)
    const item = { angle, label }
    const prompt = typeof candidate.prompt === 'string' ? candidate.prompt.trim() : ''
    if (prompt !== '') item.prompt = prompt
    /* 一行理由：说清"为什么该这么做"，比塞进按钮文字更省空间。超长截断。 */
    const why = typeof candidate.why === 'string' ? candidate.why.trim() : ''
    if (why !== '') item.why = why.length > WHY_MAX ? why.slice(0, WHY_MAX - 1) + '…' : why
    if (candidate.recommended === true && !recommended) {
      item.recommended = true
      recommended = true
    }
    items.push(item)
  }

  const head = items.filter((item) => item.recommended === true)
  const tail = items.filter((item) => item.recommended !== true && item.angle === 'stop')
  const middle = items.filter((item) => item.recommended !== true && item.angle !== 'stop')
  return [...head, ...middle, ...tail].slice(0, limit)
}

const GENERATE_PATH = '/api/dsh-next-move/generate'
const CLIP_USER = 800
const CLIP_ASSISTANT = 1600
const GEN_MAX_TOKENS = 200
const GEN_TIMEOUT_MS = 8000
const GEN_SYSTEM = [
  'You write the four next-step actions a user would most plausibly take after an assistant reply.',
  'Return ONLY JSON: {"actions":[...]} with 1-4 objects.',
  'Each object: angle (standard|cautious|bold|stop), label (at most 12 chars), prompt (the message the user would send).',
  'Exactly one carries "recommended": true. Use the conversation language.',
].join(' ')

function clip(value, limit) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  return text.length <= limit ? text : text.slice(0, limit) + '…'
}

/** 从模型输出里抠 JSON，容忍代码围栏与前后废话。 */
function extractActions(text) {
  const raw = String(text ?? '')
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1))
    const actions = Array.isArray(parsed) ? parsed : parsed?.actions
    return Array.isArray(actions) && actions.length > 0 ? actions.slice(0, 4) : null
  } catch {
    return null
  }
}

/** Extract the visible text blocks from one session message's content. */
function textFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') text += block.text
  }
  return text
}

/** Resolve the model used for a background fallback suggestion. */
function resolveGenerationSelection(ctx, session) {
  try {
    const projections = ctx.get('sessionProjections')
    if (session !== null && session !== undefined && projections !== null && projections !== undefined
      && typeof projections.getProjections === 'function') {
      const view = projections.getProjections(session, ['modelSelection'])?.values?.modelSelection
      const picked = view?.next ?? view?.lastUsed
      if (picked !== null && picked !== undefined
        && typeof picked.provider === 'string' && typeof picked.model === 'string') return picked
    }
  } catch {}
  try {
    /* 可选服务不能在未 inject 时直接取 ctx.agentDefaultModel：Cordis 会抛
       “cannot get property without inject”；必须通过 ctx.get() 访问。 */
    return ctx.get('agentDefaultModel')?.currentSelection?.()
  } catch {
    return undefined
  }
}

/** 模型漏调时补一次很小的调用；任何失败都返回 ok:false，由客户端回落通用建议。 */
async function generateActions(ctx, body, session) {
  const llm = ctx.get('llm')
  if (llm === undefined || llm === null || typeof llm.stream !== 'function') return { ok: false, reason: 'no-llm' }
  const selection = resolveGenerationSelection(ctx, session)
  if (selection === undefined || selection === null || typeof selection.provider !== 'string' || typeof selection.model !== 'string') {
    return { ok: false, reason: 'no-model' }
  }
  const user = clip(body?.user, CLIP_USER)
  const assistant = clip(body?.assistant, CLIP_ASSISTANT)
  if (user === '' && assistant === '') return { ok: false, reason: 'no-context' }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), GEN_TIMEOUT_MS)
  try {
    let text = ''
    let blockText = ''
    for await (const chunk of llm.stream({
      provider: selection.provider,
      model: selection.model,
      system: GEN_SYSTEM,
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: 'User: ' + user + '\nAssistant tail: ' + assistant }],
      }],
      maxTokens: GEN_MAX_TOKENS,
      temperature: 0,
      signal: controller.signal,
    })) {
      if (chunk === null || chunk === undefined) continue
      // DSH 0.3.0-rc.5 的 LLM 流是原始增量块：正文在 text-delta 上。
      // 个别适配器可能只给完整的 block-end；没有增量时再用它兜底。
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') blockText = chunk.block.text
      if (text.length > 4000) break
    }
    const parsed = extractActions(text !== '' ? text : blockText)
    return parsed === null ? { ok: false, reason: 'unparseable' } : { ok: true, actions: parsed }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * `exec.concludeTurn()` 会直接结束整轮：如果当前 assistant 消息还没写正文，用户会收到空回答；
 * 如果同一批还有别的工具调用，模型也没机会回应那些工具结果。
 * 所以只有「当前消息有正文，且 suggest_next_steps 是这条消息唯一的工具调用」时才结束本轮。
 * 取不到会话或旧宿主没有 concludeTurn 时一律返回 false，安全降级。
 */
function canConcludeTurn(ctx, exec, trackedTurns) {
  if (exec === null || exec === undefined || typeof exec.concludeTurn !== 'function') return false
  try {
    const sessions = ctx.get('sessions')
    const session = sessions?.get?.(exec.agent?.id)
    if (session === null || session === undefined) return false
    let content
    const tracked = trackedTurns?.get?.(session)
    if (tracked !== undefined && Array.isArray(tracked.lastAssistant)) {
      content = tracked.lastAssistant
    } else if (typeof session.snapshotEvents === 'function') {
      const events = session.snapshotEvents()
      for (let i = events.length - 1; i >= 0; i -= 1) {
        if (events[i]?.type !== 'assistant/message') continue
        content = events[i].data?.message?.content
        break
      }
    }
    if (!Array.isArray(content)) return false
    let hasText = false
    let calls = 0
    let hasOurCall = false
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') hasText = true
      else if (block?.type === 'tool-call') {
        calls += 1
        if (block.name === 'suggest_next_steps') hasOurCall = true
      }
    }
    return hasText && calls === 1 && hasOurCall
  } catch {}
  return false
}

function apply(ctx, config) {
  const rawMax = Number(config?.maxActions)
  const maxActions = Number.isInteger(rawMax) && rawMax > 0 ? rawMax : MAX_ACTIONS
  const history = config?.history === 'all' ? 'all' : 'latest'
  /* 本轮模型没给建议时怎么办：generic（默认，四条通用建议）/ none（空着）/ stale（回显上一轮）。 */
  const fallback = config?.fallback === 'none' || config?.fallback === 'stale' ? config.fallback : 'generic'
  /* auto：宿主补一次小调用生成建议；失败回落 generic。默认开。 */
  const auto = config?.auto !== false

  const promptMode = config?.prompt === "off" ? "off" : "always"
  if (promptMode === "always") {
    const systemPrompt = ctx.get("systemPrompt")
    if (systemPrompt !== undefined && systemPrompt !== null && typeof systemPrompt.section === "function") {
      // 10250：宿主内置段的最大顺序是 10200（DEPLOYMENT_PERSONA_SUFFIX），
      // 所以用 10250 能排到整段系统提示的**最后**。原来的 9899 后面还跟着
      // STRUCTURED_OUTPUT / HARNESS_SOURCE / WEB_SURFACE 等段（实测只占 73% 位置），
      // 收尾要求被埋在中段，是漏调用的直接原因。
      // 包一层：万一别的插件占了同名 section 或宿主 API 变了，也不能连累工具注册。
      try {
        ctx.effect(
          () => systemPrompt.section({ name: "next-move", order: 10250, text: PROMPT_TEXT }),
          "dsh-next-move: prompt section",
        )
      } catch {}

    }
  }

  ctx.tools.register({
    name: 'suggest_next_steps',
    description,
    parameters,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['shown'],
        properties: { shown: { type: 'boolean' } },
      },
      render: (args) => {
        const actions = normalizeActions(args?.actions, maxActions)
        return [
          {
            type: 'text',
            text: actions.length > 0
              ? 'Suggestions are visible to the user under your reply. If this turn has not ended, write the final reply now; do not call suggest_next_steps again this turn.'
              : 'No suggestions were shown: every entry was missing a usable label.',
          },
        ]
      },
      /* Presentation-only data: persisted on tool/result.meta for Host presenters and
         Client renderers, never sent to the model. Keeps the suggestion JSON out of
         the model context while remaining replayable from the Session log. */
      presentationMeta: (args) => ({
        marker: MARKER,
        rev: '0.1.34',
        mode: history,
        fallback,
        auto,
        actions: normalizeActions(args?.actions, maxActions),
      }),
    },
    async execute(args, exec) {
      const shown = normalizeActions(args?.actions, maxActions).length > 0
      if (shown && canConcludeTurn(ctx, exec, trackedTurns)) exec.concludeTurn()
      return { shown }
    },
  })

  /* 模型漏调时，客户端来这里要一份"补生成"的建议；失败就回落到通用建议。 */
  /* connection 是可选依赖：没有它（旧宿主/测试环境）就只跳过补生成，工具照常可用。 */

  /* turn/end 后立即生成并缓存本轮漏掉的建议：不依赖客户端已挂载，页面切走也能完成。 */
  const prefetched = new Map()
  const MAX_PREFETCHED = 64
  const prefetchKey = (sessionId, turn) => sessionId + '|' + turn
  /** Incremental per-session turn context from committed events; avoids reading the full log on every turn/end. */
  const trackedTurns = new WeakMap()
  const trackTurnEvent = (session, event) => {
    if (session === null || typeof session !== 'object' || event === null || typeof event !== 'object') return undefined
    let state = trackedTurns.get(session)
    if (state === undefined) {
      state = { currentTurn: undefined, turns: new Map(), lastAssistant: null }
      trackedTurns.set(session, state)
    }
    const type = event.type
    if (type === 'turn/start') {
      const started = event.data?.turn
      if (typeof started === 'number') {
        state.currentTurn = started
        state.turns.set(started, { called: false, hasUser: false, user: '', assistant: '' })
      }
      return undefined
    }
    const turn = typeof event.data?.turn === 'number' ? event.data.turn : state.currentTurn
    if (type === 'turn/end') {
      if (typeof turn === 'number') {
        const info = state.turns.get(turn)
        state.turns.delete(turn)
        if (state.currentTurn === turn) state.currentTurn = undefined
        return info
      }
      return undefined
    }
    if (typeof turn !== 'number') return undefined
    let info = state.turns.get(turn)
    if (info === undefined) {
      info = { called: false, hasUser: false, user: '', assistant: '' }
      state.turns.set(turn, info)
    }
    if (type === 'tool/call') {
      if (event.data?.name === 'suggest_next_steps') info.called = true
    } else if (type === 'assistant/message') {
      if (Array.isArray(event.data?.message?.content)) state.lastAssistant = event.data.message.content
      const text = textFromContent(event.data?.message?.content).trim()
      if (text !== '') info.assistant = text
    } else if (type === 'user/message') {
      /* Runtime context, time notices, skill catalogs and CUA notices also arrive as
         user/message events. Only the real user-authored message is the prompt. */
      const sourceKind = event.data?.source?.kind
      if (sourceKind === undefined || sourceKind === 'user') {
        info.hasUser = true
        const text = textFromContent(event.data?.content ?? event.data?.message?.content).trim()
        if (text !== '') info.user = text
      }
    }
    return undefined
  }
  const schedulePrefetch = (session, turn, info) => {
    if (session === null || session === undefined || typeof turn !== 'number') return
    const sessionId = typeof session.id === 'string' ? session.id : ''
    if (sessionId === '') return
    const key = prefetchKey(sessionId, turn)
    if (prefetched.has(key)) return
    if (session.header?.origin === 'subagent') return
    /* Non-human background turns (plugins, schedules, retries, ...) have no
       real user-authored message; never generate suggestions for them. */
    if (info === null || info.called || info.assistant === '' || !info.hasUser) return
    const context = {
      user: info.user.slice(-CLIP_USER),
      assistant: info.assistant.slice(-CLIP_ASSISTANT),
    }
    const pending = (async () => {
      try {
        return await generateActions(ctx, context, session)
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
    })()
    prefetched.set(key, pending)
    while (prefetched.size > MAX_PREFETCHED) prefetched.delete(prefetched.keys().next().value)
  }

  const registerGenerate = (child) => {
    const connection = child.connection ?? child.get?.('connection')
    if (connection === undefined || connection === null) return false
    if (connection.fetch === undefined || connection.fetch === null) return false
    if (typeof connection.fetch.register !== 'function') return false
    child.effect(
      () =>
        connection.fetch.register({
          path: GENERATE_PATH,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: async (request) => {
            let body = null
            try {
              body = await request.json()
            } catch {
              return new Response(JSON.stringify({ ok: false, reason: 'bad-body' }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            const key = typeof body?.sessionId === 'string' && typeof body?.turn === 'number'
              ? prefetchKey(body.sessionId, body.turn)
              : ''
            let session
            if (typeof body?.sessionId === 'string') {
              try { session = ctx.get('sessions')?.get?.(body.sessionId) } catch {}
            }
            const result = key !== '' && prefetched.has(key)
              ? await prefetched.get(key)
              : await generateActions(ctx, body, session)
            return new Response(JSON.stringify(result), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          },
        }),
      'dsh-next-move: generate route',
    )
    return true
  }

  let routeReady = false
  if (auto === true) {
    try { routeReady = registerGenerate(ctx) } catch {}
  }
  /* 始终跟踪事件：turn 文本用于补生成，lastAssistant 用于 concludeTurn 判定；
     这样 turn/end 和工具执行路径都不必同步读取整份 Session 日志。 */
  if (typeof ctx.on === 'function') {
    ctx.effect(
      () => ctx.on('session/event', (session, event) => {
        let info
        try { info = trackTurnEvent(session, event) } catch {}
        if (!(auto === true && fallback === 'generic' && routeReady)) return
        if (event?.type !== 'turn/end' || event.data?.reason?.kind !== 'completed') return
        try { schedulePrefetch(session, event.data?.turn, info) } catch {}
      }),
      'dsh-next-move: session events',
    )
  }
}

export { apply, inject, name, normalizeActions, generateActions, extractActions, clip }
