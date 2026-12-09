/**
 * Hook 顺序静态检查。
 *
 * 起因：0.1.23 把键盘监听写成 `React.useEffect` 挂在 `return null` **之后**。
 * 那一轮从"有建议"变成"没建议"时，hook 数量会变——React 会抛
 * "Rendered fewer hooks than expected"，而这个错误只在运行时、只在特定状态下出现。
 *
 * 测试里的 React 替身不检查 hook 顺序，所以功能测试永远抓不到这类问题；
 * 这里用静态检查兜住：turnTail 组件里不允许有 hook 出现在早返回之后。
 */
import fs from 'node:fs'
import assert from 'node:assert'

const lines = fs.readFileSync(new URL('./client.js', import.meta.url), 'utf8').split('\n')

/* 找到 turnTail 组件的范围：从它的定义开始，到下一个同缩进的 `}` 结束 */
const start = lines.findIndex((line) => /function NextStepsTail\s*\(/.test(line))
assert.ok(start >= 0, '找不到 turnTail 组件')

let end = lines.length
for (let i = start + 1; i < lines.length; i += 1) {
  if (/^      \}\s*$/.test(lines[i])) {
    end = i
    break
  }
}

const hooks = []
const earlyReturns = []
for (let i = start; i < end; i += 1) {
  const line = lines[i]
  if (/React\.use(State|Memo|Effect|SyncExternalStore|Ref|Callback|Reducer|Context)\s*\(/.test(line)) hooks.push(i + 1)
  if (/^\s{8}if \(.*\) return null\s*;?\s*$/.test(line)) earlyReturns.push(i + 1)
}

assert.ok(hooks.length > 0, '组件里应该有 hook')
assert.ok(earlyReturns.length > 0, '组件里应该有早返回（否则这条检查没有意义）')

const firstReturn = Math.min(...earlyReturns)
const offending = hooks.filter((line) => line > firstReturn)
assert.deepEqual(
  offending,
  [],
  `hook 不能出现在早返回之后（首个早返回在第 ${firstReturn} 行，违规 hook 在 ${offending.join(', ')} 行）——` +
    '那种写法在卡片出现/消失时会改变 hook 数量，React 直接报错',
)

console.log(`OK  hook 顺序：${hooks.length} 个 hook 全在第 ${firstReturn} 行早返回之前`)
