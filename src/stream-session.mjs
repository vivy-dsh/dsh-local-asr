// 流式识别会话：把「持续到来的 16k PCM 块」变成「句级 final」+（可选）「句内 partial」。
//
// 分工刻意写死在这里，不散到 worker 与 service：
//   - 切句真源是 worker 里的 Silero VAD（每 512 样本窗推进，静音够久就关闭一段）；
//   - worker 每关闭一段就返回 { type:'stream-final', index, text }（SenseVoice 离线解码）；
//   - partial 由 worker 的流式模型（OnlineRecognizer）给假设；这里只做 LocalAgreement-2：
//     连续两次假设的最长公共前缀才算「可显示」，其余只当临时字幕。
// 这个模块不认识 sherpa、不认识子进程：engine 入参就是测试替身。

/** 最长公共前缀的字符数（JS 字符串按 UTF-16 码元比较；中文在 BMP 内安全）。 */
export function commonPrefixLength(a, b) {
  const left = String(a ?? '')
  const right = String(b ?? '')
  let i = 0
  const limit = Math.min(left.length, right.length)
  while (i < limit && left.charCodeAt(i) === right.charCodeAt(i)) i += 1
  return i
}

/**
 * 打开一个流式识别会话。
 *
 * @param options.engine - 需要 `openStream({ language, onEvent })`，返回 `{ push(Float32Array), finish(), cancel() }`；
 *   `onEvent` 回调 `{ type:'partial', text }` 或 `{ type:'final', index, text }`。
 * @param options.language - 语言提示。
 * @param options.agreement - LocalAgreement-N 的 N（默认 2；1 = 每个假设都立即显示；0 = 不显示 partial）。
 * @param options.onEvent - 会话事件：`{ type:'partial', text }`（已按 agreement 提交过的部分）或
 *   `{ type:'final', text, index }`（整句与最终文本）或 `{ type:'ready' }`。
 * @param options.onFinishPartial - final 到达时是否顺带把未提交的 partial 补发一次（默认 false：
 *   final 会整段替换字幕，不追加）。
 */
export function createStreamSession({ engine, language = 'auto', agreement = 2, onEvent = () => {}, onFinishPartial = false } = {}) {
  if (!engine || typeof engine.openStream !== 'function') throw new Error('引擎不支持流式识别')
  const window = Math.max(0, Number.isFinite(Number(agreement)) ? Math.floor(Number(agreement)) : 2)
  const history = []
  let committed = '' // 当前句已经确认、不会回退的前缀
  let lastHypothesis = ''
  let finished = false
  let cancelled = false
  let finishPromise = null

  const emit = payload => { if (!cancelled) onEvent(payload) }

  const resetForNextSegment = () => {
    history.length = 0
    committed = ''
    lastHypothesis = ''
  }

  /** 记录一次假设并返回「比已确认部分更长的临时文本」；没有可显示的新增时返回 null。 */
  const commitHypothesis = text => {
    const value = String(text ?? '')
    if (!value) return null
    if (window <= 0) return null
    if (window === 1) {
      if (!value.startsWith(committed)) committed = ''
      lastHypothesis = value
      if (value.length > committed.length) {
        committed = value
        return value
      }
      return null
    }
    // 只保留最近 window 个不同假设：同一段静音里 worker 反复吐同一个结果，不该被算成「连续两次一致」。
    if (history[history.length - 1] !== value) history.push(value)
    if (history.length > window) history.shift()
    // 比上一次更短的假设（修正/回退）：不算新证据。
    if (value.length < lastHypothesis.length) { lastHypothesis = value; return null }
    lastHypothesis = value
    if (history.length < window) return null
    // 连续一致 = 最近两次假设相同（或一方是另一方前缀）；否则只提交最近两次的公共前缀。
    const previous = history[history.length - 2]
    const consistent = previous === value || value.startsWith(previous) || previous.startsWith(value)
    const next = consistent
      ? (value.length >= previous.length ? value : previous)
      : value.slice(0, commonPrefixLength(previous, value))
    if (next.length > committed.length) {
      committed = next
      return committed
    }
    return null
  }

  let resolveFinish
  let rejectFinish
  finishPromise = new Promise((resolve, reject) => { resolveFinish = resolve; rejectFinish = reject })

  const handleEvent = message => {
    // cancel() 里引擎同步回调的 'finished' 要被忽略：cancelled 先于 handle.cancel() 置位。
    if (cancelled || !message || typeof message !== 'object') return
    if (message.type === 'partial') {
      const text = commitHypothesis(message.text)
      if (text !== null) emit({ type: 'partial', text })
      return
    }
    if (message.type === 'final') {
      const text = String(message.text ?? '').trim()
      const index = Number.isInteger(message.index) ? message.index : 0
      if (text !== '') {
        // final 到达：整句替换，不追加；顺带把还没确认的临时字幕关掉。
        resetForNextSegment()
        emit({ type: 'final', text, index })
      }
      return
    }
    if (message.type === 'finished') {
      if (!finished) {
        finished = true
        if (onFinishPartial && !cancelled && lastHypothesis && lastHypothesis.length > committed.length) {
          emit({ type: 'partial', text: lastHypothesis })
        }
        resolveFinish({ text: '' })
      }
      return
    }
    if (message.type === 'error') {
      if (!finished) {
        finished = true
        rejectFinish(new Error(String(message.message ?? '流式识别失败')))
      }
    }
  }

  const handle = engine.openStream({ language, onEvent: handleEvent })
  emit({ type: 'ready' })

  const forwarded = message => {
    if (cancelled) return
    if (message.type === 'partial') { emit({ type: 'partial', text: String(message.text ?? '') }); return }
    if (message.type === 'final') { emit({ type: 'final', text: String(message.text ?? ''), index: Number.isInteger(message.index) ? message.index : 0 }); return }
    if (message.type === 'ready') emit({ type: 'ready' })
  }

  return {
    push(samples) {
      if (finished || cancelled) return
      handle.push(samples)
    },
    finish() {
      if (cancelled) return Promise.resolve({ text: '' })
      if (!finished) { try { handle.finish() } catch (error) { rejectFinish(error) } }
      return finishPromise
    },
    cancel() {
      if (cancelled) return
      cancelled = true
      // 先标记 cancelled 再调引擎：cancel 触发的 'finished' 事件不该再被当成完成。
      try { handle.cancel() } catch {}
      resolveFinish({ text: '' })
    },
    /** 转发给上层（voice-session 的 ASR 桥）的简化事件：只含 partial/final/ready。 */
    onEvent: forwarded,
    get finished() { return finished },
    get cancelled() { return cancelled },
  }
}