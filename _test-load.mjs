/** 模拟宿主加载路径：apply 必须不抛错，且工具 + 路由都注册成功。 */
import assert from 'node:assert'
import { apply } from './index.js'

const routes = new Map()
const tools = []
const sections = []

function makeCtx(withConnection) {
  const ctx = {
    get: (name) => {
      if (name === 'connection') return withConnection ? ctx.connection : undefined
      if (name === 'systemPrompt') return { section: (s) => { sections.push(s); return () => {} } }
      return undefined
    },
    tools: { register: (tool) => { tools.push(tool) } },
    effect: (fn) => { fn(); return () => {} },
    inject: (deps, cb) => {
      assert.deepEqual(deps, ['connection'])
      if (withConnection) cb(ctx)
    },
  }
  if (withConnection) {
    ctx.connection = { fetch: { register: (route) => { routes.set(route.path, route); return () => {} } } }
  }
  return ctx
}

/* 1) 有 connection：工具 + 生成路由都要注册 */
tools.length = 0
routes.clear()
apply(makeCtx(true), {})
assert.equal(tools.length, 1, '工具必须注册')
assert.equal(routes.size, 1, '生成路由必须注册，实际 ' + routes.size)
assert.equal(tools[0].name, 'suggest_next_steps')
console.log('OK   有 connection：工具 + 路由都注册')

/* 2) 没有 connection：只注册工具，不抛错（旧宿主） */
tools.length = 0
routes.clear()
apply(makeCtx(false), {})
assert.equal(tools.length, 1, '没有 connection 也必须注册工具')
assert.equal(routes.size, 0, '没有 connection 时不注册路由')
console.log('OK   无 connection：工具照常注册，不抛错')

/* 3) auto:false：不注册生成路由 */
tools.length = 0
routes.clear()
apply(makeCtx(true), { auto: false })
assert.equal(routes.size, 0, 'auto:false 时不应注册补生成路由')
console.log('OK   auto:false：不注册补生成路由')

console.log('\nload checks passed')
