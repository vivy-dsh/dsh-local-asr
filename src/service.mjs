// 识别服务：插件对外的唯一门面。
//
// 它把「谁来做、能不能做、做过没有」三件事分开：
//   - 引擎注册表决定谁来做；
//   - 配置与限流决定能不能做；
//   - 内容寻址缓存决定是不是可以不做。
// 面板 API 与内部 API 都只调这里的方法，不自己碰状态目录。
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, extname, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { renameSyncWithRetry } from './rename-retry.mjs'
import { AudioInputError, fingerprint, inspectWave, normalizeWave, writeTempWave } from './audio.mjs'
import { AsrError, toAsrError } from './errors.mjs'
import { UnknownEngineError } from './engine-registry.mjs'

const RATE_WINDOW_MS = { minute: 60_000, hour: 3_600_000 }

/**
 * 这些错误码说明「世界网关这条路现在不通」（缺凭据、没启用、没挂载、上游报错），
 * 值得落到本地引擎再试一次。音频本身有问题（ASR_AUDIO_*）、限流、超时不在其中——
 * 换引擎解决不了它们，只会让用户多等一次。
 */
const GATEWAY_CODES = new Set(['ASR_GATEWAY_FAILED', 'ASR_GATEWAY_UNAVAILABLE', 'ASR_GATEWAY_NOT_READY'])

function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch (error) { if (error.code === 'ENOENT') return fallback; throw error }
}

function writeJson(file, value) {
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 })
    renameSyncWithRetry(tmp, file)
  } catch (error) { try { unlinkSync(tmp) } catch {}; throw error }
}

