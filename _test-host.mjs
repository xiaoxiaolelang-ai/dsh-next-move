import assert from 'node:assert'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const mod = await import(pathToFileURL(join(here, 'index.js')).href)
assert.equal(mod.name, 'dsh-next-move')
assert.deepEqual(mod.inject, ['tools'])

function makeCtx(options = {}) {
  const state = { tool: null, section: null }
  const ctx = {
    tools: { register: (def) => { state.tool = def } },
    get: (n) => (n === 'systemPrompt' ? options.systemPrompt : n === 'sessions' ? options.sessions : undefined),
    effect: (fn) => fn(),
  }
  return { ctx, state }
}

const systemPrompt = { section: (s) => { state.section = s; return () => {} } }
const { ctx, state } = makeCtx({ systemPrompt })
mod.apply(ctx, { maxActions: 4, history: 'latest', prompt: 'always' })

// 1) 工具注册形状
assert.equal(state.tool.name, 'suggest_next_steps')
assert.ok(state.tool.parameters && state.tool.parameters.type === 'object')
assert.equal(typeof state.tool.output.render, 'function')
assert.equal(typeof state.tool.execute, 'function')
console.log('OK  工具注册形状：parameters/output.render/execute 齐全')

// 2) 常驻指令：order 与文案
assert.ok(state.section, 'section registered')
assert.equal(state.section.name, 'next-move')
assert.equal(state.section.order, 10250, '必须排在所有内置段之后（最后一个内置段是 10200）')
assert.ok(state.section.text.includes('suggest_next_steps'))
  assert.ok(state.section.text.includes('MUST end with'), '指令必须要求每轮调用')
assert.ok(state.section.text.includes('only ran tools'), '只跑了工具的轮次也必须调用')
assert.ok(state.section.text.includes('name the file, command, error or value'), '指令必须要求落到具体对象')
assert.ok(state.section.text.includes('beats four padded ones'), '指令必须禁止凑数')
assert.ok(state.section.text.includes('generic filler'), '指令必须点明禁止的填充词')
assert.ok(state.section.text.includes('if they only said continue'), '首条必须按“用户下一句会做什么”来推')
assert.ok(state.section.text.includes('message the user sends afterwards'), '聊天外动作要写成完成后的那句消息')
assert.ok(state.section.text.includes('Never restate finished work'), '已完成的步骤不得再当推荐项')
assert.ok(!state.section.text.includes('Skip it only when'), '不能保留那条容易被当借口的例外')
assert.ok(!state.section.text.includes('same assistant message'), '不能强制正文与工具调用同一条消息：实测这条要求会让模型完全不调用')
assert.ok(!state.section.text.includes('tool-only'), '不能禁止先调用工具再写正文的正常模式')
assert.ok(state.section.text.includes('after calling it, do not run more tools'), '必须要求在整轮工作完成后再调用，调用后不要再跑工具')

// 通用性：提示词里不许出现某一种具体场景的名词，否则就是过拟合
const scenarioWords = ['restart', 'release', 'pull request', 'merge', 'pipeline', 'chain', 'downstream', 'entry file', 'commit']
for (const word of scenarioWords) {
  assert.ok(!state.section.text.toLowerCase().includes(word), '提示词不得绑定具体场景：' + word)
}
// 体量：小。超过 200 词就说明又膨胀回去了
const words = state.section.text.trim().split(/\s+/).length
assert.ok(words <= 200, '提示词必须保持精简，当前 ' + words + ' 词')
console.log('OK  常驻指令：order=10250，' + words + ' 词，无场景绑定，要求每轮调用 + 落到具体对象 + 禁止凑数')

