# 下一步建议 · dsh-next-move

在每轮回复下方给出一组可点的下一步建议：**2×2 最多四格**，每一条都只属于它自己那一轮。

建议是**按轮次投影**出来的：每个轮次尾部只读它自己那一轮的工具结果，所以历史轮次各自定格、新的一轮不会继承上一轮的按钮，晚到的结果也会触发重渲染。

## 设计取舍

- **按轮次投影，不共享状态。** 每个轮次尾部只回答一个问题：「在（本轮起点, 本轮收尾] 之间，有没有一条 `suggest_next_steps` 结果？」历史轮次各自定格在自己那一组，晚到的结果也会触发重渲染。没有 Map、没有 render 副作用、没有跨组件传递。
- **2×2 版式。** 一次最多四条：1 条整宽、2 条一行、3 条末条跨列、4 条标准 2×2。超过四条在 host 侧直接截断，不做"还有 N 条"——那会破坏版式。
- **三档视觉。** 主推用强调色（DeepSeek 蓝）16% 底 + 55% 描边 + 3px 左座条；常规用主文字色 8% 叠底；`stop` 用 5% 叠底、次级文字。**全部基于主题令牌与 alpha 叠加**，浅色/深色自动跟随，代码里没有一处硬编码颜色。
- **不突兀。** 不加卡片/边框/阴影，字号比正文小一档、两行截断，圆角与原生按钮同档；和下方「点赞那排」之间用宿主已有的 16px 间距，不额外补边距。
- **窄容器自适应。** 右侧栏打开或窗口变窄时，`@container ≤420px` 自动降成一列。

## 交互

- **点击** = 把建议文本作为你的消息发出去（走输入框的 setDraft → 落定 → submit）。
- **Shift+点击** = 只填进输入框，不发送，改完自己按回车。**草稿里已经有内容时是追加**（换行分隔），不会把你打的字冲掉。
- 发送**成功**才锁定按钮（该条标灰、其余禁用）；**提交失败会解锁并显示原因**，可以直接重试——不会出现"按钮全灰但什么都没发出去"。
- 悬停显示完整 `prompt`（当它比按钮文字长时）以及「Shift+点击只填入」的提示。
- 无障碍：这组按钮是一个 `role="group"` 区域，带本地化标题（"下一步建议" / "Next steps"）；每条按钮的文字本身就是动作描述。

## 安装

```
dsh plugin add dsh-next-move
```

或者插件管理器里添加 `dsh-next-move`。

> 同一个「轮次尾部」如果还有别的插件也往里放建议按钮，会出现两排；那种情况下同一时间只启用一个。

## 配置

写在 profile 的 `cordis.patch.yml` 里本插件那一行的 `config` 下：

```yaml
- id: next-move
  config:
    maxActions: 4      # 1-4，默认 4
    history: latest    # latest=只在最新一轮显示（默认）；all=每轮都显示当轮的建议
    prompt: always     # always=注册一条常驻指令，让模型每轮收尾都调用工具；off=不注册
    fallback: generic  # generic=通用建议（默认）；stale=回显上一轮；none=留空
    auto: true         # true=模型漏调时让宿主补生成一次建议（默认）；false=不补生成
```

## 为什么某轮可能没有按钮

建议优先来自**这一轮的工具调用结果**。插件注册一条常驻提示（`prompt: always`，order 10250，排在系统提示末尾），要求模型每轮收尾都调用 `suggest_next_steps`——例外只有「纯确认、且没有下一步可做」的那种回复。

这条提示只有 9 条精简规则（当前 191 词，测试约束 ≤ 200 词）：

- **每轮都要调用**，只有"纯确认且没有下一步"才免。
- **整轮工作完成后再调用**，调用后不要再运行工具，避免把中途进度当最终回答提前收轮。
- **首条 = 下一步**，标 `recommended`。判断标准：*"如果用户只说了‘继续’，他实际会做什么？"* 已经做完的事不算步骤。
- **需要用户在聊天外完成的事**，写成**他完成后会发的那句话**，而不是"你去……"的指令。
- 每条必须**落到具体对象**（文件、命令、报错或数值）；**一条真的胜过四条凑数**。
- `label` 是动作本身（对话语言），`prompt` 是用户真会发出去的那句话。
- 禁止泛泛填充，禁止让人再确认已经确认过的事。

