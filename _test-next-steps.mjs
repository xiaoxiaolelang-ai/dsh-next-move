import fs from 'node:fs'
import assert from 'node:assert'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = fs.readFileSync(join(here, 'client.js'), 'utf8')
const MARKER = 'dsh-next-move/v1'

// --- 极简 hook shim：同步渲染一次 ---
const React = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
  useMemo: (fn) => fn(),
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: (fn) => { fn() },
  useRef: (value) => ({ current: value ?? null }),
  useSyncExternalStore: (_sub, get) => get(),
}

let captured = null
const memory = new Map()
const memoryWrites = { count: 0 }
const keyListeners = []
globalThis.window = {
  __ModuleLoader__: { load: (entry) => { captured = entry } },
  addEventListener: (type, fn) => { if (type === 'keydown') keyListeners.push(fn) },
  removeEventListener: (type, fn) => {
    if (type !== 'keydown') return
    const i = keyListeners.indexOf(fn)
    if (i >= 0) keyListeners.splice(i, 1)
  },
  setTimeout: () => 0,
  localStorage: {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => { memory.set(key, String(value)); memoryWrites.count += 1 },
    removeItem: (key) => { memory.delete(key) },
  },
}
// 在第一次渲染之前就塞好，插件的内存镜像只会读一次
memory.set('dsh-next-move:tails:v1', JSON.stringify({
  're|40': { mode: 'latest', actions: [{ angle: 'standard', label: 'R1' }] },
}))
globalThis.document = { head: { appendChild() {} }, createElement: () => ({ dataset: {}, textContent: '' }) }
new Function('window', 'document', source)(globalThis.window, globalThis.document)

const components = {}
const fakeCtx = {
  get: () => undefined,
  effect: (fn) => (typeof fn === 'function' ? fn() : undefined),
  locale: { register: () => () => {}, bind: () => (key) => key },
  slots: {
    inject: (_key, cb) => { cb() },
    register: (options, component) => { components[options.name ?? options.key] = component; return () => {} },
  },
}
const mod = captured.factory((id) => { if (id === 'react') return React; throw new Error('unexpected require ' + id) })
mod.apply(fakeCtx)
const Tail = components['conversation.chat.turnTail']
assert.ok(typeof Tail === 'function', 'tail registered')

function payload(seq, actions, mode = 'latest', fallback) {
  return { anchorSeq: seq, data: { content: [{ type: 'text', text: MARKER + '\n' + JSON.stringify(fallback === undefined ? { rev: 't', mode, actions } : { rev: 't', mode, fallback, actions }) }] } }
}
const mk = (entries) => {
  const map = new Map()
  for (const [seq, actions, mode] of entries) map.set('n' + seq, payload(seq, actions, mode))
  return { order: [...map.keys()], nodes: map }
}
/** React 会在 effect 登记“最新收尾号”后重渲一次；shim 不会,所以手动渲染两遍。 */
function settled(props) { Tail(props); return Tail(props) }
function labelsOf(tree) {
  if (!tree) return null
  const grid = tree.children.find((c) => c && c.props && c.props.className === 'dns-grid')
  if (!grid) return null
  /* 结构：button > .dns-copy > (.dns-label, .dns-why?) —— 理由小字是可选第二行 */
  const labelIn = (button) => {
    const copy = button.children.find((child) => child && child.props && child.props.className === 'dns-copy')
    const scope = copy === undefined ? button : copy
    const label = scope.children.find((child) => child && child.props && child.props.className === 'dns-label')
    return label === undefined ? null : label.children[0]
  }
  return grid.children.filter((c) => c && c.type === 'button')
    .map((c) => ({ label: labelIn(c), tier: c.props['data-tier'], span: c.props.style?.gridColumn ?? null }))
}
const turnA = { start: { seq: 10 }, end: { seq: 20 } }
const turnB = { start: { seq: 20 }, end: { seq: 40 } }
const turnC = { start: { seq: 40 }, end: { seq: 60 } }

// 1) A 轮：只看到自己的两条；顺序与强调由 host 决定（这里原样透传）
const snapA = mk([[15, [{ angle: 'standard', label: 'A1' }, { angle: 'recommended-ish', label: 'A2', recommended: true }]]])
const labelsA = labelsOf(settled({ sessionId: 's', seq: 20, turn: turnA, useChat: (sel) => sel(snapA) }))
assert.deepEqual(labelsA, [
  { label: 'A1', tier: 'normal', span: null },
  { label: 'A2', tier: 'rec', span: null },
], 'A 轮只显示自己的两条，recommended 用强调档')
console.log('OK  A 轮:', JSON.stringify(labelsA))