// 3) 模型可见的 render 只留最小提示；UI 数据走 tool/result.meta，不再进入模型上下文
const actionsForRender = [
  { angle: 'stop', label: '先不做' },
  { angle: 'standard', label: '照做', recommended: true },
]
const rendered = state.tool.output.render({ actions: actionsForRender })
assert.equal(rendered.length, 1, '模型可见结果只剩一段提示，不能再带 UI JSON')
assert.equal(rendered[0].type, 'text')
assert.ok(rendered[0].text.includes('do not call suggest_next_steps again'), '工具结果必须告诉模型不要在未结束的轮次里重复调用')
assert.ok(!JSON.stringify(rendered).includes('dsh-next-move/v1'), '模型上下文里不能再出现 dsh-next-move marker')
assert.ok(state.tool.description.includes('after the prose, and only after all work for this turn is complete'), '工具描述必须要求完成全部工作后再调用，同时不禁止先工具后正文')
assert.ok(!state.tool.description.includes('tool-only'), '工具描述也不能禁止先调用再写正文')
assert.equal(typeof state.tool.output.presentationMeta, 'function', '必须用 presentationMeta 把 UI 数据落到非模型可见的 meta')
const payload = state.tool.output.presentationMeta({ actions: actionsForRender })
assert.equal(payload.marker, 'dsh-next-move/v1')
assert.equal(payload.mode, 'latest')
assert.equal(payload.auto, true, '默认 auto=true 必须随 meta 下发')
assert.deepEqual(payload.actions.map((a) => a.label), ['照做', '先不做'])
console.log('OK  render/presentationMeta：模型只看到短提示；meta 带 marker、推荐置顶 / stop 沉底、mode=latest')

// 3b) auto: false 必须通过 meta 告诉客户端，避免客户端继续请求一条不存在的补生成路由
{
  const { ctx: c4, state: s4 } = makeCtx({ systemPrompt })
  mod.apply(c4, { auto: false })
  const payloadOff = s4.tool.output.presentationMeta({ actions: [{ angle: 'standard', label: 'x' }] })
  assert.equal(payloadOff.auto, false, 'auto:false 必须随 meta 下发，客户端不能默认当成 true')
  console.log('OK  presentationMeta：auto:false 正确随 meta 下发')
}

// 4) execute 的 shown 语义
assert.deepEqual(await state.tool.execute({ actions: [{ angle: 'standard', label: 'x' }] }), { shown: true })
assert.deepEqual(await state.tool.execute({ actions: [] }), { shown: false })
assert.deepEqual(await state.tool.execute({ actions: [{ angle: 'standard', label: '   ' }] }), { shown: false })
console.log('OK  execute：有可用条目 true，空/全非法 false')

// 4b) 只在「有正文 + 本次是该消息里唯一工具调用」时结束本轮
{
  const sessions = (content) => ({
    get: (id) => id === 'agent-1'
      ? { snapshotEvents: () => [{ type: 'assistant/message', data: { message: { content } } }] }
      : undefined,
  })
  const actions = [{ angle: 'standard', label: '继续' }]
  const call = async (content, options = {}) => {
    const { withConclude, actions: suppliedActions = actions, ...execFields } = options
    const concluded = []
    const { ctx: c, state: s } = makeCtx({ systemPrompt, sessions: sessions(content) })
    mod.apply(c, { prompt: 'off' })
    const exec = { agent: { id: 'agent-1' }, ...execFields }
    if (withConclude !== false) exec.concludeTurn = () => concluded.push(true)
    const result = await s.tool.execute({ actions: suppliedActions }, exec)
    return { result, concluded: concluded.length }
  }

  const normal = await call([
    { type: 'reasoning', text: 'thinking' },
    { type: 'text', text: '这是最终回答' },
    { type: 'tool-call', name: 'suggest_next_steps' },
  ])
  assert.deepEqual(normal.result, { shown: true })
  assert.equal(normal.concluded, 1, '有正文且只有本工具调用时必须 concludeTurn')

  const bare = await call([
    { type: 'reasoning', text: 'thinking' },
    { type: 'tool-call', name: 'suggest_next_steps' },
  ])
  assert.deepEqual(bare.result, { shown: true })
  assert.equal(bare.concluded, 0, '只有工具调用、还没正文时不能结束本轮，否则用户看到空回答')

  {
    const { ctx: c, state: s } = makeCtx({
      systemPrompt,
      sessions: { get: () => ({ snapshotEvents: () => [
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '上一条消息的正文' }] } } },
        { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', name: 'suggest_next_steps' }] } } },
      ] }) },
    })
    mod.apply(c, { prompt: 'off' })
    let count = 0
    await s.tool.execute({ actions }, { agent: { id: 'agent-1' }, concludeTurn: () => { count += 1 } })
    assert.equal(count, 0, '更早消息里的正文不能算作当前消息的正文')
  }

  const batched = await call([
    { type: 'text', text: '这是最终回答' },
    { type: 'tool-call', name: 'suggest_next_steps' },
    { type: 'tool-call', name: 'ops_bash' },
  ])
  assert.equal(batched.concluded, 0, '同一条消息里还有别的工具调用时不能结束本轮，否则会截断其他工具结果')

  const foreignCall = await call([
    { type: 'text', text: '这是最终回答' },
    { type: 'tool-call', name: 'run_code' },
  ])
  assert.equal(foreignCall.concluded, 0, '经 PTC 的 run_code 间接调用时不能误结束本轮')

  const noActions = await call([
    { type: 'text', text: '这是最终回答' },
    { type: 'tool-call', name: 'suggest_next_steps' },
  ])
  assert.equal(noActions.concluded, 1)

  const oldHost = await call([
    { type: 'text', text: '这是最终回答' },
    { type: 'tool-call', name: 'suggest_next_steps' },
  ], { withConclude: false })
  assert.equal(oldHost.concluded, 0, '没有 concludeTurn 的旧宿主不能抛错')

  const noSessions = await (async () => {
    const { ctx: c, state: s } = makeCtx({ systemPrompt })
    mod.apply(c, { prompt: 'off' })
    const exec = { agent: { id: 'agent-1' }, concludeTurn: () => { throw new Error('must not conclude without sessions') } }
    return await s.tool.execute({ actions }, exec)
  })()
  assert.deepEqual(noSessions, { shown: true }, '取不到会话时降级为不结束本轮')

  const invalid = await call([
    { type: 'text', text: '这是最终回答' },
    { type: 'tool-call', name: 'suggest_next_steps' },
  ], { actions: [] })
  assert.deepEqual(invalid.result, { shown: false })
  assert.equal(invalid.concluded, 0, '没有可展示的条目时也不结束本轮，避免把无效建议静默变成空回答')
  console.log('OK  concludeTurn：有正文且唯一调用才结束；裸调用/多工具/无有效条目/旧宿主/无会话都安全降级')
}