提示词刻意**不绑定任何具体场景**（不出现 release / pipeline / merge 这类词），换到写代码、查资料、做文档都同样成立。测试里有两条断言守着这条底线：词数 ≤ 200，且不得出现那批场景词。

即便如此，**模型仍有可能漏掉某一轮**。漏掉时按 `fallback` 配置兜底（只作用于最新一轮，历史轮次不会借上一轮的建议）：

- `generic`（默认）：先让宿主补生成一次建议（`auto: true` 时；走 `llm.stream`，最多 200 token、temperature 0、8 秒超时）。模型优先取当前会话的 `modelSelection` 投影（`next`，取不到用 `lastUsed`），会话没有模型选择时才回落到全局默认模型。宿主通过 `session/event` 增量收集每轮最后一条可见 assistant 正文（最多 1600 字）和最后一条用户消息（最多 800 字），在 `turn/end` 后提前生成并按“会话 + 轮次”缓存，不再每轮同步读取整份 Session 日志；客户端请求时命中这份结果，不依赖会话页面当时是否挂载，也不重复调用模型。生成失败或 `auto: false` 时显示四条“通用建议”，界面会明确标注“通用建议（本轮模型未给）”，不会伪装成模型给的。
- `stale`：显示上一轮的建议并标注“上轮建议”，不调用补生成。
- `none`：本轮留空，不调用补生成。

补生成是 best-effort：没有可用模型、超时、返回无法解析等都会静默回落到通用建议。

如果 `suggest_next_steps` 的结果里 `actions` 为空或全部条目无效，客户端也按“本轮没有可用建议”处理并走同一套 fallback，不会因为拿到一个空 payload 就把整张卡片藏掉。

非用户开启的后台轮次不会显示建议，也不会请求自动补生成（0.1.33 起）。DSH 把真实用户输入渲染为 `user` / `steering` 节点，把任何非用户消息开启的新轮次（meow-memory 的记忆反思 / 梦境、定时任务、重试等）渲染为 `turn-trigger`，部分旧路径或注入路径可能呈现为 `context`；判断只看这一结构规则，不依赖某个插件名或 `source.kind` 前缀。这样 `history: latest` 不会把通用建议挂到后台轮次，也不让它们被 meow-memory 的折叠卡片一起收进去；`history: latest` 的“最新一轮”同样忽略这些轮次，所以后台任务结束后，上一个真实回复的建议卡片仍然保留。

## 原理与兼容

- **Host 半**：注册 `suggest_next_steps` 工具，负责清洗（按立场去重、只留一个推荐、推荐置顶、`stop` 沉底、截断到上限）。模型可见的工具结果只保留一条简短提示；给客户端的建议数据通过 `output.presentationMeta` 写入 `tool/result.meta`，不进入模型上下文，同时随 Session 日志持久化、可重放。旧会话里的 `dsh-next-move/v1` 文本 marker 仍可识别。
- **不重复收尾**：当最新一条 assistant 消息已经有非空正文、且 `suggest_next_steps` 是这条消息里唯一的工具调用时，Host 调用 DSH 的 `exec.concludeTurn()`，本轮直接完成，不再请求第二次模型回复。模型仍可沿用「先调用工具、再写正文」：此时不结束本轮，工具结果会让模型补写正文且本轮不要再次调用。与其他工具同批、没有有效条目、旧宿主没有该 API、或取不到会话时也安全降级，避免空回答、误截断其他工具结果或报错。
- **Client 半**：注册 `conversation.chat.turnTail` 渲染卡片，并用 `tool.call.toolview`（key `suggest_next_steps`）接管工具调用行、顺手采集一份兜底载荷；优先直接从 `tool/result.meta` 读 UI 数据，旧会话才回落到文本前缀深搜。用宿主给的 `turn.start.seq` / `turn.end.seq` 定位本轮的工具结果；按快照单遍建立 payload 与自动轮次索引（payload 命中/未命中都缓存，普通工具节点按名称预过滤），避免长会话每个轮次重复扫描全部节点。万一认不出来仍降级到采集器，且只挂最新一轮。
- **DSH 0.4 轮次边界**：DSH 0.4 的轮次尾部 `props.seq` 是收尾正文的消息序号，而 `suggest_next_steps` 常在正文之后调用；因此本轮结束边界优先取 `turn.end.seq`，仅旧宿主缺少该字段时才回落到 `props.seq`。这修复了正文之后调用工具时建议被漏认、退回自动生成的问题（0.1.32）。
- **零依赖**：不 import 任何 `@deepseek-ai/*` 包（本地目录安装时那些包解析不到），工具用明文 JSON Schema 直接注册。
- 声明 `engines.dsh >= 0.2.2-rc.1 <0.5.0-0`；当前 0.1.34 在 `0.4.0-rc.1` 与 `0.4.0-rc.2` 上验证。

