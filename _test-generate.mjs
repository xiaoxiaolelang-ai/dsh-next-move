/** generateActions 的单元测试：用假的 llm 服务，不触网。 */
import assert from 'node:assert'
import { generateActions, extractActions, clip } from './index.js'

function ctxWith(llm, selection) {
  return {
    get: (name) => (name === 'llm' ? llm : undefined),
    agentDefaultModel: { currentSelection: () => selection },
  }
}

const selection = { provider: 'deepseek', model: 'deepseek-flash' }

/* 1) 正常路径：模型回 JSON，解析成 actions */
{
  const ctx = ctxWith({
    async *stream(request) {
      // 输入必须被压缩
      const user = request.messages[1].content
      assert.ok(user.length <= 400 + 600 + 40, '输入必须压缩，实际 ' + user.length)
      assert.equal(request.maxTokens, 200)
      assert.equal(request.temperature, 0)
      yield { type: 'text', text: '```json\n{"actions":[{"angle":"standard","label":"继续","recommended":true}]}\n```' }
    },
  }, selection)

  const result = await generateActions(ctx, { user: 'x'.repeat(2000), assistant: 'y'.repeat(2000) })
  assert.equal(result.ok, true, '正常路径应成功')
  assert.equal(result.actions.length, 1)
  console.log('OK   正常路径：请求参数正确，JSON 围栏也能解析')
}

/* 2) 没有 llm / 没有模型：明确失败，不抛错 */
{
  assert.equal((await generateActions(ctxWith(undefined, selection), { user: 'a' })).reason, 'no-llm')
  const ctx = { get: () => ({ stream: async function* () {} }), agentDefaultModel: { currentSelection: () => undefined } }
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
    async *stream() { yield { type: 'text', text: '抱歉，我无法给出建议。' } },
  }, selection)
  assert.equal((await generateActions(ctx, { user: 'hello world, please continue' })).reason, 'unparseable')
  console.log('OK   不可解析：返回 unparseable')
}

/* 5) 工具函数单测 */
{
  assert.equal(extractActions('no json here'), null)
  assert.deepEqual(extractActions('{"actions":[{"angle":"stop","label":"停"}]}').length, 1)
  assert.ok(clip('a'.repeat(100), 10).endsWith('…'))
  console.log('OK   extractActions / clip')
}

console.log('\ngenerate checks passed')