// 2) 同一会话的 B 轮：只看到自己那三条，stop 走弱档并独占末行
const snapB = mk([
  [15, [{ angle: 'standard', label: 'A1' }]],
  [35, [{ angle: 'standard', label: 'B1' }, { angle: 'cautious', label: 'B2' }, { angle: 'stop', label: 'B3' }]],
])
const labelsB = labelsOf(settled({ sessionId: 's', seq: 40, turn: turnB, useChat: (sel) => sel(snapB) }))
assert.deepEqual(labelsB, [
  { label: 'B1', tier: 'normal', span: null },
  { label: 'B2', tier: 'normal', span: null },
  { label: 'B3', tier: 'weak', span: '1 / -1' },
], 'B 轮只显示自己的三条，stop 弱档独占末行')
console.log('OK  B 轮:', JSON.stringify(labelsB))

// 3) C 轮没调用工具 → 默认显示四条「通用建议」，不再回显上一轮
const cTree = settled({ sessionId: 's', seq: 60, turn: turnC, useChat: (sel) => sel(snapB) })
assert.ok(cTree !== null, 'C 轮必须仍能看到兜底建议')
assert.equal(cTree.props['data-stale'], undefined, '通用兜底不能标成上轮')
assert.deepEqual(
  labelsOf(cTree).map((x) => x.label),
  ['继续', '展开细节', '给出可执行的下一步', '停'],
  '默认兜底是四条通用建议',
)
{
  const flat = []
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    flat.push(node)
    for (const child of Array.isArray(node.children) ? node.children : []) walk(child)
  }
  walk(cTree)
  const badge = flat.filter((n) => n.props !== undefined && String(n.props.className ?? '').includes('dns-stale'))
  assert.equal(badge.length, 1, '兜底卡片必须带角标，实际 ' + badge.length)
  assert.ok(badge[0].children.join('').includes('通用建议'), '角标必须写明是通用建议：' + badge[0].children.join(''))
}
console.log('OK  C 轮（没调用工具）：四条通用建议 + 角标')

// 4) latest 模式：历史轮次不渲染
assert.equal(settled({ sessionId: 's', seq: 20, turn: turnA, useChat: (sel) => sel(snapB) }), null, 'latest 模式隐藏历史轮')
console.log('OK  latest 模式隐藏历史轮')

// 5) all 模式：各轮各自保留
const snapAll = mk([
  [15, [{ angle: 'standard', label: 'A1', recommended: true }], 'all'],
  [35, [{ angle: 'standard', label: 'B1' }], 'all'],
])
assert.deepEqual(labelsOf(settled({ sessionId: 's', seq: 20, turn: turnA, useChat: (sel) => sel(snapAll) })),
  [{ label: 'A1', tier: 'rec', span: '1 / -1' }], 'all 模式 A 轮保留自己的')
assert.deepEqual(labelsOf(settled({ sessionId: 's', seq: 40, turn: turnB, useChat: (sel) => sel(snapAll) })),
  [{ label: 'B1', tier: 'normal', span: '1 / -1' }], 'all 模式 B 轮保留自己的')
console.log('OK  all 模式：各轮互不串台')

// 6) 单条 → 整宽
const snapOne = mk([[15, [{ angle: 'standard', label: 'only', recommended: true }], 'all']])
assert.deepEqual(labelsOf(settled({ sessionId: 's', seq: 20, turn: turnA, useChat: (sel) => sel(snapOne) })),
  [{ label: 'only', tier: 'rec', span: '1 / -1' }], '单条独占整行')
console.log('OK  单条独占整行')

// 7) 兜底通道：节点形状认不出来时，采集器只喂最新一轮
const Capture = components['tool.call.toolview']
Capture({ sessionId: 's', callId: 'c1', block: { content: [{ type: 'text', text: MARKER + '\n' + JSON.stringify({ mode: 'latest', actions: [{ angle: 'standard', label: 'FB' }] }) }] } })
const empty = { order: [], nodes: new Map() }
const fbLatest = labelsOf(settled({ sessionId: 's', seq: 60, turn: turnC, useChat: (sel) => sel(empty) }))
assert.deepEqual(fbLatest, [{ label: 'FB', tier: 'normal', span: '1 / -1' }], '兜底：最新一轮拿到采集值')
const fbHistoric = settled({ sessionId: 'fb', seq: 20, turn: turnA, useChat: (sel) => sel(empty) })
assert.deepEqual(labelsOf(fbHistoric).map((x) => x.label),
  ['继续', '展开细节', '给出可执行的下一步', '停'],
  '兜底：采集值只属于自己的会话；拿不到时最新一轮应退回通用建议，而不是整张卡片消失')
