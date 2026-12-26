/** generateActions 的单元测试：用假的 llm 服务，不触网。 */
import assert from 'node:assert'
import { generateActions, extractActions, clip } from './index.js'

function ctxWith(llm, selection) {
  const services = {
    llm,
    agentDefaultModel: { currentSelection: () => selection },
  }
  return {
    /* 真实 Cordis 里未 inject 的服务只能通过 get() 读，直接 ctx.agentDefaultModel 会抛错。 */
    get: (name) => services[name],
  }
}

const selection = { provider: 'deepseek', model: 'deepseek-flash' }

/* 1) 正常路径：模型回 JSON，解析成 actions */
{
  const ctx = ctxWith({
    async *stream(request) {
      // DSH 0.3.0-rc.5 GenerateOptions：system 是顶层字段，
      // messages 里只有 user，并且 content 必须是 text 块数组。
      assert.ok(typeof request.system === 'string' && request.system.length > 0, 'system 必须走顶层字段')
      assert.equal(request.messages.length, 1)
      assert.equal(request.messages[0].role, 'user')
      assert.ok(Array.isArray(request.messages[0].content), 'content 必须是块数组')
      assert.equal(request.messages[0].content[0].type, 'text')
      const user = request.messages[0].content[0].text
      assert.ok(user.length <= 800 + 1600 + 40, '输入必须压缩，实际 ' + user.length)
      assert.equal(request.maxTokens, 200)
      assert.equal(request.temperature, 0)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '```json\n{"actions":[' }
      yield { type: 'text-delta', index: 0, text: '{"angle":"standard","label":"继续","recommended":true}]}\n```' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }, selection)

  const result = await generateActions(ctx, { user: 'x'.repeat(2000), assistant: 'y'.repeat(2000) })
  assert.equal(result.ok, true, '正常路径应成功')
  assert.equal(result.actions.length, 1)
  assert.equal(result.actions[0].label, '继续')
  console.log('OK   正常路径：rc.5 的 system/content 形状正确，text-delta 拼接后 JSON 围栏也能解析')
}

/* 2) 没有 llm / 没有模型：明确失败，不抛错 */
{
  assert.equal((await generateActions(ctxWith(undefined, selection), { user: 'a' })).reason, 'no-llm')
  const ctx = {
    get: (name) => (name === 'llm'
      ? { stream: async function* () {} }
      : name === 'agentDefaultModel' ? { currentSelection: () => undefined } : undefined),
  }
  assert.equal((await generateActions(ctx, { user: 'a' })).reason, 'no-model')
  console.log('OK   缺少 llm / 模型：返回明确 reason')
}

/* 3) 空上下文：不发起请求 */
{
  const ctx = ctxWith({ stream: async function* () { throw new Error('不该被调用') } }, selection)
  assert.equal((await generateActions(ctx, {})).reason, 'no-context')
  console.log('OK   空上下文：直接失败，不调用模型')
}

/* 4) 模型输出不可解析 → unparseable */
{
  const ctx = ctxWith({
    async *stream() { yield { type: 'text-delta', index: 0, text: '抱歉，我无法给出建议。' } },
  }, selection)
  assert.equal((await generateActions(ctx, { user: 'hello world, please continue' })).reason, 'unparseable')
  console.log('OK   不可解析：返回 unparseable')
}

/* 4b) 没有 text-delta、只给了完整 block-end 时也要能解析（兼容另一条流路径） */
{
  const ctx = ctxWith({
    async *stream() {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '{"actions":[{"angle":"standard","label":"继续"}]}' } }
    },
  }, selection)
  const result = await generateActions(ctx, { user: 'hello world, please continue' })
  assert.equal(result.ok, true, 'block-end 兜底应能解析')
  assert.deepEqual(result.actions.map((a) => a.label), ['继续'])
  console.log('OK   block-end：没有 text-delta 时用完整文本块兜底')
}

/* 5) 工具函数单测 */
{
  assert.equal(extractActions('no json here'), null)
  assert.deepEqual(extractActions('{"actions":[{"angle":"stop","label":"停"}]}').length, 1)
  assert.ok(clip('a'.repeat(100), 10).endsWith('…'))
  console.log('OK   extractActions / clip')
}

console.log('\ngenerate checks passed')
