/**
 * 键盘的端到端自检：不是"不抛错"，而是"真的调用到了发送 / 填草稿"。
 *
 * 之前只断言了 onKeyDown 存在、preventDefault 被调用——那是句柄级验证。
 * 这里用假的 conversation 输入框把 setDraft / submit 记下来，验证：
 *   1. Alt+1 发送第 1 条（写入草稿并提交）
 *   2. Alt+Shift+2 只填草稿（写入但不提交），且已有草稿时追加
 *   3. 发送中（pending）或已发送（sent）时，再按键不产生任何副作用
 */
import fs from 'node:fs'
import assert from 'node:assert'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = fs.readFileSync(join(here, 'client.js'), 'utf8')
const MARKER = 'dsh-next-move/v1'

/* useState 支持按调用序号注入，用来模拟"发送中 / 已发送"两个状态。 */
let seed = new Map()
let stateIndex = 0

const React = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
  useMemo: (fn) => fn(),
  useState: (init) => {
    const index = stateIndex
    stateIndex += 1
    const value = seed.has(index) ? seed.get(index) : (typeof init === 'function' ? init() : init)
    return [value, () => {}]
  },
  useEffect: (fn) => { fn() },
  useRef: (value) => ({ current: value ?? null }),
  useSyncExternalStore: (_sub, get) => get(),
}

let captured = null
const memory = new Map()
/* 记录 keydown 监听：真实界面里光标在输入框，事件只能由 document 上的监听收到 */
const keyListeners = []
globalThis.window = {
  __ModuleLoader__: { load: (entry) => { captured = entry } },
  addEventListener: (type, fn) => { if (type === 'keydown') keyListeners.push(fn) },
  removeEventListener: (type, fn) => {
    if (type !== 'keydown') return
    const index = keyListeners.indexOf(fn)
    if (index >= 0) keyListeners.splice(index, 1)
  },
  // 同步执行定时器：sendAsUser 的"等草稿落定再提交"因此能在一次调用内跑完
  setTimeout: (fn) => { fn(); return 0 },
  clearTimeout: () => {},
  localStorage: {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => { memory.set(key, String(value)) },
    removeItem: (key) => { memory.delete(key) },
  },
}
globalThis.document = { head: { appendChild() {} }, createElement: () => ({ dataset: {}, textContent: '' }) }
new Function('window', 'document', source)(globalThis.window, globalThis.document)

/* 假的输入框：只记录插件对它做了什么 */
let draft = ''
const calls = { setDraft: [], submit: 0, focus: 0 }
const shell = {
  actions: {
    setDraft: (text) => { draft = String(text); calls.setDraft.push(draft) },
    submit: () => { calls.submit += 1; draft = '' },
  },
  state: { getSnapshot: () => ({ draft }) },
  focus: () => { calls.focus += 1 },
}

const components = {}
const ctx = {
  get: (name) => (name === 'conversation' ? { input: { shell: () => shell } } : undefined),
  effect: (fn) => (typeof fn === 'function' ? fn() : undefined),
  locale: { register: () => () => {}, bind: () => (key) => key },
  slots: {
    inject: (_key, cb) => { cb() },
    register: (options, component) => { components[options.name ?? options.key] = component; return () => {} },
  },
}
captured.factory((id) => {
  if (id === 'react') return React
  throw new Error('unexpected require ' + id)
}).apply(ctx)

const Tail = components['conversation.chat.turnTail']
assert.equal(typeof Tail, 'function', 'turnTail 必须注册')

const payload = (seq, actions) => ({
  anchorSeq: seq,
  data: { content: [{ type: 'text', text: MARKER + '\n' + JSON.stringify({ rev: 't', mode: 'latest', actions }) }] },
})
const store = new Map([['n40', payload(40, [
  { angle: 'standard', label: '一号', prompt: '发送一号' },
  { angle: 'cautious', label: '二号', prompt: '发送二号' },
])]])
const snapshot = { order: ['n40'], nodes: store, useChat: (sel) => sel({ order: ['n40'], nodes: store }) }

/* 模拟"焦点在输入框、事件从 document 派发"：只经过文档级监听，不碰组件 props */
function press(event) {
  assert.ok(keyListeners.length > 0, '必须注册了文档级 keydown 监听')
  for (const fn of keyListeners) fn(event)
}