// 8) 会话隔离：另一个会话更大的 seq 不能把本会话的「最新一轮」判定带偏
const snapS2 = mk([[15, [{ angle: 'standard', label: 'S2' }]]])
const s2 = labelsOf(settled({ sessionId: 's2', seq: 20, turn: turnA, useChat: (sel) => sel(snapS2) }))
assert.deepEqual(s2, [{ label: 'S2', tier: 'normal', span: '1 / -1' }], '另一个会话不受本会话最大 seq 影响')
// 9) 缓存回归：节点店是同一个对象、只有 order 换了新数组时，必须重新索引
const liveStore = new Map([['n15', payload(15, [{ angle: 'standard', label: 'L1' }])]])
const order1 = ['n15']
const firstPass = labelsOf(settled({ sessionId: 'live', seq: 20, turn: turnA, useChat: (sel) => sel({ order: order1, nodes: liveStore }) }))
assert.deepEqual(firstPass, [{ label: 'L1', tier: 'normal', span: '1 / -1' }], 'live store: 第一轮读到 L1')
liveStore.set('n25', payload(25, [{ angle: 'standard', label: 'L2', recommended: true }]))
const order2 = ['n15', 'n25']
const secondPass = labelsOf(settled({ sessionId: 'live', seq: 30, turn: { start: { seq: 20 }, end: { seq: 30 } }, useChat: (sel) => sel({ order: order2, nodes: liveStore }) }))
assert.deepEqual(secondPass, [{ label: 'L2', tier: 'rec', span: '1 / -1' }], 'live store: 第二轮必须看到新条目 L2，而不是复用缓存')
console.log('OK  缓存不能只看 store（order 变了要重算）')

console.log('OK  会话隔离：s2 独立判定最新一轮')

console.log('OK  兜底通道：只有最新一轮')

// 10) 重启还原：节点重放认不出数据段时，用按轮次记下的那一份
const noNodes = { order: [], nodes: new Map() }
assert.deepEqual(
  labelsOf(settled({ sessionId: 're', seq: 40, turn: turnB, useChat: (sel) => sel(noNodes) })),
  [{ label: 'R1', tier: 'normal', span: '1 / -1' }],
  '重启后节点认不出数据段：按轮次还原出 R1',
)
console.log('OK  重启还原：按轮次记忆恢复 R1')

// 11) 还原不能串会话：别的会话同一 seq 的那份不能用
const otherTree = settled({ sessionId: 'other', seq: 40, turn: turnB, useChat: (sel) => sel(noNodes) })
assert.deepEqual(labelsOf(otherTree).map((x) => x.label),
  ['继续', '展开细节', '给出可执行的下一步', '停'],
  '另一个会话不得复用 re 会话的建议；空节点下最新一轮走通用建议')
console.log('OK  重启还原：不串会话')

// 12) 实时渲染时要顺手写进记忆，供下次重启用
const liveWrite = mk([[35, [{ angle: 'standard', label: 'W1' }]]])
settled({ sessionId: 'wr', seq: 40, turn: turnB, useChat: (sel) => sel(liveWrite) })
const savedAll = JSON.parse(memory.get('dsh-next-move:tails:v1') ?? '{}')
assert.deepEqual(savedAll['wr|40']?.actions?.map((a) => a.label), ['W1'], '实时渲染后必须把本轮建议写进记忆')
console.log('OK  实时渲染写入轮次记忆')

// 13) 写入去重：同一轮内容没变时不能反复写盘（流式期间 tail 会反复重渲）
const snapDup = mk([[35, [{ angle: 'standard', label: 'D1' }]]])
const renderDup = () => settled({ sessionId: 'dup', seq: 40, turn: turnB, useChat: (sel) => sel(snapDup) })
renderDup()
const afterFirst = memoryWrites.count
renderDup()
renderDup()
assert.equal(memoryWrites.count, afterFirst, '同一轮重复渲染不得重复写 localStorage')
console.log('OK  写入去重：内容没变就不写盘')

