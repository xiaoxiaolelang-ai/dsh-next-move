/**
 * 样式与文案的静态一致性检查。
 *
 * 起因：0.1.22 加了 `.dns-why`、`.dns-stale`、`data-state="sent"` 三个选择器，
 * 但 CSS 里一条都没写——JSX 照常渲染、界面却"没有样式"，不报任何错。
 * 这类静默失效只能靠静态比对发现：
 *   1. JS 里出现的每个 className，CSS 里必须有对应规则
 *   2. 代码里用到的每个 t('key')，zh 与 en 字典里都必须有
 *   3. 用到的每个 data-* 状态值，CSS 里必须有对应选择器
 */
import fs from 'node:fs'
import assert from 'node:assert'

const src = fs.readFileSync(new URL('./client.js', import.meta.url), 'utf8')

/* CSS 文本（数组里的每一条字符串） */
const cssArray = /const CSS = \[([\s\S]*?)\n    \]\.join/.exec(src)?.[1] ?? ''
const css = [...cssArray.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1]).join('\n')

/* 1) className ↔ CSS */
const classNames = new Set([
  ...[...src.matchAll(/className: '([^']+)'/g)].flatMap((m) => m[1].split(/\s+/)),
  ...[...src.matchAll(/className: "([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/)),
].filter((name) => name !== ''))
const missingCss = [...classNames].filter((name) => !css.includes('.' + name))
assert.deepEqual(missingCss, [], `这些类名在 JS 里用了、CSS 里没有：${missingCss.join(', ')}`)

/* 2) data-* 状态值 ↔ CSS */
const stateValues = [...src.matchAll(/'?(data-[a-z-]+)'?:\s*[^,\n]*'(sent|1|warn|low|ok)'/g)].map((m) => [m[1], m[2]])
for (const [attr, value] of stateValues) {
  const selector = `[${attr}="${value}"]`
  const selectorSingle = `[${attr}='${value}']`
  assert.ok(
    css.includes(selector) || css.includes(selectorSingle),
    `JS 里设置了 ${attr}="${value}"，但 CSS 里没有 ${selector} 这类选择器`,
  )
}

/* 3) t('key') ↔ 字典（键可能带引号，也可能不带） */
const keysOf = (block) => new Set([
  ...[...block.matchAll(/'([^']+)':/g)].map((m) => m[1]),
  ...[...block.matchAll(/^\s{6}([A-Za-z][\w.]*):/gm)].map((m) => m[1]),
])
const zh = keysOf(/const zh = \{([\s\S]*?)\n    \}/.exec(src)?.[1] ?? '')
const en = keysOf(/const en = \{([\s\S]*?)\n    \}/.exec(src)?.[1] ?? '')
const usedKeys = [...new Set([...src.matchAll(/\bt\('([^']+)'\)/g)].map((m) => m[1]))]
for (const key of usedKeys) {
  assert.ok(zh.has(key), `t('${key}') 在 zh 字典里没有`)
  assert.ok(en.has(key), `t('${key}') 在 en 字典里没有`)
}

console.log(`OK  样式与文案一致：${classNames.size} 个类名、${usedKeys.length} 个文案键、${stateValues.length} 个状态选择器`)