/** 合成一段静音 WAV，用于自检时验证「引擎真的能跑」。 */
export function silentWave(seconds = 0.4, sampleRate = 16000) {
  const frames = Math.max(1, Math.round(seconds * sampleRate))
  const bytes = Buffer.alloc(44 + frames * 2)
  bytes.write('RIFF', 0, 'ascii'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVE', 8, 'ascii')
  bytes.write('fmt ', 12, 'ascii'); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(sampleRate, 24); bytes.writeUInt32LE(sampleRate * 2, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36, 'ascii'); bytes.writeUInt32LE(frames * 2, 40)
  return bytes
}

/**
 * 打开识别服务。
 * @param options.stateDir - 已就绪的状态目录。
 * @param options.configStore - 配置仓储。
 * @param options.engines - 引擎注册表。
 * @param options.engine - 当前引擎（由 index.mjs 装配，默认 sensevoice）。
 * @param options.logger - 可选日志。
 */
export function createAsrService({ stateDir, configStore, engines, engine, logger = null }) {
  const cacheDir = join(stateDir, 'cache')
  const tmpDir = join(stateDir, 'tmp')
  const dataDir = join(stateDir, 'data')
  const ledgerFile = join(dataDir, 'ledger.json')
  const auditFile = join(dataDir, 'audit.jsonl')
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 })
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })

  const config = () => configStore.get()
  /**
   * 当前该用哪个引擎。
   *
   * 配置里写的引擎可能不存在——默认引擎是世界网关，而网关插件没装/没启用时它根本不会注册。
   * 那时**不能**把「未知引擎」摔给用户：退回第一个已注册的引擎，识别还能用，
   * 由面板的 `engine` 字段如实显示实际是谁在做。
   */
  const activeEngine = () => {
    const id = config().engine
    if (id === engine.info.id) return engine
    try {
      return engines.resolve(id)
    } catch (error) {
      if (!(error instanceof UnknownEngineError)) throw error
      const fallback = engines.list()[0]
      if (!fallback) throw error
      logger?.warn?.(`配置的识别引擎 ${id} 不存在（${error.message}），本次改用 ${fallback.info.id}`)
      return fallback
    }
  }

  // ── 限流账本：插件是唯一写入方，跨进程读同一份时间戳 ──────────────────────
  const readLedger = () => {
    const raw = readJson(ledgerFile, { times: [] })
    const times = Array.isArray(raw?.times) ? raw.times.filter(value => Number.isFinite(value)) : []
    const now = Date.now()
    return times.filter(value => now - value < RATE_WINDOW_MS.hour)
  }

  function budgetStatus() {
    const times = readLedger()
    const now = Date.now()
    const { maxPerMinute, maxPerHour } = config().limits
    return {
      inMinute: times.filter(value => now - value < RATE_WINDOW_MS.minute).length,
      inHour: times.length,
      limits: { maxPerMinute, maxPerHour },
    }
  }

  function budgetCheck() {
    const times = readLedger()
    const now = Date.now()
    const { maxPerMinute, maxPerHour } = config().limits
    if (maxPerMinute > 0 && times.filter(value => now - value < RATE_WINDOW_MS.minute).length >= maxPerMinute) {
      throw new AsrError(`识别太频繁（每分钟上限 ${maxPerMinute} 次）`, { code: 'ASR_RATE_LIMITED', hint: '等一分钟再试，或在面板调大频率上限', status: 429 })
    }
    if (maxPerHour > 0 && times.length >= maxPerHour) {
      throw new AsrError(`本小时识别次数已达上限（${maxPerHour} 次）`, { code: 'ASR_RATE_LIMITED', hint: '稍后再试，或在面板调大频率上限', status: 429 })
    }
  }

  function budgetCommit() {
    const times = [...readLedger(), Date.now()]
    writeJson(ledgerFile, { times: times.slice(-2000) })
  }

  // ── 流式会话账本：与单次 transcribe 分开，常开麦不撞 6 次/分 ──────────────
  const streamLedgerFile = join(dataDir, 'stream-ledger.json')
  const readStreamLedger = () => {
    const raw = readJson(streamLedgerFile, { times: [] })
    const times = Array.isArray(raw?.times) ? raw.times.filter(value => Number.isFinite(value)) : []
    const now = Date.now()
    return times.filter(value => now - value < RATE_WINDOW_MS.hour)
  }
  function streamBudgetStatus() {
    const times = readStreamLedger()
    const now = Date.now()
    const { maxPerMinute, maxPerHour } = config().streaming
    return { inMinute: times.filter(value => now - value < RATE_WINDOW_MS.minute).length, inHour: times.length, limits: { maxPerMinute, maxPerHour } }
  }
  function streamBudgetCheck() {
    const times = readStreamLedger()
    const now = Date.now()
    const { maxPerMinute, maxPerHour } = config().streaming
    if (maxPerMinute > 0 && times.filter(value => now - value < RATE_WINDOW_MS.minute).length >= maxPerMinute) {
      throw new AsrError(`实时识别太频繁（每分钟上限 ${maxPerMinute} 次）`, { code: 'ASR_RATE_LIMITED', hint: '稍后再试，或在面板调大实时识别的频率上限', status: 429 })
    }
    if (maxPerHour > 0 && times.length >= maxPerHour) {
      throw new AsrError(`本小时实时识别次数已达上限（${maxPerHour} 次）`, { code: 'ASR_RATE_LIMITED', hint: '稍后再试，或在面板调大频率上限', status: 429 })
    }
  }
  function streamBudgetCommit() {
    writeJson(streamLedgerFile, { times: [...readStreamLedger(), Date.now()].slice(-5000) })
  }

  /**
   * 打开一个流式识别会话（实时语音输入用）。
   * 只走当前引擎的本地流式接口：当前引擎不是本地引擎（例如 gateway）时明确报错，
   * 不偷偷换成云端——「不整句上传」是这条路径的契约。
   */
  function openStream({ language, source = 'voice-session', sessionId = null, onEvent = () => {} } = {}) {
    const current = config()
    if (!current.enabled) throw new AsrError('语音识别已关闭', { code: 'ASR_DISABLED', hint: '在语音识别面板打开总开关', status: 503 })
    if (!current.streaming.enabled) throw new AsrError('实时识别已关闭', { code: 'ASR_STREAM_DISABLED', hint: '在配置里把 streaming.enabled 打开', status: 503 })
    const target = activeEngine()
    if (typeof target.openStream !== 'function') {
      throw new AsrError(`${target.info.name} 不支持流式识别`, { code: 'ASR_STREAM_UNSUPPORTED', hint: '把识别引擎切回本地 SenseVoice，或下载本地模型', status: 409 })
    }
    const snapshot = target.status?.() ?? {}
    if (snapshot.ready !== true) {
      throw new AsrError('本地识别模型还没准备好（实时语音需要本地 SenseVoice）', { code: 'ASR_MODEL_MISSING', hint: '在语音识别面板点「下载并准备」，或先调 /dsh-asr/api/asr/prepare', status: 503 })
    }
    streamBudgetCheck()
    const hint = current.ui.language
    const requested = typeof language === 'string' && language !== '' ? language : hint
    const chosen = target.info.languages.includes(requested) ? requested : 'auto'
    let audioSeconds = 0
    let finals = 0
    let partials = 0
    let finishedAt = null
    let failedCode = null
    const started = Date.now()
    const session = target.openStream({
      language: chosen,
      onEvent: event => {
        if (event?.type === 'final') finals += 1
        if (event?.type === 'partial') partials += 1
        // 只把 partial/final 交给上层：ready/finished/error 是内部生命周期。
        if (event?.type === 'partial' || event?.type === 'final') {
          try { onEvent(event) } catch (error) { logger?.warn?.(`[asr] 流式事件处理失败：${error?.message ?? error}`) }
        }
      },
    })
    const finishAudit = () => {
      if (finishedAt !== null) return
      finishedAt = Date.now()
      try { streamBudgetCommit() } catch {}
      audit({ source, engine: target.info.id, stream: true, sessionId: sessionId ? String(sessionId).slice(0, 64) : null, audioSeconds, finals, partials, elapsedMs: finishedAt - started, ok: failedCode === null, ...(failedCode ? { code: failedCode } : {}) })
    }
    const safe = {
      push(samples) {
        if (samples && samples.length) audioSeconds += samples.length / 16000
        session.push(samples)
      },
      async finish() {
        try { return await session.finish() } catch (error) { failedCode = error?.code ?? 'ASR_STREAM_FAILED'; throw error } finally { finishAudit() }
      },
      cancel() {
        if (finishedAt !== null) return
        session.cancel()
        finishAudit()
      },
    }
    return safe
  }

  function streamStatus() {
    return { ok: true, streaming: config().streaming, budget: streamBudgetStatus() }
  }

  // ── 识别缓存：按音频内容寻址，重复上传不重复推理 ────────────────────────
  const cacheFile = key => join(cacheDir, `${key}.json`)

  function pruneCache() {
    const { maxEntries } = config().cache
    let entries = []
    try { entries = readdirSync(cacheDir).filter(name => name.endsWith('.json')) } catch { return }
    if (entries.length <= maxEntries) return
    const withTime = entries.map(name => {
      const file = join(cacheDir, name)
      let at = 0
      try { at = statSync(file).mtimeMs } catch { at = 0 }
      return { file, at }
    }).sort((left, right) => left.at - right.at)
    for (const item of withTime.slice(0, withTime.length - maxEntries)) { try { rmSync(item.file) } catch {} }
  }

  function cacheRead(key) {
    const file = cacheFile(key)
    if (!existsSync(file)) return null
    const value = readJson(file, null)
    if (!value || typeof value.text !== 'string') return null
    return value
  }

  function cacheWrite(key, value) {
    writeJson(cacheFile(key), value)
    pruneCache()
  }

  // ── 审计：只记事实，不记音频内容 ───────────────────────────────────────
  function audit(record) {
    if (!config().audit) return
    try { appendFileSync(auditFile, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, { mode: 0o600 }) } catch (error) { logger?.warn?.(`[asr] 审计写入失败：${error?.message ?? error}`) }
  }

  function recentAudit(limit = 20) {
    try {
      const lines = readFileSync(auditFile, 'utf8').trim().split('\n').filter(Boolean)
      return lines.slice(-limit).map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean).reverse()
    } catch { return [] }
  }

  // ── 面向上层的能力 ────────────────────────────────────────────────────
  function catalog() {
    const current = config()
    const list = engines.list().map(item => {
      const status = (() => { try { return item.status() } catch (error) { return { ready: false, error: String(error?.message ?? error) } } })()
      return { id: item.info.id, name: item.info.name, location: item.info.location, languages: item.info.languages, about: item.info.about ?? null, ready: status.ready === true, preparing: status.preparing === true, model: status.model ?? null, worker: status.worker ?? null, error: status.error ?? null }
    })
    return {
      ok: true,
      enabled: current.enabled,
      engine: current.engine,
      engines: list,
      languages: engine.info.languages,
      language: current.ui.language,
      limits: { maxSeconds: current.limits.maxSeconds, maxBytes: current.limits.maxBytes, maxPerMinute: current.limits.maxPerMinute, maxPerHour: current.limits.maxPerHour },
      cache: current.cache,
      streaming: current.streaming,
    }
  }

  function rules() {
    const current = config()
    return { ok: true, ...current, engines: engines.list().map(item => ({ id: item.info.id, name: item.info.name, ready: (() => { try { return item.status().ready === true } catch { return false } })(), streaming: (() => { try { return typeof item.openStream === 'function' && item.status().streaming?.enabled === true } catch { return false } })() })), budget: budgetStatus(), streamBudget: streamBudgetStatus(), routes: { stateDir, cacheDir, tmpDir, auditFile } }
  }

  function saveRules(patch) {
    if (patch && typeof patch === 'object' && patch.engine !== undefined) engines.resolve(String(patch.engine))
    const next = configStore.save(patch ?? {})
    audit({ source: 'panel', action: 'rules', engine: next.engine, enabled: next.enabled })
    return rules()
  }

  async function prepare({ engineId, signal, onProgress } = {}) {
    const target = engineId ? engines.resolve(String(engineId)) : activeEngine()
    if (target.prepare === undefined) throw new AsrError(`${target.info.name} 不需要准备`, { code: 'ASR_PREPARE_UNSUPPORTED' })
    await target.prepare({ signal, onProgress })
    return prepareStatus()
  }

  function prepareStatus() {
    const target = activeEngine()
    const status = target.status?.() ?? {}
    return { ok: true, engine: target.info.id, active: status.preparing === true, ready: status.ready === true, model: status.model ?? null, worker: status.worker ?? null, transfer: status.transfer ?? null, error: status.error ?? null }
  }

  function cancelPrepare() {
    const target = activeEngine()
    target.cancelPrepare?.()
    return prepareStatus()
  }

  /**
   * 识别一段 WAV。
   * @param request.audio - base64 编码的规范 WAV（浏览器侧已经重采样到 16k 单声道）。
   * @param request.audioBytes - 也可以直接给字节（内部调用/测试）。
   * @param request.audioPath - 本机 .wav 绝对路径（内部调用长录音时用，仍按大小上限校验）。
   * @param request.language - 语言提示，缺省用配置里的 ui.language。
   * @param request.source - 审计里的调用方名称。
   * @param request.acceptNonCanonical - 组件通道用：允许非 16k/单声道 的 PCM16 WAV，先归一再用。
   *   （面板通道保持严格，因为那里的音频是我们自己的代码产的，严格能抓 bug。）
   */
  async function transcribe({ audio, audioBytes, audioPath, language, source = 'panel', acceptNonCanonical = false } = {}) {
    const current = config()
    if (!current.enabled) throw new AsrError('语音识别已关闭', { code: 'ASR_DISABLED', hint: '在语音识别面板打开总开关', status: 503 })
    const target = activeEngine()
    let bytes
    if (Buffer.isBuffer(audioBytes) || audioBytes instanceof Uint8Array) bytes = Buffer.from(audioBytes)
    else if (typeof audioPath === 'string' && audioPath !== '') {
      if (!isAbsolute(audioPath)) throw new AsrError('音频路径必须是绝对路径', { code: 'ASR_AUDIO_INVALID' })
      if (extname(audioPath).toLowerCase() !== '.wav') throw new AsrError('只接受 .wav 文件', { code: 'ASR_AUDIO_INVALID' })
      let size = 0
      try { size = statSync(audioPath).size } catch (error) { throw new AsrError(`读不到音频文件：${error?.message ?? error}`, { code: 'ASR_AUDIO_INVALID' }) }
      if (size > current.limits.maxBytes) throw new AsrError('音频超过大小上限', { code: 'ASR_AUDIO_TOO_LARGE', status: 413 })
      bytes = readFileSync(audioPath)
    }
    else if (typeof audio === 'string' && audio !== '') {
      if (audio.length > current.limits.maxBytes * 2 + 4096) throw new AsrError('音频超过大小上限', { code: 'ASR_AUDIO_TOO_LARGE', status: 413 })
      bytes = Buffer.from(audio, 'base64')
      if (bytes.length === 0) throw new AsrError('音频数据为空', { code: 'ASR_AUDIO_INVALID' })
    } else throw new AsrError('缺少音频数据', { code: 'ASR_AUDIO_INVALID' })

    let wave
    let converted = null
    try {
      wave = inspectWave(bytes, { maxBytes: current.limits.maxBytes, maxSeconds: current.limits.maxSeconds })
    } catch (error) {
      // 组件通道：上游给什么形态都得接住（网关 ffmpeg 的 wav 未必是 16k 单声道）。
      // 只把「格式不合规」交给归一：非 PCM / 缺段 / 损坏照样拒绝，不猜。
      if (!acceptNonCanonical) throw error
      let normalized
      try {
        normalized = normalizeWave(bytes, { maxBytes: current.limits.maxBytes, maxSeconds: current.limits.maxSeconds })
      } catch {
        throw error // 归一也救不回来时，给调用方的仍是「原始输入哪里不对」
      }
      bytes = normalized.bytes
      wave = inspectWave(bytes, { maxBytes: current.limits.maxBytes, maxSeconds: current.limits.maxSeconds })
      if (normalized.converted) converted = { fromRate: normalized.fromRate, fromChannels: normalized.fromChannels }
    }
    const hint = current.ui.language
    const requested = typeof language === 'string' && language !== '' ? language : hint
    const chosen = engine.info.languages.includes(requested) ? requested : 'auto'
    // 缓存键带上引擎 id：换了引擎就该重新识别，不能拿上一个引擎的旧结果糊弄人。
    const key = `${target.info.id}-${fingerprint(bytes)}`

    if (current.cache.enabled) {
      const hit = cacheRead(key)
      if (hit) {
        audit({ source, engine: target.info.id, cached: true, audioSeconds: hit.audioSeconds, chars: String(hit.text ?? '').length, language: chosen, ...(converted ? { converted } : {}) })
        return { ok: true, text: hit.text, audioSeconds: hit.audioSeconds, inferenceSeconds: 0, cached: true, engine: target.info.id, language: chosen, cacheKey: key, ...(converted ? { converted } : {}) }
      }
    }

    budgetCheck()
    const tempFile = writeTempWave(tmpDir, bytes, randomUUID())
    const started = Date.now()
    try {
      let result, used = target, fallback = null
      try {
        result = await target.transcribe({ wavPath: tempFile, language: chosen })
      } catch (error) {
        const failure = toAsrError(error)
        // 默认引擎是世界网关，它不可用时落到一个**已就绪**的本地引擎——
        // 这样新装用户没填 key 也不会一个字都识别不出来。换路必须留痕（fallback + 审计 + 日志）。
        const backup = GATEWAY_CODES.has(failure.code) ? pickReadyBackup(target.info.id) : null
        if (!backup) {
          audit({ source, engine: target.info.id, cached: false, ok: false, audioSeconds: wave.durationSeconds, language: chosen, code: failure.code, error: failure.message, ...(converted ? { converted } : {}) })
          throw failure
        }
        const primaryMessage = failure.message
        try {
          const backupLanguage = backup.info.languages.includes(chosen) ? chosen : 'auto'
          result = await backup.transcribe({ wavPath: tempFile, language: backupLanguage })
        } catch (second) {
          const other = toAsrError(second)
          audit({ source, engine: target.info.id, cached: false, ok: false, audioSeconds: wave.durationSeconds, language: chosen, code: other.code, error: other.message, fallbackFrom: target.info.id, fallbackReason: primaryMessage, ...(converted ? { converted } : {}) })
          throw new AsrError(`${other.message}（世界网关也失败：${primaryMessage.slice(0, 160)}）`, { code: other.code, hint: other.hint, status: other.status, cause: second })
        }
        used = backup
        fallback = { from: target.info.id, to: backup.info.id, reason: primaryMessage.slice(0, 300) }
        logger?.warn?.(`世界网关识别失败（${failure.code}）：${primaryMessage.slice(0, 200)}；已回退引擎 ${backup.info.id}`)
      }
      budgetCommit()
      const payload = { text: result.text, audioSeconds: result.audioSeconds, inferenceSeconds: result.inferenceSeconds, at: Date.now(), engine: used.info.id, language: chosen, ...(fallback ? { fallback } : {}) }
      // 回退来的结果不写缓存：它是替别人跑出来的，不该占掉网关自己的缓存位。
      if (current.cache.enabled && !fallback) cacheWrite(key, payload)
      audit({ source, engine: used.info.id, cached: false, audioSeconds: result.audioSeconds, inferenceSeconds: result.inferenceSeconds, chars: String(result.text ?? '').length, language: chosen, elapsedMs: Date.now() - started, ...(fallback ? { fallbackFrom: fallback.from } : {}), ...(converted ? { converted } : {}) })
      return { ok: true, ...payload, cached: false, ...(fallback ? {} : { cacheKey: key }), ...(converted ? { converted } : {}) }
    } finally {
      try { rmSync(tempFile) } catch {}
    }
  }

  /**
   * 世界网关失败时，找第一个**已就绪**的其他引擎兜底。
   * 只认 `status().ready === true`：没下载模型的 SenseVoice 不该被当成备胎。
   */
  function pickReadyBackup(exceptId) {
    for (const candidate of engines.list()) {
      if (candidate.info?.id === exceptId) continue
      try { if (candidate.status?.()?.ready === true) return candidate } catch {}
    }
    return null
  }

  function status() {
    const target = activeEngine()
    return { ok: true, engine: target.info.id, engineStatus: target.status?.() ?? null, budget: budgetStatus(), cache: { directory: cacheDir, entries: (() => { try { return readdirSync(cacheDir).filter(name => name.endsWith('.json')).length } catch { return 0 } })(), ...config().cache }, recent: recentAudit(10) }
  }

  /**
   * 分阶段自检：每一段都给出「通过/失败 + 一句人话」。
   * 这是唯一会真的拉起子进程并跑一次推理的诊断入口。
   */
  async function selfCheck({ inference = true } = {}) {
    const stages = []
    const stage = async (id, label, run) => {
      const started = Date.now()
      try {
        const detail = await run()
        stages.push({ id, label, ok: true, ms: Date.now() - started, detail: detail ?? '' })
      } catch (error) {
        stages.push({ id, label, ok: false, ms: Date.now() - started, detail: String(error?.message ?? error) })
      }
    }
    await stage('config', '配置有效', () => {
      const current = config()
      engines.resolve(current.engine)
      return `引擎 ${current.engine}，时长上限 ${current.limits.maxSeconds}s，大小上限 ${Math.round(current.limits.maxBytes / 1024 / 1024)}MiB`
    })
    await stage('state-dir', '状态目录可写', () => { mkdirSync(tmpDir, { recursive: true, mode: 0o700 }); return stateDir })
    await stage('model', '模型文件校验通过', () => {
      const snapshot = activeEngine().status?.() ?? {}
      if (snapshot.ready !== true) throw new Error(`模型未就绪（缺少：${(snapshot.model?.files ?? []).filter(item => !item.verified).map(item => item.name).join('、') || '未知'}）；先点「下载并准备」`)
      return `${snapshot.precision} · ${Math.round((snapshot.model?.bytes?.total ?? 0) / 1024 / 1024)}MiB · ${snapshot.model?.directory}`
    })
    if (inference) {
      await stage('worker', '识别引擎可加载', () => ensureProbe())
      await stage('inference', '静音推理可跑通', async () => {
        const result = await transcribe({ audioBytes: silentWave(0.4), source: 'self-check' })
        return `返回 ${String(result.text ?? '').length} 个字符（静音应当接近空）`
      })
    }
    return { ok: stages.every(item => item.ok), stages }
  }

  // 「引擎可加载」阶段：直接用一次极小推理来证明，而不是让自检去窥探子进程内部。
  function ensureProbe() {
    const snapshot = activeEngine().status?.() ?? {}
    if (snapshot.ready !== true) throw new Error('模型未就绪，跳过引擎加载检查')
    return snapshot.worker?.ready === true ? '引擎已加载' : '引擎可拉起（就绪后首次识别会加载模型）'
  }

  return {
    stateDir,
    service: {
      catalog,
      rules,
      saveRules,
      prepare,
      prepareStatus,
      cancelPrepare,
      transcribe,
      openStream,
      streamStatus,
      status,
      selfCheck,
      budgetStatus,
      audit,
      recentAudit,
      dispose: async () => { await engines.disposeAll() },
    },
  }
}
