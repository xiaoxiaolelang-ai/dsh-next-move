/** Host-side prefetch: a missed suggestion call is generated at turn-stopping and reused by the client route. */
import assert from 'node:assert'
import { apply } from './index.js'

function makeHarness(events, options = {}) {
  const routes = new Map()
  const llmCalls = []
  let sessionEvent = null
  const connection = {
    fetch: {
      register: (route) => {
        routes.set(route.path, route)
        return () => {}
      },
    },
  }
  const session = {
    id: 'agent-1',
    header: options.header ?? {},
    snapshotEvents: () => events,
  }
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: (id) => (id === 'agent-1' ? session : undefined) }
      if (name === 'llm') return {
        stream(request) {
          llmCalls.push(request)
          return (async function* () {
            yield { type: 'text-delta', index: 0, text: JSON.stringify({
              actions: [{ angle: 'standard', label: '运行测试', prompt: '请运行测试验证', recommended: true }],
            }) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
      if (name === 'sessionProjections') return options.sessionProjections
      if (name === 'connection') return options.connection === null ? undefined : connection
      if (name === 'systemPrompt') return { section: () => () => {} }
      return undefined
    },
    tools: { register: () => () => {} },
    effect: (fn) => { fn(); return () => {} },
    on(name, listener) {
      if (name === 'session/event') sessionEvent = listener
      return () => {}
    },
  }
  if (options.connection !== null) ctx.connection = connection
  apply(ctx, { prompt: 'off', auto: true, fallback: 'generic', ...options.config })
  return {
    routes,
    llmCalls,
    emitTurnEnd: (turn, reason = 'completed') => {
      /* Replay the turn's committed events into the session/event listener before turn/end. */
      for (const event of events) {
        if (event.type === 'turn/end') continue
        sessionEvent?.(session, event)
      }
      sessionEvent?.(session, { type: 'turn/end', data: { turn, reason: { kind: reason } } })
    },
  }
}

const events = [
  { type: 'turn/start', seq: 100, data: { turn: 7 } },
  { type: 'user/message', seq: 101, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '请修复登录问题' }] } },
  { type: 'user/message', seq: 102, data: { role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: 'Time sampled while preparing this turn' }] } },
  { type: 'assistant/message', seq: 110, data: { turn: 7, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '旧的过程说明' }] } } },
  { type: 'assistant/message', seq: 120, data: { turn: 7, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '已修复。请运行测试验证。' }] } } },
]
const turnEnd = 7
const wait = () => new Promise((resolve) => setTimeout(resolve, 10))

// 1) 缺失调用时，turn-stopping 就生成并缓存；客户端路由复用同一结果，不再重调模型。
{
  const h = makeHarness(events)
  const route = h.routes.get('/api/dsh-next-move/generate')
  assert.ok(route, '需要先注册补生成路由')
  h.emitTurnEnd(turnEnd)
  await wait()
  assert.equal(h.llmCalls.length, 1, 'turn/end 后必须提前补生成一次')
  const prompt = h.llmCalls[0].messages[0].content[0].text
  assert.ok(prompt.includes('User: 请修复登录问题'), '预生成必须用本轮用户消息：' + prompt)
  assert.ok(!prompt.includes('Time sampled while preparing'), '时间提示等注入的 user/message 不能当作用户请求：' + prompt)
  assert.ok(prompt.includes('Assistant tail: 已修复。请运行测试验证。'), '预生成必须用本轮最后一条助手正文：' + prompt)
  assert.ok(!prompt.includes('旧的过程说明'), '中间过程文本不能替代最终回答')

  const response = await route.fetch(new Request('http://local/api/dsh-next-move/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'agent-1', turn: 7, user: 'client', assistant: 'client' }),
  }))
  const data = await response.json()
  assert.equal(data.ok, true)
  assert.deepEqual(data.actions.map((action) => action.label), ['运行测试'], '客户端必须拿到预生成的建议')
  assert.equal(h.llmCalls.length, 1, '命中预生成结果后不能再调一次模型')
  console.log('OK  turn/end 预生成：缺失调用时用本轮上下文生成并按会话+轮次命中缓存')
}

// 2) 模型已经调用过建议工具：预生成不能多花一次 token。
{
  const called = [
    ...events,
    { type: 'tool/call', seq: 115, data: { turn: 7, name: 'suggest_next_steps' } },
  ]
  const h = makeHarness(called)
  h.emitTurnEnd(turnEnd)
  await wait()
  assert.equal(h.llmCalls.length, 0, '已有 suggest_next_steps 调用的轮次不得预生成')
  console.log('OK  已有建议调用：预生成跳过，不重复花 token')
}

// 3) 子 agent 的轮次不走主会话 UI，预生成跳过。
{
  const h = makeHarness(events, { header: { origin: 'subagent' } })
  h.emitTurnEnd(turnEnd)
  await wait()
  assert.equal(h.llmCalls.length, 0, '子 agent 会话不应在主 UI 之外预生成')
  console.log('OK  子 agent 会话：不预生成')
}

// 4) 中止、出错等非正常完成轮次不自动补生成。
{
  for (const reason of ['aborted', 'error', 'max-tokens']) {
    const h = makeHarness(events)
    h.emitTurnEnd(turnEnd, reason)
    await wait()
    assert.equal(h.llmCalls.length, 0, `${reason} 轮次不应提前补生成`)
  }
  console.log('OK  非 completed 轮次：不预生成')
}

// 5) 旧宿主没有 session/event / 路由能力：apply 不抛错。
{
  const h = makeHarness(events, { connection: null })
  assert.equal(h.routes.size, 0)
  h.emitTurnEnd(turnEnd)
  await wait()
  assert.equal(h.llmCalls.length, 0, '没有补生成路由时不应白调模型')
  console.log('OK  无 connection：不注册预生成与路由，不抛错')
}

// 6) 插件触发的后台轮次（如 meow-memory 记忆反思）没有真实用户消息：不预生成。
{
  const reflectEvents = [
    { type: 'turn/start', seq: 200, data: { turn: 8 } },
    { type: 'user/message', seq: 201, data: { role: 'user', source: { kind: 'plugin:meow-memory' }, content: [{ type: 'text', text: '[meow-memory-reflect] 记忆反思任务' }] } },
    { type: 'assistant/message', seq: 210, data: { turn: 8, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '本轮记忆反思已完成' }] } } },
  ]
  const h = makeHarness(reflectEvents)
  h.emitTurnEnd(8)
  await wait()
  assert.equal(h.llmCalls.length, 0, '没有真实 user 消息的插件触发轮次不得预生成建议')
  console.log('OK  插件触发的记忆反思轮次：不预生成建议')
}

// 7) 补生成优先使用会话当前模型（modelSelection 投影），而不是全局默认模型。
{
  const h = makeHarness(events, {
    sessionProjections: {
      getProjections: (_session, keys) => {
        assert.deepEqual([...keys], ['modelSelection'])
        return { values: { modelSelection: {
          lastUsed: { provider: 'old-provider', model: 'old-model' },
          next: { provider: 'session-provider', model: 'session-model' },
        } } }
      },
    },
  })
  h.emitTurnEnd(turnEnd)
  await wait()
  assert.equal(h.llmCalls.length, 1, '缺少建议时仍应补生成一次')
  assert.equal(h.llmCalls[0].provider, 'session-provider', '应优先使用会话当前模型')
  assert.equal(h.llmCalls[0].model, 'session-model', '应优先使用会话当前模型')
  console.log('OK  补生成：优先使用会话当前 modelSelection，缺失时回落默认模型')
}

console.log('\nprefetch checks passed')