// 9) why 小字：有 why 渲染第二行，没有就不占位
{
  const snapWhy = mk([[
    70,
    [
      { angle: 'standard', label: '带理由', why: '先确认失败原因再改' },
      { angle: 'cautious', label: '无理由' },
    ],
  ]])
  const tree = settled({ sessionId: 'w', seq: 80, turn: { start: { seq: 60 }, end: { seq: 80 } }, useChat: (sel) => sel(snapWhy) })
  const flat = []
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    flat.push(node)
    for (const child of Array.isArray(node.children) ? node.children : []) walk(child)
  }
  walk(tree)
  const whys = flat.filter((n) => n.props !== undefined && n.props.className === 'dns-why')
  assert.equal(whys.length, 1, '只有带 why 的那条渲染小字，实际 ' + whys.length)
  assert.equal(whys[0].children.join(''), '先确认失败原因再改', 'why 文本要原样渲染')
  console.log('OK  why 小字：只渲染有理由的那条')
}

// 10) 键盘：容器带 onKeyDown，Alt+数字命中、越界与非 Alt 不动作
{
  const snapKeys = mk([[90, [
    { angle: 'standard', label: 'K1' },
    { angle: 'cautious', label: 'K2' },
  ]]])
  const tree = settled({ sessionId: 'k', seq: 100, turn: { start: { seq: 80 }, end: { seq: 100 } }, useChat: (sel) => sel(snapKeys) })
  assert.equal(typeof tree.props.onKeyDown, 'undefined', '键盘不能挂在容器上（收不到事件）')
  assert.ok(keyListeners.length > 0, '必须注册文档级 keydown 监听')

  let prevented = 0
  const fakeEvent = (key, altKey, shiftKey = false) => ({
    key, altKey, shiftKey,
    preventDefault: () => { prevented += 1 },
  })
  // 非 Alt：不拦截
  assert.doesNotThrow(() => { for (const fn of keyListeners) fn(fakeEvent('1', false)) }, '非 Alt 不应抛错')
  assert.equal(prevented, 0, '非 Alt 不应 preventDefault')
  // 越界：不拦截
  assert.doesNotThrow(() => { for (const fn of keyListeners) fn(fakeEvent('9', true)) }, '越界不应抛错')
  assert.equal(prevented, 0, '越界不应 preventDefault')
  // Alt+2：命中第二条，先 preventDefault（真正的发送由 _test-keyboard.mjs 端到端覆盖）
  try { for (const fn of keyListeners) fn(fakeEvent('2', true)) } catch {}
  assert.ok(prevented >= 1, 'Alt+数字必须 preventDefault')
  console.log('OK  键盘：文档级监听 + Alt+数字命中，越界与非 Alt 不动作')
}

// 11) 历史轮次不许回落：本回合自己没有建议、且更早的轮次有建议时，也不能补卡
{
  // 建议出现在很早的一轮（seq 10..20），后面两轮都没有建议
  const snapHist = mk([[20, [{ angle: 'standard', label: 'H1' }]]])
  // 先让最早那轮真的渲染一次（把建议写进轮次记忆），再挂最新一轮（200），
  // 最后渲染中间一轮（120）—— 只有这样才会踩到"回落"这条路径。
  settled({ sessionId: 'h', seq: 20, turn: turnA, useChat: (sel) => sel(snapHist) })
  settled({ sessionId: 'h', seq: 200, turn: { start: { seq: 150 }, end: { seq: 200 } }, useChat: (sel) => sel(snapHist) })
  const historical = settled({
    sessionId: 'h',
    seq: 120,
    turn: { start: { seq: 100 }, end: { seq: 120 } },
    useChat: (sel) => sel(snapHist),
  })
  assert.equal(historical, null, '历史轮次没有建议时必须为空，不能回落到上一条')
  console.log('OK  历史轮次不许回落')
}

// 12) auto:false：宿主已经不再注册补生成路由，客户端也不能再发请求
{
  const previousFetch = window.fetch
  let fetchCalls = 0
  window.fetch = async () => {
    fetchCalls += 1
    return { ok: false }
  }
  const offPayload = {
    anchorSeq: 15,
    data: { content: [{ type: 'text', text: MARKER + '\n' + JSON.stringify({
      rev: 't', mode: 'latest', fallback: 'generic', auto: false,
      actions: [{ angle: 'standard', label: 'AO' }],
    }) }] },
  }
  const snapAutoOff = { order: ['off'], nodes: new Map([['off', offPayload]]) }
  const tree = settled({ sessionId: 'auto-off', seq: 60, turn: turnC, useChat: (sel) => sel(snapAutoOff) })
  assert.deepEqual(labelsOf(tree).map((x) => x.label),
    ['继续', '展开细节', '给出可执行的下一步', '停'],
    'auto:false 时最新一轮仍显示通用建议')
  assert.equal(fetchCalls, 0, 'auto:false 时不得请求补生成接口')
  window.fetch = previousFetch
  console.log('OK  auto:false：不请求补生成，仍走通用建议')
}