## 重启后为什么还能看到

会话重新打开时，宿主会重放历史。重放出来的节点形状和实时流不一定一样，插件可能认不出里面那段数据，于是历史轮次的建议会消失。

所以插件会**自己记一份**：每次实时渲染出建议时，按「会话 + 该轮的收尾 seq」写进 localStorage（键 `dsh-next-move:tails:v1`，最多 400 条）。重启后如果节点重放认不出数据，就用记下的那一份；键里带着轮次，所以只可能是“这一轮自己的建议”，不会把上一轮的顶上来。

代价：清掉站点数据（localStorage）后，历史轮次的建议就真的没了——但只影响历史，不影响新的一轮。

## 已知限制

- 0.1.34 起客户端 UI 数据已移到 `tool/result.meta`，不再进入模型上下文；旧会话的历史 marker 文本只作为兼容读取路径。
- 如果宿主某轮没有提供 `turn.start.seq`，按轮定位会退化成"截至本轮"——那种情况下，某一轮没调用工具时可能沿用上一轮的建议。
- 客户端不导出 `Config`，配置项不做 schema 校验，取值时按默认值兜底。

## 开发与自检

`_test-*.mjs` 都在本包目录内、零依赖，路径按脚本自身位置解析，逐个用 `node` 执行即可（当前 11 个套件）：

- `_test-next-steps.mjs`：假 React 驱动真实组件，覆盖逐轮投影、`latest`/`all`、版式、缓存、跨会话隔离、采集兜底、空节点下的通用建议、`auto:false` 不请求补生成、空 payload 回落与本轮最后一条正文的补生成上下文。
- `_test-generate.mjs`：用 DSH 0.3.0-rc.5 / 0.4.0-rc.1 的真实流形状（顶层 `system`、`content` 块数组、`text-delta`/`block-end`）验证补生成请求与解析。
- `_test-host.mjs`：假 ctx 跑 Host 半边，验证工具注册、常驻提示 section 顺序、payload 的 `auto` 标记、`prompt: off`。
- `_test-prefetch.mjs`：验证 `turn/end` 后按会话 + 轮次预生成并缓存，客户端路由复用结果；已调用工具、子 agent、无 connection 时不重复生成。
- 其余：`_test-actions.mjs`（点击/重试/Shift 追加）、`_test-normalize.mjs`（动作清洗）、`_test-keyboard.mjs`（快捷键）、`_test-load.mjs`（可选 connection 与自动路由注册）、`_test-hooks.mjs`、`_test-styles.mjs`、`_test-version.mjs`。

## License

MIT

---

# dsh-next-move (English)

Clickable next-step suggestions under each reply: up to four, in a 2x2 grid, and **each turn only ever shows its own suggestions**.

Suggestions are **projected per turn**: each turn tail reads only its own turn's tool result, so historical turns keep their own set and a new turn never inherits the previous one's buttons.