// 4c) 事件增量跟踪路径：会话不提供同步 snapshotEvents 时，concludeTurn 仍可用
{
  let listener = null
  let tool = null
  const session = { id: 'agent-1', header: {} }
  const ctx = {
    tools: { register: (def) => { tool = def } },
    get: (name) => name === 'sessions' ? { get: (id) => (id === 'agent-1' ? session : undefined) }
      : name === 'systemPrompt' ? systemPrompt : undefined,
    effect: (fn) => fn(),
    on: (name, fn) => {
      if (name === 'session/event') listener = fn
      return () => {}
    },
  }
  mod.apply(ctx, { prompt: 'off' })
  assert.equal(typeof listener, 'function', '必须注册 session/event 增量监听')
  listener(session, { type: 'turn/start', data: { turn: 1 } })
  listener(session, { type: 'assistant/message', data: { turn: 1, message: { content: [
    { type: 'text', text: '最终回答' },
    { type: 'tool-call', name: 'suggest_next_steps' },
  ] } } })
  let count = 0
  await tool.execute(
    { actions: [{ angle: 'standard', label: '继续' }] },
    { agent: { id: 'agent-1' }, concludeTurn: () => { count += 1 } },
  )
  assert.equal(count, 1, '事件跟踪路径必须识别当前消息并结束本轮，不依赖 snapshotEvents')
  console.log('OK  concludeTurn：通过 session/event 增量跟踪判定，无需同步读取整份日志')
}

// 5) prompt: off 或宿主没有 systemPrompt 时不注册 section，且不抛
{
  const { ctx: c2, state: s2 } = makeCtx({ systemPrompt })
  mod.apply(c2, { prompt: 'off' })
  assert.equal(s2.section, null, 'prompt: off 不注册 section')
  const { ctx: c3, state: s3 } = makeCtx({ systemPrompt: undefined })
  mod.apply(c3, {})
  assert.equal(s3.section, null)
  assert.ok(s3.tool, '没有 systemPrompt 时工具照常注册')
}
console.log('OK  prompt: off / 无 systemPrompt：不注册 section，工具照常')

console.log('\nhost checks passed')