// 13) 空 actions 的 payload 不能把兜底一起吞掉：模型传了无效/空列表时，最新一轮仍要有通用建议
{
  const snapEmptyActions = mk([[75, []]])
  const tree = settled({
    sessionId: 'empty-actions',
    seq: 80,
    turn: { start: { seq: 70 }, end: { seq: 80 } },
    useChat: (sel) => sel(snapEmptyActions),
  })
  assert.deepEqual(
    labelsOf(tree).map((x) => x.label),
    ['继续', '展开细节', '给出可执行的下一步', '停'],
    '空 actions 的 payload 必须视为无效，回落到通用建议而不是整张卡片消失',
  )
console.log('OK  空 actions payload：回落通用建议，不让卡片消失')
}

// 14) 自动补生成必须用本轮最后一条 assistant 正文和用户消息，不能按字符串长度猜
{
  const oldAnswer = 'OLD-ASSISTANT ' + '旧'.repeat(1000)
  const userText = '把第三步改短一点'
  const finalText = 'FINAL-' + '长回答'.repeat(450) + '-END'
  const nodes = [
    ['old', { kind: 'assistant-step', anchorSeq: 70, data: { blocks: [{ kind: 'text', text: oldAnswer }] } }],
    ['user', { kind: 'user', anchorSeq: 105, data: { content: { text: userText } } }],
    ['interim', { kind: 'assistant-step', anchorSeq: 110, data: { blocks: [{ kind: 'text', text: '我先检查一下。' }] } }],
    ['code', { kind: 'assistant-step', anchorSeq: 120, data: { blocks: [{ kind: 'text', text: 'CODE ' + 'x'.repeat(2500) }] } }],
    ['final', { kind: 'assistant-step', anchorSeq: 135, data: { blocks: [
      { kind: 'reasoning', text: '很长的推理'.repeat(300) },
      { kind: 'text', text: finalText },
    ] } }],
  ]
  const snapContext = { order: nodes.map(([id]) => id), nodes: new Map(nodes) }
  const previousFetch = window.fetch
  const bodies = []
  window.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body))
    return { ok: true, async json() { return { ok: true, actions: [{ angle: 'standard', label: '继续' }] } } }
  }
  settled({
    sessionId: 'auto-context',
    seq: 140,
    turn: { turn: 4, start: { seq: 100 }, end: { seq: 140 } },
    useChat: (sel) => sel(snapContext),
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(bodies.length, 1, '没有 payload 的最新轮次必须发一次补生成请求')
  assert.equal(bodies[0].sessionId, 'auto-context', '补生成请求必须带会话 id，宿主才能命中提前生成的结果')
  assert.equal(bodies[0].turn, 4, '补生成请求必须带轮次号，宿主才能按轮命中缓存')
  assert.equal(bodies[0].user, userText, '必须用本轮的用户消息，而不是旧回复或代码块')
  assert.equal(bodies[0].assistant, finalText.slice(-1600), '必须用本轮最后一条可见 assistant 正文，并放宽截断到 1600 字')
  assert.ok(!bodies[0].assistant.includes('OLD-ASSISTANT'), '旧回答不能混进本轮上下文')
  assert.ok(!bodies[0].assistant.includes('CODE'), '代码块不能冒充本轮回答')
if (previousFetch === undefined) delete window.fetch
  else window.fetch = previousFetch
  console.log('OK  自动补生成：取本轮最后一条 assistant 正文，长回答不被 700 字启发式筛掉')
}

// 15) DSH 0.4 的 ChatNode 形状：tool-call 节点的 data.root 是 tool-result，结果正文在 content，仍要能认出 payload
{
  const marker = MARKER + '\n' + JSON.stringify({
    rev: 't', mode: 'latest', fallback: 'generic', auto: false,
    actions: [{ angle: 'standard', label: '形状兼容' }],
  })
  const snapShape = {
    order: ['shape-user', 'shape-tool', 'shape-assistant'],
    nodes: new Map([
      ['shape-user', { kind: 'user', anchorSeq: 110, data: { content: { text: '你好' } } }],
      ['shape-tool', {
        kind: 'tool-call',
        anchorSeq: 170,
        data: { root: { kind: 'tool-result', callId: 'call-1', name: 'suggest_next_steps', content: [{ type: 'text', text: marker }], subCalls: [] } },
      }],
      ['shape-assistant', { kind: 'assistant-step', anchorSeq: 190, data: { blocks: [{ kind: 'text', text: '最终回答' }] } }],
    ]),
  }
  const tree = settled({
    sessionId: 'shape-040',
    seq: 190,
    turn: { start: { seq: 100 }, end: { seq: 200 } },
    useChat: (sel) => sel(snapShape),
  })
  assert.deepEqual(labelsOf(tree).map((x) => x.label), ['形状兼容'], 'DSH 0.4 的 tool-call/tool-result 嵌套形状必须能找到本轮 payload')
  console.log('OK  DSH 0.4 ChatNode 形状：tool-call.data.root.content 里的 payload 可被识别')
}

// 15b) 新载体：UI 数据从模型上下文移到 tool/result.meta；非建议工具节点按名称直接跳过
{
  const snapMeta = {
    order: ['meta-tool', 'other-tool'],
    nodes: new Map([
      ['meta-tool', {
        kind: 'tool-call',
        anchorSeq: 170,
        data: { root: {
          kind: 'tool-result', callId: 'call-meta', name: 'suggest_next_steps',
          content: [{ type: 'text', text: 'Suggestions are visible to the user under your reply.' }],
          meta: {
            marker: MARKER, rev: 't', mode: 'latest', fallback: 'generic', auto: false,
            actions: [{ angle: 'standard', label: 'meta 载体' }],
          },
          subCalls: [],
        } },
      }],
      ['other-tool', {
        kind: 'tool-call',
        anchorSeq: 180,
        data: { root: {
          kind: 'tool-result', callId: 'call-other', name: 'read_file',
          /* 即使普通工具文本里刚好出现 marker 字样，也不能被当成建议数据 */
          content: [{ type: 'text', text: MARKER + '\n' + JSON.stringify({ mode: 'latest', actions: [{ angle: 'standard', label: '误认' }] }) }],
          meta: null,
          subCalls: [],
        } },
      }],
    ]),
  }
  const tree = settled({
    sessionId: 'meta-shape',
    seq: 190,
    turn: { turn: 6, start: { seq: 100 }, end: { seq: 200 } },
    useChat: (sel) => sel(snapMeta),
  })
  assert.deepEqual(labelsOf(tree).map((x) => x.label), ['meta 载体'], '必须从 tool/result.meta 读取 UI 数据，且跳过其他工具节点')
  console.log('OK  tool/result.meta 新载体：模型可见文本不再带 UI JSON，普通工具节点不会被误认')
}

// 16) DSH 0.4 的 turn-tail owner.seq 是最后一条正文的 seq，不是 turn/end；
//     模型先写正文、再调用 suggest_next_steps 时，结果落在正文之后，仍必须归入本轮。
{
  const marker = MARKER + '\n' + JSON.stringify({
    rev: 't', mode: 'latest', fallback: 'generic', auto: false,
    actions: [{ angle: 'standard', label: '正文后调用' }],
  })
  const snapAfterProse = {
    order: ['after-prose-user', 'after-prose-assistant', 'after-prose-tool'],
    nodes: new Map([
      ['after-prose-user', { kind: 'user', anchorSeq: 410, data: { content: { text: '继续' } } }],
      ['after-prose-assistant', { kind: 'assistant-step', anchorSeq: 484, data: { blocks: [{ kind: 'text', text: '最终回答' }] } }],
      ['after-prose-tool', {
        kind: 'tool-call',
        anchorSeq: 485,
        data: { root: { kind: 'tool-result', callId: 'call-2', name: 'suggest_next_steps', content: [{ type: 'text', text: marker }], subCalls: [] } },
      }],
    ]),
  }
  const tree = settled({
    sessionId: 'after-prose',
    seq: 484,
    turn: { turn: 5, start: { seq: 400 }, end: { seq: 490 } },
    useChat: (sel) => sel(snapAfterProse),
  })
  assert.deepEqual(labelsOf(tree).map((x) => x.label), ['正文后调用'], '轮次边界必须取 turn.end.seq，正文之后调用的建议不能被漏掉')
  console.log('OK  DSH 0.4 owner.seq 早于建议结果：仍按 turn.end.seq 找到本轮建议')
}

// 17) 插件触发的后台轮次（如 meow-memory 记忆反思）没有真实 user 节点：
//     不应显示通用建议，也不应请求自动补生成；普通用户轮次即使带记忆注入仍要正常。
{
  const previousFetch = window.fetch
  let fetchCalls = 0
  window.fetch = async () => { fetchCalls += 1; return { ok: false } }

  // 先用一个真实轮次把 lastAuto 切回 true（0.4 形状的上一项测试设置成了 false）
  const seedSnap = mk([[155, [{ angle: 'standard', label: '种子' }]]])
  settled({
    sessionId: 'reflect-seed',
    seq: 160,
    turn: { start: { seq: 150 }, end: { seq: 160 } },
    useChat: (sel) => sel(seedSnap),
  })

  const snapReflect = {
    order: ['reflect-trigger', 'reflect-assistant'],
    nodes: new Map([
      ['reflect-trigger', {
        kind: 'turn-trigger',
        anchorSeq: 170,
        data: { source: { kind: 'plugin:meow-memory' }, content: [{ type: 'text', text: '[meow-memory-reflect] 记忆反思任务' }] },
      }],
      ['reflect-assistant', { kind: 'assistant-step', anchorSeq: 190, data: { blocks: [{ kind: 'text', text: '本轮记忆反思已完成' }] } }],
    ]),
  }
  const reflectTree = settled({
    sessionId: 'reflect',
    seq: 190,
    turn: { turn: 355, start: { seq: 160 }, end: { seq: 200 } },
    useChat: (sel) => sel(snapReflect),
  })
  assert.equal(reflectTree, null, '记忆反思等插件触发的轮次不应渲染建议卡片')
  assert.equal(fetchCalls, 0, '插件触发的轮次不得请求自动补生成')

  // 规则与来源无关：定时任务等其他非用户触发也生成 turn-trigger，必须同样跳过。
  const snapScheduled = {
    order: ['sched-trigger', 'sched-assistant'],
    nodes: new Map([
      ['sched-trigger', {
        kind: 'turn-trigger',
        anchorSeq: 175,
        data: { source: { kind: 'schedule' }, content: [{ type: 'text', text: '定时任务触发' }] },
      }],
      ['sched-assistant', { kind: 'assistant-step', anchorSeq: 195, data: { blocks: [{ kind: 'text', text: '定时任务完成' }] } }],
    ]),
  }
  const scheduledTree = settled({
    sessionId: 'scheduled-turn',
    seq: 195,
    turn: { turn: 357, start: { seq: 165 }, end: { seq: 210 } },
    useChat: (sel) => sel(snapScheduled),
  })
  assert.equal(scheduledTree, null, '定时任务等任意非用户触发轮次都不应显示建议卡片')

  // 旧宿主 / 注入路径可能把非用户触发呈现为 context 而不是 turn-trigger，也必须跳过。
  const snapContextOnly = {
    order: ['reflect-context-trigger', 'reflect-context-assistant'],
    nodes: new Map([
      ['reflect-context-trigger', {
        kind: 'context',
        anchorSeq: 175,
        data: { source: { kind: 'plugin:meow-memory' }, content: [{ type: 'text', text: '[meow-memory-dream] 记忆总结' }] },
      }],
      ['reflect-context-assistant', { kind: 'assistant-step', anchorSeq: 195, data: { blocks: [{ kind: 'text', text: '总结完成' }] } }],
    ]),
  }
  const contextOnlyTree = settled({
    sessionId: 'context-only-turn',
    seq: 195,
    turn: { turn: 358, start: { seq: 165 }, end: { seq: 210 } },
    useChat: (sel) => sel(snapContextOnly),
  })
  assert.equal(contextOnlyTree, null, 'context 形态的非用户后台轮次也不应显示建议卡片')
  assert.equal(fetchCalls, 0, '任意非用户后台轮次都不得请求自动补生成')

  const snapUserWithMemory = {
    order: ['user-with-memory', 'memory-context'],
    nodes: new Map([
      ['user-with-memory', { kind: 'user', anchorSeq: 205, data: { content: { text: '继续' } } }],
      ['memory-context', {
        kind: 'context',
        anchorSeq: 204,
        data: { source: { kind: 'plugin:meow-memory' }, content: [{ type: 'text', text: '===== 长期记忆 =====' }] },
      }],
    ]),
  }
  const userTree = settled({
    sessionId: 'reflect-user',
    seq: 220,
    turn: { turn: 356, start: { seq: 200 }, end: { seq: 220 } },
    useChat: (sel) => sel(snapUserWithMemory),
  })
  assert.ok(userTree !== null, '带记忆注入的真实用户轮次仍应允许兜底建议')
  assert.equal(labelsOf(userTree)[0].label, '继续', '带记忆注入的真实用户轮次仍走通用建议')

  if (previousFetch === undefined) delete window.fetch
  else window.fetch = previousFetch
  console.log('OK  非用户触发轮次（plugin/schedule）：不显示通用建议也不补生成；真实用户轮次带记忆注入仍正常')
}

// 18) history: latest 的“最新一轮”必须忽略插件触发的后台轮次：
//     记忆反思跑完后，上一个真实回复的建议卡片不能消失。
{
  const snapKeep = {
    order: ['keep-payload', 'keep-reflect-trigger', 'keep-reflect-assistant'],
    nodes: new Map([
      ['keep-payload', payload(155, [{ angle: 'standard', label: '保留', recommended: true }])],
      ['keep-reflect-trigger', {
        kind: 'turn-trigger',
        anchorSeq: 170,
        data: { source: { kind: 'plugin:meow-memory' }, content: [{ type: 'text', text: '[meow-memory-reflect] 记忆反思任务' }] },
      }],
      ['keep-reflect-assistant', { kind: 'assistant-step', anchorSeq: 190, data: { blocks: [{ kind: 'text', text: '本轮记忆反思已完成' }] } }],
    ]),
  }
  const userTurn = {
    sessionId: 'reflect-keep',
    seq: 160,
    turn: { turn: 1, start: { seq: 150 }, end: { seq: 160 } },
    useChat: (sel) => sel(snapKeep),
  }
  const before = settled(userTurn)
  assert.deepEqual(labelsOf(before).map((x) => x.label), ['保留'], '真实回复应显示自己的建议')

  const reflect = settled({
    sessionId: 'reflect-keep',
    seq: 190,
    turn: { turn: 2, start: { seq: 160 }, end: { seq: 200 } },
    useChat: (sel) => sel(snapKeep),
  })
  assert.equal(reflect, null, '记忆反思轮次本身不应显示建议')

  const after = settled(userTurn)
  assert.deepEqual(labelsOf(after).map((x) => x.label), ['保留'], '记忆反思结束后，上一个真实回复的建议不能消失')
  console.log('OK  记忆反思结束后：上一个真实回复的建议仍保留（latest 忽略插件轮次）')
}

// 19) 同一规则覆盖其他来源：真实回复之后跑一个定时任务轮次，原建议卡片仍保留。
{
  const snapScheduleKeep = {
    order: ['sched-keep-payload', 'sched-keep-trigger', 'sched-keep-assistant'],
    nodes: new Map([
      ['sched-keep-payload', payload(155, [{ angle: 'standard', label: '定时后保留', recommended: true }])],
      ['sched-keep-trigger', {
        kind: 'turn-trigger',
        anchorSeq: 170,
        data: { source: { kind: 'schedule' }, content: [{ type: 'text', text: '定时任务触发' }] },
      }],
      ['sched-keep-assistant', { kind: 'assistant-step', anchorSeq: 190, data: { blocks: [{ kind: 'text', text: '定时任务完成' }] } }],
    ]),
  }
  const userTurn = {
    sessionId: 'schedule-keep',
    seq: 160,
    turn: { turn: 1, start: { seq: 150 }, end: { seq: 160 } },
    useChat: (sel) => sel(snapScheduleKeep),
  }
  assert.deepEqual(labelsOf(settled(userTurn)).map((x) => x.label), ['定时后保留'], '真实回复应显示自己的建议')
  assert.equal(settled({
    sessionId: 'schedule-keep',
    seq: 190,
    turn: { turn: 2, start: { seq: 160 }, end: { seq: 200 } },
    useChat: (sel) => sel(snapScheduleKeep),
  }), null, '定时任务轮次本身不应显示建议')
  assert.deepEqual(labelsOf(settled(userTurn)).map((x) => x.label), ['定时后保留'], '定时任务结束后，上一个真实回复的建议不能消失')
  console.log('OK  定时任务结束后：上一个真实回复的建议仍保留（规则与来源无关）')
}

console.log('\nall checks passed')
