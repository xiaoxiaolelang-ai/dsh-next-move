/**
 * 下一步建议（dsh-next-move）—— Client 半边。
 *
 * 数据只走一条路：这一轮自己的工具结果。**没有共享 Map、没有 render 副作用、
 * 没有跨组件传递**——每个轮次尾部只回答一个纯问题：
 *   「在 (本轮起点, 本轮收尾] 之间，有没有一条 suggest_next_steps 结果？」
 * 因此历史轮次各自定格在自己的建议上，晚到的结果也会触发重渲染。
 *
 * 轮次边界来自宿主的 TurnTailOwnerProps：`turn.start.seq` / `turn.end.seq`，
 * 收尾序号另有 `seq` 参数可兜底。
 */
window.__ModuleLoader__.load({
  id: 'dsh-next-move',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'dsh-next-move'
    const MARKER = 'dsh-next-move/v1'
    const GENERATE_URL = '/api/dsh-next-move/generate'
    const AUTO_CACHE = 'dsh-next-move:auto:v1'
    const AUTO_MAX = 24
    const AUTO_USER_CHARS = 800
    const AUTO_ASSISTANT_CHARS = 1600
    /* 最近一次从宿主结果里读到的兜底模式；没读到过就按 generic。 */
    let lastFallback = 'generic'
    /* 宿主是否允许"补生成"；默认允许。 */
    let lastAuto = true
    /* 补生成失败原因：挂到角标 title 上，便于定位。 */
    let autoFailReason = ''
    /** 只显示最新一轮时，历史轮次整段不渲染。 */
    const VISIBLE_TIERS = { rec: 'rec', normal: 'normal', weak: 'weak' }

    /* ------------------------------------------------------------------ *
     * 数据：从工具结果里取出算好的 actions
     * ------------------------------------------------------------------ */

    /**
     * 模型这一轮没调用工具时的兜底：四条通用动作。
     * 它们与上下文无关，所以界面上会标注"通用建议"，不会伪装成模型给的建议。
     */
    function genericActions(t) {
      return [
        { angle: 'standard', label: t('generic.continue'), prompt: t('generic.continuePrompt'), recommended: true },
        { angle: 'cautious', label: t('generic.details'), prompt: t('generic.detailsPrompt') },
        { angle: 'bold', label: t('generic.next'), prompt: t('generic.nextPrompt') },
        { angle: 'stop', label: t('generic.stop'), prompt: t('generic.stopPrompt') },
      ]
    }

    /** 命中 MARKER 的那段文本 → actions；不是我们的段落返回 null。 */
    function parseMarkerText(text) {
      if (typeof text !== 'string' || !text.startsWith(MARKER)) return null
      try {
        const parsed = JSON.parse(text.slice(MARKER.length).trim())
        if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.actions)) return null
        /* 兜底模式由宿主配置决定：generic（默认）/ none / stale。 */
        const fallback = parsed.fallback === 'none' || parsed.fallback === 'stale' ? parsed.fallback : 'generic'
        lastFallback = fallback
        lastAuto = parsed.auto !== false
        /* 空 actions 说明这一轮没有任何可用建议：按“没有 payload”处理，
           让最新一轮走 generic/auto 兜底；否则 payload 非空但 items 为空，整张卡片会消失。 */
        if (parsed.actions.length === 0) return null
        return { actions: parsed.actions, mode: parsed.mode === 'all' ? 'all' : 'latest', fallback }
      } catch {
        return null
      }
    }

    /** New carrier: the host persists UI data on tool/result.meta, outside model context. */
    function parseMetaPayload(meta) {
      if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) return null
      if (meta.marker !== MARKER || !Array.isArray(meta.actions)) return null
      const fallback = meta.fallback === 'none' || meta.fallback === 'stale' ? meta.fallback : 'generic'
      lastFallback = fallback
      lastAuto = meta.auto !== false
      if (meta.actions.length === 0) return null
      return { actions: meta.actions, mode: meta.mode === 'all' ? 'all' : 'latest', fallback }
    }

    /** Read one tool-call node: metadata first, legacy model-visible marker as fallback. */
    function payloadFromToolNode(node) {
      const root = node?.data?.root
      if (root !== null && typeof root === 'object') {
        const toolName = typeof root.name === 'string'
          ? root.name
          : typeof root.call?.name === 'string' ? root.call.name : ''
        if (toolName !== '' && toolName !== 'suggest_next_steps') return null
        const fromMeta = parseMetaPayload(root.meta)
        if (fromMeta !== null) return fromMeta
      }
      return findPayload(node, { steps: 1500 })
    }

    /**
     * 在一个 chat 节点里找我们的数据段。
     *
     * 节点内部形状不是公开契约，所以这里不按固定路径取值，而是有界地深搜
     * 字符串——命中 MARKER 就算找到。宁可多走几步，也不依赖某个字段名。
     */
    function findPayload(value, budget) {
      const seen = new Set()
      const stack = [value]
      let steps = 0
      while (stack.length > 0 && steps < budget.steps) {
        steps += 1
        const current = stack.pop()
        if (typeof current === 'string') {
          const hit = parseMarkerText(current)
          if (hit !== null) return hit
          continue
        }
        if (current === null || typeof current !== 'object') continue
        if (seen.has(current)) continue
        seen.add(current)
        if (Array.isArray(current)) {
          for (let i = current.length - 1; i >= 0; i -= 1) stack.push(current[i])
          continue
        }
        for (const key of Object.keys(current)) stack.push(current[key])
      }
      return null
    }

    /** 从一轮的节点里抓少量文本：给补生成用的上下文，必须短。 */
    /**
     * 从当前轮次的节点里取最后一条可见 assistant 正文和用户消息。
     * 不能按字符串长度猜：长回答会被 700 字上限排除，旧回答/代码块反而可能胜出。
     * 快照里没有可识别的 assistant-step 节点时返回 null，由旧启发式兜底。
     */
    function collectTurnContext(store, order, startSeq, endSeq) {
      if (!Array.isArray(order) || typeof startSeq !== 'number' || typeof endSeq !== 'number') return null
      const read = typeof store?.get === 'function' ? (key) => store.get(key) : (key) => store?.[key]
      let user = ''
      let assistant = ''
      for (const key of order) {
        let node
        try { node = read(key) } catch { continue }
        if (node === null || node === undefined) continue
        const seq = nodeSeq(node)
        if (typeof seq !== 'number' || seq < startSeq || seq > endSeq) continue
        if (node.kind === 'assistant-step') {
          const blocks = node.data?.blocks
          if (!Array.isArray(blocks)) continue
          const text = blocks
            .filter((block) => block?.kind === 'text' && typeof block.text === 'string')
            .map((block) => block.text)
            .join('')
            .trim()
          if (text !== '') assistant = text
        } else if (node.kind === 'user' || node.kind === 'steering') {
          const content = node.data?.content
          const text = (typeof content === 'string' ? content : typeof content?.text === 'string' ? content.text : '').trim()
          if (text !== '') user = text
        }
      }
      if (assistant === '') return null
      return { user: user.slice(-AUTO_USER_CHARS), assistant: assistant.slice(-AUTO_ASSISTANT_CHARS) }
    }

    /** 节点形状变化时的旧启发式兜底；正常会话优先走 collectTurnContext。 */
    function collectLegacyContext(block, budget) {
      const out = []
      const seen = new Set()
      const stack = [block]
      let steps = 0
      while (stack.length > 0 && steps < budget.steps) {
        steps += 1
        const current = stack.pop()
        if (typeof current === 'string') {
          if (
            current.length >= 24
            && current.length <= 700
            && !current.startsWith(MARKER)
            && !current.startsWith('{')
            && !current.startsWith('[')
            && !seen.has(current)
          ) {
            seen.add(current)
            out.push(current)
          }
          continue
        }
        if (current === null || typeof current !== 'object') continue
        if (seen.has(current)) continue
        seen.add(current)
        if (Array.isArray(current)) {
          for (let i = current.length - 1; i >= 0; i -= 1) stack.push(current[i])
          continue
        }
        for (const key of Object.keys(current)) stack.push(current[key])
      }
      out.sort((a, b) => a.length - b.length)
      const assistant = out.length > 0 ? out[out.length - 1] : ''
      const user = out.length > 1 ? out[out.length - 2] : ''
      return { user: user.slice(-400), assistant: assistant.slice(-600) }
    }

    function collectContext(store, order, startSeq, endSeq, budget) {
      return collectTurnContext(store, order, startSeq, endSeq) ?? collectLegacyContext(store, budget)
    }

    /** 模型输出不可信：只留能渲染的条目，并保证恰有一条推荐。 */
    function sanitizeAuto(actions) {
      if (!Array.isArray(actions)) return null
      const out = []
      for (const item of actions) {
        if (item === null || typeof item !== 'object') continue
        const label = typeof item.label === 'string' ? item.label.trim() : ''
        if (label === '') continue
        const angle = ['standard', 'cautious', 'bold', 'alternative', 'stop'].includes(item.angle) ? item.angle : 'standard'
        const prompt = typeof item.prompt === 'string' && item.prompt.trim() !== '' ? item.prompt.trim() : label
        out.push({ angle, label, prompt, recommended: item.recommended === true })
        if (out.length === 4) break
      }
      if (out.length === 0) return null
      const recommended = out.filter((item) => item.recommended === true)
      if (recommended.length === 0) out[0].recommended = true
      else if (recommended.length > 1) recommended.slice(1).forEach((item) => { item.recommended = false })
      return out
    }

    function readAutoCache(key) {
      try {
        const raw = window.localStorage.getItem(AUTO_CACHE)
        const all = raw === null ? {} : JSON.parse(raw)
        return sanitizeAuto(all[key])
      } catch {
        return null
      }
    }

    function writeAutoCache(key, actions) {
      try {
        const raw = window.localStorage.getItem(AUTO_CACHE)
        const all = raw === null ? {} : JSON.parse(raw)
        all[key] = actions
        const keys = Object.keys(all)
        for (const stale of keys.slice(0, Math.max(0, keys.length - AUTO_MAX))) delete all[stale]
        window.localStorage.setItem(AUTO_CACHE, JSON.stringify(all))
      } catch {
        // 存不下不影响渲染
      }
    }

    async function requestAutoActions(context, identity) {
      const request = typeof window !== 'undefined' && typeof window.fetch === 'function' ? window.fetch.bind(window) : null
      if (request === null) return null
      try {
        const body = identity === undefined ? context : { ...context, ...identity }
        const response = await request(GENERATE_URL, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body),
        })
        if (!response.ok) return null
        const data = await response.json()
        if (data !== null && data.ok === true) {
          autoFailReason = ''
          return sanitizeAuto(data.actions)
        }
        autoFailReason = data !== null && typeof data.reason === 'string' ? data.reason : 'unknown'
        return null
      } catch {
        return null
      }
    }

    /** 节点的收尾序号：公开字段先后试一遍，取不到就算了。 */
    function nodeSeq(node) {
      if (node === null || typeof node !== 'object') return undefined
      const candidates = [node.anchorSeq, node.seq, node.data?.seq, node.data?.anchorSeq, node.data?.closing?.finalNode?.seq]
      for (const candidate of candidates) if (typeof candidate === 'number') return candidate
      return undefined
    }

    /**
     * DSH 只把真实用户输入变成 `user` / `steering` 节点；由任何非用户消息开启的
     * 新轮次（插件后台任务、定时任务、重试等）是 `turn-trigger` 节点，部分旧路径
     * 或注入路径可能呈现为 `context`。建议只属于真实用户发起的轮次：没有 human
     * 节点、但带 trigger / context 输入节点的轮次整体忽略。节点形状无法判断时保持
     * 旧行为（不误伤旧宿主）。
     */
    function isAutomatedTurn(store, order, startSeq, endSeq, turnNumber) {
      if (store === null || store === undefined || !Array.isArray(order)) return false
      /* Real ChatNodes carry `location.turn.turn`; buildIndex folds every node once
         per snapshot into this map so each turn tail is an O(1) lookup instead of
         rescanning the whole session order for every rendered tail. */
      if (indexCache.store === store && indexCache.order === order && typeof turnNumber === 'number') {
        const info = indexCache.automatedByTurn.get(turnNumber)
        if (info !== undefined) return !info.hasHuman && (info.hasTrigger || info.hasContext)
      }
      const hasRange = typeof startSeq === 'number' && typeof endSeq === 'number'
      const hasTurn = typeof turnNumber === 'number'
      if (!hasRange && !hasTurn) return false
      const read = typeof store.get === 'function' ? (key) => store.get(key) : (key) => store[key]
      let hasHuman = false
      let hasTrigger = false
      let hasContext = false
      for (const key of order) {
        let node
        try { node = read(key) } catch { continue }
        if (node === null || node === undefined) continue
        const seq = nodeSeq(node)
        const inRange = hasRange && typeof seq === 'number' && seq >= startSeq && seq <= endSeq
        const location = node.location
        const inTurn = hasTurn && (location?.kind === 'turn' || location?.kind === 'step') && location.turn?.turn === turnNumber
        if (!inRange && !inTurn) continue
        if (node.kind === 'user' || node.kind === 'steering') hasHuman = true
        else if (node.kind === 'turn-trigger') hasTrigger = true
        else if (node.kind === 'context') hasContext = true
      }
      return !hasHuman && (hasTrigger || hasContext)
    }

    /** 命中过的节点对象记下来，同一个节点只深搜一次（节点快照是不可变的）。 */
    const payloadByNode = new WeakMap()

    /** 会话节点快照 → 有序的 [{ seq, payload }]；同一个快照只算一次。 */
    let indexCache = { store: null, order: null, list: [], automatedByTurn: new Map() }
    function buildIndex(store, order) {
      // 缓存键必须同时带上 order：节点店可能是同一个对象而顺序数组换了新的，
      // 只看 store 会把上一轮的结果一直复用下去——正是这次要防的那类 bug。
      if (indexCache.store === store && indexCache.order === order && store !== null) return indexCache.list
      const list = []
      const automatedByTurn = new Map()
      const noteTurn = (node) => {
        const location = node?.location
        const turn = (location?.kind === 'turn' || location?.kind === 'step') ? location.turn?.turn : undefined
        if (typeof turn !== 'number') return
        let info = automatedByTurn.get(turn)
        if (info === undefined) {
          info = { hasHuman: false, hasTrigger: false, hasContext: false }
          automatedByTurn.set(turn, info)
        }
        if (node.kind === 'user' || node.kind === 'steering') info.hasHuman = true
        else if (node.kind === 'turn-trigger') info.hasTrigger = true
        else if (node.kind === 'context') info.hasContext = true
      }
      if (store !== null && store !== undefined && Array.isArray(order)) {
        const read = typeof store.get === 'function' ? (key) => store.get(key) : (key) => store[key]
        for (const key of order) {
          let node
          try {
            node = read(key)
          } catch {
            continue
          }
          if (node === null || node === undefined) continue
          noteTurn(node)
          // 只有工具调用节点可能带着我们的数据段；其余节点直接跳过，长会话才不卡。
          const kind = typeof node.kind === "string" ? node.kind : ""
          if (kind !== "" && kind !== "tool-call") continue
          let payload = payloadByNode.get(node)
          if (payload === undefined) {
            payload = payloadFromToolNode(node)
            /* Cache negative results too: immutable non-suggestion nodes must not be
               deep-searched again on every later snapshot. */
            payloadByNode.set(node, payload)
          }
          if (payload === null) continue
          list.push({ seq: nodeSeq(node), payload })
        }
      }
      list.sort((a, b) => (a.seq ?? -1) - (b.seq ?? -1))
      indexCache = { store: store ?? null, order: order ?? null, list, automatedByTurn }
      return list
    }

    /* ------------------------------------------------------------------ *
     * 兜底通道：万一节点形状对不上，用采集器保底（仍然只显示最新一轮）
     * ------------------------------------------------------------------ */

    const seenCalls = new Set()
    const EMPTY_FALLBACK = { payload: null }
    /** 兜底值按会话分开：切会话时不能把上一个会话的最后一条喂过来。 */
    const fallbackBySession = new Map()
    const fallbackListeners = new Set()
    function publishFallback(sessionId, callId, payload) {
      if (payload === null || seenCalls.has(callId)) return
      seenCalls.add(callId)
      fallbackBySession.set(sessionId, { payload })
      for (const listener of fallbackListeners) listener()
    }
    function subscribeFallback(listener) {
      fallbackListeners.add(listener)
      return () => fallbackListeners.delete(listener)
    }
    function fallbackOf(sessionId) {
      return fallbackBySession.get(sessionId) ?? EMPTY_FALLBACK
    }

    /* ------------------------------------------------------------------ *
     * 轮次级持久化：重启后历史轮次还原不出建议时，用自己记下的那份
     *
     * 为什么需要：工具结果在会话日志里是全的，但重启后宿主重建出来的节点
     * 形状不一定还能被 findPayload 认出来（实时流和重放是两条路径）。
     * 这里按「会话 + 该轮收尾 seq」存一份，键就是轮次的持久序号，
     * 所以不会跨轮串味；取不到也只是没有，绝不回显上一轮。
     * ------------------------------------------------------------------ */

    const TAIL_STORE = 'dsh-next-move:tails:v1'
    const TAIL_STORE_MAX = 400

    // 内存镜像：localStorage 只有本插件在写，读一次就够。
    // 没有它的话，每个 tail 每次重渲都要 JSON.parse 整份存储——
    // 流式生成期间 tail 会反复重渲，那是实打实的卡顿来源。
    let tailStoreMirror = null
    // 已经写过的键 → 序列化后的内容；内容没变就不再写盘。
    const tailStoreWritten = new Map()

    function readTailStore() {
      if (tailStoreMirror !== null) return tailStoreMirror
      try {
        const raw = window.localStorage.getItem(TAIL_STORE)
        const parsed = raw === null ? null : JSON.parse(raw)
        tailStoreMirror = parsed !== null && typeof parsed === 'object' ? parsed : {}
      } catch {
        tailStoreMirror = {}
      }
      return tailStoreMirror
    }

    function tailKey(sessionId, endSeq) {
      return sessionId + '|' + String(endSeq)
    }

    function recallTail(sessionId, endSeq) {
      if (sessionId === '' || typeof endSeq !== 'number') return null
      const saved = readTailStore()[tailKey(sessionId, endSeq)]
      if (saved === null || typeof saved !== 'object') return null
      const actions = Array.isArray(saved.actions) ? saved.actions : null
      if (actions === null || actions.length === 0) return null
      return { mode: saved.mode === 'all' ? 'all' : 'latest', actions }
    }

    /** 该会话里收尾序号小于 endSeq 的最近一条记录；没有就返回 -1。 */
    function latestTailBefore(sessionId, endSeq) {
      if (sessionId === '' || typeof endSeq !== 'number') return -1
      const prefix = sessionId + '|'
      let best = -1
      for (const key of Object.keys(readTailStore())) {
        if (!key.startsWith(prefix)) continue
        const seq = Number.parseInt(key.slice(prefix.length), 10)
        if (!Number.isInteger(seq) || seq >= endSeq) continue
        if (seq > best) best = seq
      }
      return best
    }

    function rememberTail(sessionId, endSeq, payload) {
      if (sessionId === '' || typeof endSeq !== 'number' || payload === null) return
      if (!Array.isArray(payload.actions) || payload.actions.length === 0) return
      const key = tailKey(sessionId, endSeq)
      const record = {
        mode: payload.mode === 'all' ? 'all' : 'latest',
        actions: payload.actions,
      }
      const stamp = JSON.stringify(record)
      // 内容没变就什么都不做：流式期间 tail 会反复重渲，不能每次都写盘。
      if (tailStoreWritten.get(key) === stamp) return
      tailStoreWritten.set(key, stamp)
      try {
        const all = readTailStore()
        all[key] = record
        const keys = Object.keys(all)
        if (keys.length > TAIL_STORE_MAX) {
          for (const stale of keys.slice(0, keys.length - TAIL_STORE_MAX)) {
            delete all[stale]
            tailStoreWritten.delete(stale)
          }
        }
        window.localStorage.setItem(TAIL_STORE, JSON.stringify(all))
      } catch {
        // 存不下就只靠当次会话内的通道；镜像里留着，本次会话仍可还原
      }
    }

    function Capture(props) {
      const payload = React.useMemo(() => {
        try {
          const block = props.block
          const fromMeta = parseMetaPayload(block?.meta)
            ?? parseMetaPayload(block?.data?.root?.meta)
            ?? parseMetaPayload(block?.root?.meta)
          return fromMeta !== null ? fromMeta : findPayload(block, { steps: 600 })
        } catch {
          return null
        }
      }, [props.block])
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      React.useEffect(() => {
        if (payload !== null && sessionId !== '') publishFallback(sessionId, String(props.callId ?? ''), payload)
      }, [payload, props.callId, sessionId])
      return null
    }

    /* ------------------------------------------------------------------ *
     * 「哪一轮是最新」：轮次尾部各自登记收尾序号，取最大值
     * ------------------------------------------------------------------ */

    /** sessionId → 已挂载的轮次收尾号；跨会话比大小没有意义，必须分开。 */
    const tailSeqs = new Map()
    const tailListeners = new Set()
    function subscribeTails(listener) {
      tailListeners.add(listener)
      return () => tailListeners.delete(listener)
    }
    function maxTailSeqOf(sessionId) {
      const set = tailSeqs.get(sessionId)
      if (set === undefined || set.size === 0) return undefined
      let max
      for (const seq of set) if (max === undefined || seq > max) max = seq
      return max
    }
    function notifyTails() {
      for (const listener of tailListeners) listener()
    }

    /* ------------------------------------------------------------------ *
     * 提交与填入
     * ------------------------------------------------------------------ */

    /** 取 Alt+数字对应的序号：优先 event.key，回退 event.code（部分布局下 Alt+数字的 key 不是数字）。 */
    function digitOf(event) {
      const fromKey = Number.parseInt(String(event.key ?? ''), 10)
      if (Number.isInteger(fromKey) && fromKey >= 1 && fromKey <= 9) return fromKey
      const byCode = /^(?:Digit|Numpad)([1-9])$/.exec(String(event.code ?? ''))
      return byCode === null ? null : Number.parseInt(byCode[1], 10)
    }

    function composerShell(ctx, sessionId) {
      try {
        const conversation = ctx.get('conversation')
        const input = conversation?.input
        return typeof input?.shell === 'function' ? input.shell(sessionId) : undefined
      } catch {
        return undefined
      }
    }

    function draftWriter(ctx, sessionId) {
      const shell = composerShell(ctx, sessionId)
      if (shell === undefined) return undefined
      const actions = shell.actions
      if (actions !== undefined && actions !== null && typeof actions.setDraft === 'function') {
        return (text) => actions.setDraft(text)
      }
      return typeof shell.setDraft === 'function' ? (text) => shell.setDraft(text) : undefined
    }

    /** 写草稿 → 等草稿真的落定 → 提交（setDraft 走异步编辑器，同 tick 提交会是空的）。 */
    function sendAsUser(ctx, sessionId, text) {
      const shell = composerShell(ctx, sessionId)
      if (shell === undefined) throw new Error('no composer shell')
      const write = draftWriter(ctx, sessionId)
      if (write === undefined) throw new Error('composer exposes no setDraft')
      const submit = shell.actions !== undefined && typeof shell.actions.submit === 'function'
        ? () => shell.actions.submit()
        : typeof shell.submit === 'function' ? () => shell.submit() : undefined
      if (submit === undefined) throw new Error('composer exposes no submit')
      write(text)
      // 返回 Promise：submit 在定时器里抛错也要能被上层看到，否则 UI 会显示"已发送"
      // 而实际什么都没发生，而且按钮再也点不了。
      return new Promise((resolve) => {
        let tries = 0
        const settle = () => {
          let draft
          try {
            draft = shell.state.getSnapshot().draft
          } catch {
            draft = undefined
          }
          if (draft === text || tries >= 12) {
            const fail = (error) => resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
            try {
              const pending = submit()
              // submit 也可能返回 Promise：它的拒绝同样不能被当成"发送成功"。
              if (pending !== undefined && pending !== null && typeof pending.then === 'function') {
                pending.then(() => resolve({ ok: true }), fail)
                return
              }
              resolve({ ok: true })
            } catch (error) {
              fail(error)
            }
            return
          }
          tries += 1
          window.setTimeout(settle, 25)
        }
        window.setTimeout(settle, 0)
      })
    }

    /** 读输入框里现有的草稿；读不到就当作空。 */
    function currentDraft(ctx, sessionId) {
      const shell = composerShell(ctx, sessionId)
      if (shell === undefined || shell.state === undefined || typeof shell.state.getSnapshot !== 'function') return ''
      try {
        const draft = shell.state.getSnapshot().draft
        return typeof draft === 'string' ? draft : ''
      } catch {
        return ''
      }
    }

    /**
     * Shift + 点击：把建议塞进输入框但不发送。
     * 已有草稿时**追加**而不是覆盖——用户可能已经打了半句话，
     * 直接替换会把他的内容弄丢。
     */
    function fillComposer(ctx, sessionId, text) {
      const write = draftWriter(ctx, sessionId)
      if (write === undefined) throw new Error('composer exposes no setDraft')
      const existing = currentDraft(ctx, sessionId)
      const trimmed = existing.replace(/[\s\u3000]+$/, '')
      write(trimmed === '' ? text : trimmed + '\n' + text)
      const shell = composerShell(ctx, sessionId)
      if (shell !== undefined && typeof shell.focus === 'function') shell.focus()
    }

    /* ------------------------------------------------------------------ *
     * 样式：三档视觉，全部走主题令牌
     * ------------------------------------------------------------------ */

    const CSS = [
      '.dns-root{margin:0;padding:2px 0 0;max-width:100%;container-type:inline-size}',
      '.dns-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin:0}',
      /* 窄容器（右侧栏打开、窄窗口）自动降成一列，2×2 不硬撑。 */
      '@container (max-width:420px){.dns-grid{grid-template-columns:minmax(0,1fr)}}',
      /* 普通档：用「主文字色 7% 叠在透明上」做底，浅色下是浅灰、深色下是微亮，两侧都看得见。
         先给一条 layer-2 兜底，再给 color-mix 覆盖（老内核忽略后者也不至于没底）。 */
      '.dns-btn{position:relative;display:flex;align-items:center;gap:8px;box-sizing:border-box;min-width:0;width:100%;margin:0;padding:10px 12px;border:0;border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-layer-2,#f2f3f5);background:color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a1a) 8%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a1a) 10%,transparent);color:var(--dsw-alias-label-primary,#1a1a1a);font:inherit;font-size:13px;line-height:1.55;text-align:left;cursor:pointer;transition:background-color .12s ease}',
      '@media (hover:hover){.dns-btn:hover{background:var(--dsw-alias-interactive-bg-active,#e6e8ec);background:color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a1a) 12%,transparent)}}',
      '.dns-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary,#4d6bfe));outline-offset:2px}',
      '.dns-btn:disabled{opacity:.55;cursor:default}',
      /* 主推：品牌色 16% 底 + 55% 描边 + 3px 左座条。 */
      '.dns-btn[data-tier="rec"]{padding-left:15px;background:var(--dsw-alias-bg-layer-2,#f2f3f5);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe)) 16%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe)) 55%,transparent)}',
      '@media (hover:hover){.dns-btn[data-tier="rec"]:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe)) 22%,transparent)}}',
      '.dns-btn[data-tier="rec"]:before{content:"";position:absolute;left:0;top:9px;bottom:9px;width:3px;border-radius:0 2px 2px 0;background:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#4d6bfe))}',
      /* 弱档（stop）：4% 底 + 次级文字；不再完全透明，能看出是一张可点的卡。 */
      '.dns-btn[data-tier="weak"]{background:color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a1a) 5%,transparent);color:var(--dsw-alias-label-secondary,#6b6f76)}',
      '@media (hover:hover){.dns-btn[data-tier="weak"]:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a1a) 9%,transparent);color:var(--dsw-alias-label-primary,#1a1a1a)}}',
      '.dns-label{min-width:0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}',
      /* 标签与理由排成一列；没有理由时行为与原来一致（只有一行）。 */
      '.dns-copy{display:flex;flex-direction:column;gap:2px;flex:1;min-width:0}',
      '.dns-why{font-size:11px;line-height:1.35;color:var(--dsw-alias-label-secondary,#6b6f76);overflow:hidden;-webkit-line-clamp:2;-webkit-box-orient:vertical;display:-webkit-box;word-break:break-word}',
      /* 已发送：整颗按钮沉下去，和「可点」明确区分。 */
      '.dns-btn[data-state="sent"]{background:transparent;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a1a) 8%,transparent);color:var(--dsw-alias-label-secondary,#6b6f76)}',
      /* 回落卡片：整组降不透明度，并在上方给一条来源说明。 */
      '.dns-root[data-stale="1"] .dns-grid{opacity:.72}',
      '.dns-stale,.dns-auto,.dns-generic{align-self:flex-start;margin:0 0 6px 2px;font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:10px;letter-spacing:.08em;color:var(--dsw-alias-label-caption,#8a919c)}',
      '.dns-error{grid-column:1/-1;margin:0;color:var(--dsw-alias-state-error-primary,#c0392b);font-size:12px;line-height:1.6;word-break:break-word}',
      '@media (prefers-reduced-motion:reduce){.dns-btn{transition:none}}',
    ].join('')

    /** 官方的 styles 服务优先；取不到才自己插一个 <style>，并把移除交给卸载。 */
    function installStyles(ctx) {
      try {
        const styles = ctx.get('styles')
        if (styles !== undefined && styles !== null && typeof styles.insert === 'function') {
          styles.insert(CSS)
          return undefined
        }
      } catch {}
      /* 已有一份就复用：热重载时反复注入会叠出多个 <style>，样式越叠越多。 */
      const existing = typeof document.querySelector === 'function'
        ? document.querySelector('style[data-dsh-next-steps="styles"]')
        : null
      if (existing !== null && existing !== undefined) {
        if (existing.textContent !== CSS) existing.textContent = CSS
        return undefined
      }
      const tag = document.createElement('style')
      tag.dataset.dshNextSteps = 'styles'
      tag.textContent = CSS
      document.head.appendChild(tag)
      return () => tag.remove()
    }

    /* ------------------------------------------------------------------ *
     * 渲染
     * ------------------------------------------------------------------ */

    function createTail(ctx, t) {
      return function NextStepsTail(props) {
        const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
        /* DSH 0.4's turn-tail owner passes `seq` as the closing assistant message's
           sequence, not the turn end. A suggestion result produced after the prose
           (the normal call order) sits between that message and `turn.end`, so use
           the turn boundary first or it would never be found in this turn. */
        const endSeq = typeof props.turn?.end?.seq === 'number'
          ? props.turn.end.seq
          : typeof props.seq === 'number' ? props.seq : undefined
        const startSeq = typeof props.turn?.start?.seq === 'number' ? props.turn.start.seq : undefined
        const turnNumber = typeof props.turn?.turn === 'number' ? props.turn.turn : undefined

        const useChat = typeof props.useChat === 'function' ? props.useChat : undefined
        const order = useChat === undefined ? undefined : useChat((snapshot) => snapshot.order)
        const store = useChat === undefined ? undefined : useChat((snapshot) => snapshot.nodes)
        const index = React.useMemo(
          () => (useChat === undefined ? [] : buildIndex(store, order)),
          [useChat, store, order],
        )
        const automatedTurn = React.useMemo(
          () => (useChat === undefined ? false : isAutomatedTurn(store, order, startSeq, endSeq, turnNumber)),
          [useChat, store, order, startSeq, endSeq, turnNumber],
        )
        const readFallback = () => fallbackOf(sessionId)
        const readLatest = () => maxTailSeqOf(sessionId)
        const fallback = React.useSyncExternalStore(subscribeFallback, readFallback, readFallback)
        const latestEnd = React.useSyncExternalStore(subscribeTails, readLatest, readLatest)

        React.useEffect(() => {
          if (typeof endSeq !== 'number' || sessionId === '' || automatedTurn) return undefined
          let set = tailSeqs.get(sessionId)
          if (set === undefined) {
            set = new Set()
            tailSeqs.set(sessionId, set)
          }
          set.add(endSeq)
          notifyTails()
          return () => {
            set.delete(endSeq)
            if (set.size === 0) tailSeqs.delete(sessionId)
            notifyTails()
          }
        }, [endSeq, sessionId, automatedTurn])

        const [pending, setPending] = React.useState('')
        const [sent, setSent] = React.useState('')
        const [failure, setFailure] = React.useState('')
        /* 宿主补生成的结果（按轮缓存）；没有就退回通用建议。 */
        const [autoActions, setAutoActions] = React.useState(null)
        /* 同步闸门：pending 是 React 状态，要等下一次渲染才生效；
           同一帧里连点或点+按键会双双通过判断，于是发出去两条。 */
        const inFlight = React.useRef(false)

        // 这一轮自己的建议：起点 < seq <= 收尾。取不到就是没有，绝不回显上一轮。
        const payload = React.useMemo(() => {
          if (typeof endSeq !== 'number') return null
          for (let i = index.length - 1; i >= 0; i -= 1) {
            const entry = index[i]
            if (typeof entry.seq !== 'number' || entry.seq > endSeq) continue
            if (startSeq !== undefined && entry.seq <= startSeq) return null
            return entry.payload
          }
          return null
        }, [index, endSeq, startSeq])

        // 节点形状对不上时的兜底：只在「这一轮没有任何可用序号」时启用，
        // 且仍然只挂最新一轮——绝不因为兜底把上一轮的建议顶上来。
        const unattributable = index.every((entry) => typeof entry.seq !== 'number')
        // 重启后节点重放认不出数据段时，用记下的那一份；键是轮次收尾 seq，
        // 所以只可能是"这一轮自己的建议"，不会把上一轮的顶上来。
        const stored = React.useMemo(
          () => (payload === null ? recallTail(sessionId, endSeq) : null),
          [payload, sessionId, endSeq],
        )
        /* 本轮没有建议时的兜底，由宿主配置决定：
             generic（默认）—— 给四条通用建议，明确标注"通用建议"，不伪装成模型给的；
             none          —— 空着；
             stale         —— 旧行为：回显上一轮，并标注"上轮建议"。
           只在**最新一轮**兜底：历史轮次本就该是空的。 */
        const isLatestTurn = typeof endSeq === 'number' && endSeq === latestEnd
        const mode = lastFallback
        const previous = mode === 'stale' && payload === null && stored === null && isLatestTurn
          ? recallTail(sessionId, latestTailBefore(sessionId, endSeq))
          : null
        const generic = mode === 'generic' && payload === null && stored === null && isLatestTurn && !automatedTurn
          ? genericActions(t)
          : null
        /* 采集器兜底也要给后面的 generic/auto 兜底留路：
           之前这里在 index 为空时直接返回 fallback.payload，而它很可能是 null，
           于是整个 resolved 变成 null——连“通用建议”都被跳过，卡片就消失了。 */
        const captured = !automatedTurn && (index.length === 0 || unattributable) && endSeq !== undefined && endSeq === latestEnd
          ? fallback.payload
          : null
        const resolved = payload ?? stored ?? captured ?? (previous !== null
          ? { mode: 'all', actions: previous.actions, stale: true }
          : (autoActions !== null
            ? { mode: 'all', actions: autoActions, auto: true }
            : (generic === null ? null : { mode: 'all', actions: generic, generic: true })))

        React.useEffect(() => {
          if (payload !== null) rememberTail(sessionId, endSeq, payload)
        }, [payload, sessionId, endSeq])

        /* 本轮模型漏调时，问宿主补一次（按轮缓存，避免重复花 token）。 */
        React.useEffect(() => {
          if (automatedTurn) return undefined
          if (!lastAuto) return undefined
          /* 只有默认的 generic 兜底才补生成：
             none（用户要空着）与 stale（回显上一轮）都不该再花 token。 */
          if (lastFallback !== 'generic') return undefined
          if (payload !== null || stored !== null || !isLatestTurn) return undefined
          if (typeof sessionId !== 'string' || sessionId === '' || typeof endSeq !== 'number') return undefined
          const key = sessionId + '|' + endSeq
          const cached = readAutoCache(key)
          if (cached !== null) {
            setAutoActions(cached)
            return undefined
          }
          let alive = true
          const context = collectContext(store, order, startSeq, endSeq, { steps: 2000 })
          void requestAutoActions(context, { sessionId, turn: turnNumber }).then((actions) => {
            if (!alive || actions === null) return
            writeAutoCache(key, actions)
            setAutoActions(actions)
          })
          return () => {
            alive = false
          }
        }, [payload, stored, isLatestTurn, sessionId, endSeq, startSeq, turnNumber, store, order, automatedTurn])

        /* 这张卡片是否真的会渲染。**必须在这里算出来**：
           hook 不能放在下面那些 return null 之后——一旦某轮从"有建议"变成"没建议"，
           hook 数量就变了，React 会抛 "Rendered fewer hooks than expected"。 */
        const items = resolved === null ? [] : resolved.actions
        const cardVisible = !automatedTurn && items.length > 0
          && !(resolved.mode === 'latest' && latestEnd !== undefined && endSeq !== latestEnd)

        /* 点击与键盘共用同一条路径：shift=true 只填草稿，否则直接发送。 */
        const trigger = (item, shift) => {
          if (pending !== '' || sent !== '' || inFlight.current) return
          const text = item.prompt !== undefined ? item.prompt : item.label
          try {
            if (shift) {
              fillComposer(ctx, sessionId, text)
              return
            }
            setFailure('')
            inFlight.current = true
            setPending(item.label)
            let attempt
            try {
              attempt = sendAsUser(ctx, sessionId, text)
            } catch (error) {
              setPending('')
              inFlight.current = false
              setFailure(error instanceof Error ? error.message : String(error))
              return
            }
            // 只有真的提交成功才锁按钮；失败就把按钮释放，让用户能重试。
            attempt.then((result) => {
              inFlight.current = false
              setPending('')
              if (result !== undefined && result !== null && result.ok === true) {
                setSent(item.label)
                return
              }
              setFailure(String(result === undefined || result === null ? 'submit failed' : result.error ?? 'submit failed'))
            }).catch((error) => {
              inFlight.current = false
              setPending('')
              setFailure(error instanceof Error ? error.message : String(error))
            })
          } catch (error) {
            inFlight.current = false
            setPending('')
            setFailure(error instanceof Error ? error.message : String(error))
          }
        }

        const children = items.map((item, position) => {
          const tier = item.recommended === true ? VISIBLE_TIERS.rec : item.angle === 'stop' ? VISIBLE_TIERS.weak : VISIBLE_TIERS.normal
          const span = items.length === 1 || (items.length === 3 && position === 2)
          return h('button', {
            key: `${item.angle}:${position}`,
            type: 'button',
            className: 'dns-btn',
            'data-tier': tier,
            'data-state': sent === item.label ? 'sent' : undefined,
            style: span ? { gridColumn: '1 / -1' } : undefined,
            disabled: pending !== '' || sent !== '',
            /* 悬停提示：有更长的 prompt 就展示它，并总是补一句可操作说明（Shift+点击）。 */
            title: item.prompt !== undefined && item.prompt !== item.label
              ? item.prompt + String.fromCharCode(10) + t('hint')
              : t('hint'),
            onClick: (event) => trigger(item, event !== null && event !== undefined && event.shiftKey === true),
          },
            h('span', { className: 'dns-copy' },
              h('span', { className: 'dns-label' }, item.label),
              item.why === undefined ? null : h('span', { className: 'dns-why' }, item.why)))
        })

        if (failure !== '') {
          children.push(h('p', { key: 'failure', className: 'dns-error' }, `${t('sendFailed')}${failure}`))
        }

        /* Alt+1..4 发送对应项，Alt+Shift+1..4 只填草稿；与点击的 Shift 语义一致。
           **必须挂在 document 上**：用户光标在输入框里，键盘事件从输入框冒泡到
           document，永远不会经过这张卡片——挂在容器 div 上等于永远收不到。 */
        React.useEffect(() => {
          if (!cardVisible) return undefined
          const onKey = (event) => {
            if (event === null || event === undefined) return
            if (event.altKey !== true || event.repeat === true) return
            /* 宿主或输入法已经处理过（preventDefault / 组合中）就别再抢一次。 */
            if (event.defaultPrevented === true || event.isComposing === true) return
            const digit = digitOf(event)
            if (digit === null || digit < 1 || digit > items.length) return
            if (typeof event.preventDefault === 'function') event.preventDefault()
            const target = items[digit - 1]
            if (target === undefined) return
            trigger(target, event.shiftKey === true)
          }
          window.addEventListener('keydown', onKey, true)
          return () => window.removeEventListener('keydown', onKey, true)
        }, [cardVisible, items, pending, sent])

        if (!cardVisible) return null

        const stale = resolved.stale === true

        return h('div', {
          className: 'dns-root',
          'data-tool': 'suggest_next_steps',
          'data-stale': stale ? '1' : undefined,
          role: 'group',
          'aria-label': t('group.label'),
        },
          resolved.auto === true
            ? h('span', { className: 'dns-stale dns-auto' }, t('autoLabel'))
            : (resolved.generic === true
              ? h('span', {
                className: 'dns-stale dns-generic',
                title: autoFailReason === '' ? undefined : 'auto failed: ' + autoFailReason,
              }, t('genericLabel'))
              : (stale ? h('span', { className: 'dns-stale' }, t('staleLabel')) : null)),
          h('div', { className: 'dns-grid' }, children))
      }
    }

    const zh = {
      sendFailed: '没发出去：',
      hint: '点击发送，Shift+点击只填入输入框',
      'group.label': '下一步建议',
      staleLabel: '上轮建议',
      genericLabel: '通用建议（本轮模型未给）',
      autoLabel: '自动生成（本轮模型未给）',
      'generic.continue': '继续',
      'generic.continuePrompt': '继续',
      'generic.details': '展开细节',
      'generic.detailsPrompt': '把刚才那部分细节展开讲讲',
      'generic.next': '给出可执行的下一步',
      'generic.nextPrompt': '给出可执行的下一步，尽量具体到命令、文件或参数',
      'generic.stop': '停',
      'generic.stopPrompt': '先到这里，不用再往下展开',
    }
    const en = {
      sendFailed: 'Could not send: ',
      hint: 'Click to send, Shift+click to fill the composer',
      'group.label': 'Next steps',
      staleLabel: 'previous turn',
      genericLabel: 'generic (the model gave none this turn)',
      autoLabel: 'auto-generated (the model gave none this turn)',
      'generic.continue': 'Continue',
      'generic.continuePrompt': 'Continue',
      'generic.details': 'Expand the details',
      'generic.detailsPrompt': 'Expand on the details of what you just said',
      'generic.next': 'Give me the concrete next step',
      'generic.nextPrompt': 'Give me the concrete next step, down to a command, file or parameter',
      'generic.stop': 'Stop',
      'generic.stopPrompt': 'That is enough for now, no need to go further',
    }

    return {
      name: 'dsh-next-move',
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => installStyles(ctx) ?? undefined, 'dsh-next-move: styles')
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-next-move: dictionaries')
        const bound = ctx.locale.bind(NS)
        const t = (key) => {
          const value = bound(key)
          return value === key ? zh[key] ?? key : value
        }
        ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
          name: 'tool.call.toolview',
          key: 'suggest_next_steps',
        }, Capture))
        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail',
          id: 'next-move',
          inject: (sessionId) => ({ sessionId }),
        }, createTail(ctx, t)))
      },
    }
  },
})