- **Per-turn projection.** Each turn tail answers one question — *is there a `suggest_next_steps` result inside (this turn's start, this turn's end]?* Historical turns keep their own set; late results re-render. No shared map, no render-phase side effects, no cross-component handoff.
- **2x2 layout.** One entry spans the row, two sit side by side, three give the last one a full row, four make a clean 2x2. Anything beyond four is truncated host-side.
- **Three visual tiers.** Recommended: accent colour at 16% fill, 55% outline, 3px left bar. Normal: 8% ink overlay. `stop`: 5% overlay with secondary text. Everything is a theme token plus alpha, so light and dark follow the host with no literal colours.
- **Quiet by design.** No card, border or shadow; one step below body text, clamped to two lines, same corner radius as native buttons, reusing the host's existing 16px gap.
- **Narrow columns.** `@container (max-width: 420px)` collapses the grid to one column.

Interaction: click sends the text as your message; **Shift+click** only fills the composer; buttons disable after a click; failures are shown, never swallowed.

Since 0.1.34 the UI suggestion payload is stored in `tool/result.meta` via the tool output's `presentationMeta` (the model-visible result contains only a short notice, keeping suggestion JSON out of model context); legacy marker text in older sessions is still recognized. Fallback generation uses the session's current `modelSelection` projection before falling back to the global default model, and the host tracks turn context incrementally from `session/event` instead of reading the full Session log at every `turn/end`. The client builds its payload index and automated-turn index in one snapshot pass, caches misses, and prefilters non-suggestion tool nodes by name.

### Configuration

In the profile's `cordis.patch.yml`, on this plugin's row:

```yaml
- id: next-move
  config:
    maxActions: 4      # 1-4, default 4
    history: latest    # latest = newest turn only (default); all = every turn keeps its own
    prompt: always     # always = register a standing instruction so the tool is called every turn; off = don't
    fallback: generic  # generic = generic suggestions (default); stale = reuse the previous turn; none = leave blank
    auto: true         # true = ask the host to generate once when the model skips the call (default); false = no generation
```

Suggestions come from the turn's own tool call. With `prompt: always` (order 10250) the model is asked to call `suggest_next_steps` at the end of every reply and only after all work for the turn is complete. The call may come after the reply prose or before it; the Host only concludes the turn when the reply text is already present and the call is the only tool call in that message, so a call-first step still gets its final reply and a call-after-prose step does not get a duplicate one. If a turn still has no call, the newest turn falls back according to `fallback`: `generic` shows four explicitly labelled generic suggestions (after one small host-side generation when `auto` is true), `stale` reuses the previous turn's suggestions and labels them, and `none` leaves the turn blank. Auto-generation prefers the session's current model (`modelSelection` projection, then the global default) and reads the last visible assistant reply of the turn (up to 1600 characters) and the last user message (up to 800), not a long-string heuristic. Fallbacks never apply to historical turns.

When the latest assistant message already has visible text and `suggest_next_steps` is its only tool call, the Host calls DSH's `exec.concludeTurn()` so the turn completes without another model request. Tool-only calls without reply text, mixed tool batches, empty/invalid actions and older hosts without that API do not conclude the turn, avoiding empty answers or cutting off other tools.

If a tool result carries an empty or entirely invalid `actions` list, the client treats the turn as having no usable suggestions and applies the same fallback instead of hiding the card.

Turns not started by a human show no suggestions and never request auto-generation (since 0.1.33). DSH renders real user input as `user` / `steering` nodes, and any new turn opened by a non-user message (meow-memory reflection/dream, scheduled tasks, retries, etc.) as a `turn-trigger` (some legacy or injected paths may present it as `context`). The rule looks only at that structural distinction, not at a plugin name or a `source.kind` prefix. This keeps `history: latest` from placing generic suggestions on background turns and from letting meow-memory's fold card swallow them; `history: latest` also ignores those turns when choosing the newest one, so after a background task the previous real reply keeps its suggestion card.

Requires DSH `>= 0.2.2-rc.1 <0.5.0-0`; version 0.1.34 is verified on `0.4.0-rc.1` and `0.4.0-rc.2`. Zero dependencies. Only one plugin that adds rows to the turn tail should be enabled at a time. MIT.