function render(seeds = new Map()) {
  keyListeners.length = 0
  seed = seeds
  stateIndex = 0
  draft = ''
  calls.setDraft.length = 0
  calls.submit = 0
  calls.focus = 0
  return Tail({
    sessionId: 'kb',
    seq: 40,
    turn: { start: { seq: 20 }, end: { seq: 40 } },
    useChat: (selector) => selector({ order: ['n40'], nodes: store }),
  })
}

const key = (k, { alt = true, shift = false } = {}) => ({
  key: k, altKey: alt, shiftKey: shift, preventDefault: () => {},
})

// 1) Alt+1：写入第 1 条的 prompt 并提交
{
  const tree = render()
  assert.equal(typeof tree.props.onKeyDown, 'undefined', '键盘不能挂在容器上（挂在那里永远收不到事件）')
  press(key('1'))
  assert.deepEqual(calls.setDraft, ['发送一号'], 'Alt+1 必须把第 1 条的 prompt 写进输入框')
  assert.equal(calls.submit, 1, 'Alt+1 必须提交一次')
  console.log('OK  Alt+1 真的发送第 1 条：', JSON.stringify(calls.setDraft), 'submit', calls.submit)
}

// 2) Alt+Shift+2：只填草稿，不提交
{
  const tree = render()
  press(key('2', { shift: true }))
  assert.deepEqual(calls.setDraft, ['发送二号'], 'Alt+Shift+2 必须把第 2 条写进输入框')
  assert.equal(calls.submit, 0, 'Alt+Shift+2 绝不能提交')
  console.log('OK  Alt+Shift+2 只填草稿：', JSON.stringify(calls.setDraft), 'submit', calls.submit)
}

// 2b) 已有草稿时追加，不覆盖
{
  const tree = render()
  draft = '我已经打了半句'
  press(key('2', { shift: true }))
  assert.equal(calls.setDraft[0], '我已经打了半句\n发送二号', '填草稿必须追加，不能覆盖已有内容')
  assert.equal(calls.submit, 0, '追加也不提交')
  console.log('OK  已有草稿时追加而非覆盖')
}

// 3) 发送中（pending 有值）：再按键不得产生副作用
{
  const tree = render(new Map([[0, '一号']]))
  press(key('1'))
  press(key('2', { shift: true }))
  assert.deepEqual(calls.setDraft, [], '发送中不得再写草稿')
  assert.equal(calls.submit, 0, '发送中不得再提交')
  console.log('OK  发送中：按键无副作用')
}

// 3b) 已发送（sent 有值）：同样不得再动作
{
  const tree = render(new Map([[1, '一号']]))
  press(key('1'))
  assert.deepEqual(calls.setDraft, [], '已发送后不得再写草稿')
  assert.equal(calls.submit, 0, '已发送后不得再提交')
  console.log('OK  已发送：按键无副作用')
}

// 4) 越界与非 Alt：不写草稿、不提交
{
  const tree = render()
  press(key('9'))
  press(key('1', { alt: false }))
  assert.deepEqual(calls.setDraft, [], '越界与非 Alt 不得写草稿')
  assert.equal(calls.submit, 0, '越界与非 Alt 不得提交')
  console.log('OK  越界与非 Alt：不动作')
}

// 7) 同一帧内连按两次 Alt+1（此时 pending 还没刷新）也只能发一条
{
  const tree = render()
  const before = calls.submit
  press(key('1'))
  press(key('1'))
  assert.equal(calls.submit - before, 1, '同一帧连按两次只能提交一次，实际 ' + (calls.submit - before))
  console.log('OK  同一帧连按两次：只提交一次')
}

// 8) 宿主/输入法已经处理过的事件，不重复抢
{
  const tree = render()
  const before = calls.setDraft.length
  press({ key: '1', altKey: true, shiftKey: false, defaultPrevented: true, preventDefault: () => {} })
  press({ key: '1', altKey: true, shiftKey: false, isComposing: true, preventDefault: () => {} })
  assert.equal(calls.setDraft.length, before, '已被处理或输入法组合中不得再发')
  assert.equal(calls.submit, 0, '这两种情况都不得提交')
  console.log('OK  已被处理 / 输入法组合中：不动作')
}

console.log('\nkeyboard e2e checks passed')
