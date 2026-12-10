/**
 * The translation desk.
 *
 * The pill lives in the native helper and is clicked outside DSH, so this module is the
 * other half: it answers "what does this word/sentence mean here" with a streamed model
 * call, keeps every answer in its own store (findable afterwards, never injected into the
 * conversation list), and serves the browser overlay that `hud-page.js` paints.
 *
 * Deliberately self-contained: it never creates a DSH session and never writes a surface
 * event. A failed LLM call leaves the record with an empty answer instead of a broken
 * conversation.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Buffer } from 'node:buffer'

const MAX_TEXT = 4000
/** A follow-up is a question, not a document: one line of typed text. */
const MAX_QUESTION = 500
/** Speech is one sentence/word at a time; anything longer is cut, not read for a minute. */
const MAX_SPEECH = 500
const MAX_SHOT_BYTES = 12 * 1024 * 1024
const MAX_HISTORY = 200

/** Ask for a translation: the text first, the screen only when the user asks for it. */
const TRANSLATION_PROMPT = [
  '你是划词翻译/解读助手。用户选择了下面这段文字，请直接给出结果。',
  '',
  '若文字里有英文：',
  '## 翻译',
  '- 以中文为主、只夹杂英文片段时，只挑出英文部分解释：单词给出「词头 + 音标」，下面缩进两格列词性与义项；词组或整句写成 `- **原英文**：中文意思`。',
  '- 整段/整句英文时，单独给出这一段的中文译文。',
  '',
  '若文字全是中文（常见于代码、界面文案、术语）：',
  '## 解读',
  '- 用一两句话说明它在这段上下文里是什么意思；不要逐字翻译，不要罗列义项。',
  '',
  '两种情形最后都加一行：',
  '> 在本句中：<这块内容在这段上下文里到底是什么意思>',
  '',
  '不要客套，不要写「翻译：」这类标签，不要用代码块包裹结果。',
].join('\n')

/** Second pass: the same question with the frozen screen around the selection. */
const CONTEXT_PROMPT = [
  '你是屏幕内容解读助手。用户先前只发了选中的文字；现在附上一张当时的屏幕截图，',
  '截图里用坐标标注了选中内容的位置。请结合画面判断它到底指什么。',
  '',
  '规则：',
  '- 先说明这块内容出现在什么界面/文档里（应用类型、上下文在干什么）。',
  '- 再解释它在这个语境里的含义；如果它是按钮、报错、变量名或缩写，说明它在这里的作用。',
  '- 截图里的其他文字只作为背景，不要逐条翻译。',
  '- 最后一行固定写：`> 在本句中：<结合画面得出的结论>`',
  '',
  '不要客套，不要复述截图里的所有文字。',
].join('\n')

/** Follow-up on an answer that already exists: one question, one focused reply. */
const FOLLOWUP_PROMPT = [
  '你是划词翻译助手的追问应答者。用户选中了一段文字、你已经给过解释，现在用户针对它继续追问。',
  '',
  '规则：',
  '- 只回答用户问的那一点，直接给答案，不要重复之前的译文或复述题目。',
  '- 需要例句、近义词、搭配、语法说明或用法区别时，简明列出，最多 3 条。',
  '- 用中文回答；提到的英文单词/短语用 `**原文**` 加粗。',
  '- 不确定就直说，不要编造用法、出处或语料。',
  '- 不要客套，不要以「好的」「当然可以」这类话开头。',
].join('\n')

function nowIso() {
  return new Date().toISOString()
}

function shortId() {
  return randomUUID().replace(/-/g, '').slice(0, 16)
}

/** One-line label for the history list; the full text stays in the record. */
function titleOf(text) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > 48 ? `${flat.slice(0, 48)}…` : flat
}

export function setupTranslate(ctx, opts) {
  const route = opts.route
  const sendJson = opts.sendJson
  const readJson = opts.readJson
  const log = opts.log ?? (() => {})
  const root = opts.dir
  const shots = join(root, 'shots')
  const audio = join(root, 'audio')
  const historyPath = join(root, 'history.json')
  /**
   * Which model answers here. Kept in its own file rather than config.ini because the
   * native shell rewrites that file from its own copy of the keys and would drop this.
   * Empty provider/model means "follow the DSH default selection".
   */
  const modelPath = join(root, 'model.json')

  try {
    mkdirSync(shots, { recursive: true })
  } catch {
    // A read-only profile is not fatal: records stay in memory for this run.
  }

  /** Newest first. Read lazily so a damaged file cannot keep the plugin from loading. */
  function loadHistory() {
    try {
      const parsed = JSON.parse(readFileSync(historyPath, 'utf8'))
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }

  function saveHistory(items) {
    try {
      mkdirSync(root, { recursive: true })
      const tmp = `${historyPath}.tmp`
      writeFileSync(tmp, JSON.stringify(items.slice(0, MAX_HISTORY), null, 2), 'utf8')
      renameSync(tmp, historyPath)
    } catch (error) {
      log(`translate history save failed: ${error.message}`)
    }
  }

  function remember(entry) {
    const items = loadHistory()
    const at = items.findIndex((item) => item.id === entry.id)
    if (at >= 0) items[at] = entry
    else items.unshift(entry)
    saveHistory(items)
  }

  /** data:image/png;base64,… → file next to the history, served back by `/shot`. */
  function storeShot(id, dataUrl) {
    const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl ?? ''))
    if (!match) return null
    const bytes = Buffer.from(match[2], 'base64')
    if (bytes.length === 0 || bytes.length > MAX_SHOT_BYTES) return null
    const ext = match[1] === 'image/png' ? 'png' : match[1] === 'image/webp' ? 'webp' : 'jpg'
    const file = `${id}.${ext}`
    try {
      mkdirSync(shots, { recursive: true })
      writeFileSync(join(shots, file), bytes)
      return { file, mediaType: match[1], bytes: bytes.length }
    } catch (error) {
      log(`translate shot save failed: ${error.message}`)
      return null
    }
  }

  // ------------------------------------------------------------------ model

  /**
   * `@deepseek-ai/dsh-llm` is only resolvable through the host's own loader. It is not a
   * dependency of this package, so the import may fail on another build: fall back to
   * plain message objects, which the same API also accepts.
   */
  let llmModules
  async function loadLlmModules() {
    if (llmModules !== undefined) return llmModules
    try {
      const mod = await import('@deepseek-ai/dsh-llm')
      llmModules = {
        createSystemMessage: typeof mod.createSystemMessage === 'function' ? mod.createSystemMessage : null,
        createUserMessage: typeof mod.createUserMessage === 'function' ? mod.createUserMessage : null,
        ReasoningEffortId: typeof mod.ReasoningEffortId === 'function' ? mod.ReasoningEffortId : null,
      }
      log('translate llm modules: host')
    } catch (error) {
      llmModules = { createSystemMessage: null, createUserMessage: null, ReasoningEffortId: null }
      log(`translate llm modules: fallback (${error.code ?? error.message})`)
    }
    return llmModules
  }

  function systemMessage(text, mods) {
    if (mods.createSystemMessage) {
      try { return mods.createSystemMessage(text) } catch { /* older signature wants a plugin */ }
      try { return mods.createSystemMessage(text, 'dsh-mini') } catch { /* fall through */ }
    }
    return { role: 'system', content: [{ type: 'text', text }] }
  }

  function userMessage(blocks, mods) {
    if (mods.createUserMessage) {
      try { return mods.createUserMessage({ source: { kind: 'user' }, content: blocks }) } catch { /* fall through */ }
    }
    return { role: 'user', content: blocks }
  }

  /** The user's pick for the desk, or `{}` when it follows the DSH default. */
  function readModelChoice() {
    try {
      const parsed = JSON.parse(readFileSync(modelPath, 'utf8'))
      const provider = typeof parsed?.provider === 'string' ? parsed.provider.trim() : ''
      const model = typeof parsed?.model === 'string' ? parsed.model.trim() : ''
      return provider !== '' && model !== '' ? { provider, model } : {}
    } catch {
      return {}
    }
  }

  function writeModelChoice(provider, model) {
    try {
      mkdirSync(root, { recursive: true })
      if (provider === '' || model === '') {
        try { unlinkSync(modelPath) } catch { /* already absent */ }
        return {}
      }
      const tmp = `${modelPath}.tmp`
      writeFileSync(tmp, JSON.stringify({ provider, model }, null, 2), 'utf8')
      renameSync(tmp, modelPath)
      return { provider, model }
    } catch (error) {
      log(`translate model save failed: ${error.message}`)
      throw error
    }
  }

  /** Every provider route that currently has an adapter, with its model list. */
  async function modelCatalogue() {
    const llm = ctx.get('llm')
    if (!llm || typeof llm.listProviders !== 'function') return []
    let providers = []
    try { providers = llm.listProviders() ?? [] } catch { return [] }
    const groups = await Promise.all(providers.map(async (provider) => {
      let models = []
      try {
        const listed = typeof llm.listModels === 'function' ? await llm.listModels(provider.id) : []
        models = (listed ?? []).map((model) => ({
          id: String(model?.id ?? model ?? ''),
          name: String(model?.name ?? model?.id ?? model ?? ''),
        })).filter((model) => model.id !== '')
      } catch {
        // A provider whose catalogue cannot be read is still worth listing by id.
      }
      return { id: String(provider.id ?? ''), name: String(provider.name ?? provider.id ?? ''), models }
    }))
    return groups.filter((group) => group.id !== '')
  }

  /**
   * Which route answers. Priority: the desk's own pick (settings page) → the DSH default
   * selection → the first model any adapter advertises.
   *
   * A stored pick whose provider has since disappeared does not win: it would turn every
   * translation into an error the user cannot see the cause of. It is reported instead
   * (`missing`), so the settings page can say the pick went stale.
   */
  function pickRoute() {
    const llm = ctx.get('llm')
    const chosen = readModelChoice()
    let registered = null
    try { registered = (llm?.listProviders?.() ?? []).map((row) => String(row?.id ?? '')) } catch { /* boot timing */ }
    let missing
    if (chosen.provider !== undefined) {
      if (registered === null || registered.includes(chosen.provider)) {
        return { provider: chosen.provider, model: chosen.model, source: 'settings' }
      }
      missing = { provider: chosen.provider, model: chosen.model }
    }
    try {
      const current = ctx.get('agentDefaultModel')?.currentSelection?.()
      if (current && current.provider && current.model) {
        return { provider: current.provider, model: current.model, source: 'default', ...(missing === undefined ? {} : { missing }) }
      }
    } catch { /* the service may not be up early in boot */ }
    try {
      const providers = llm?.listProviders?.() ?? []
      for (const provider of providers) {
        const model = provider?.models?.[0]
        const modelId = typeof model === 'string' ? model : model?.id
        if (modelId) return { provider: provider.id, model: modelId, source: 'first', ...(missing === undefined ? {} : { missing }) }
      }
    } catch { /* nothing to pick from */ }
    return null
  }

  // ------------------------------------------------------------------ streaming

  function openStream(res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'connection': 'keep-alive',
      'x-accel-buffering': 'no',
    })
    return {
      send(event, data) {
        try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) } catch { /* client gone */ }
      },
      end() {
        try { res.end() } catch { /* client gone */ }
      },
    }
  }

  /**
   * One model turn, streamed to the page. Shared by the first pass and by follow-ups so
   * both report progress the same way and use the same routing/`sessionId` rules.
   */
  async function streamTurn({ sessionId, messages, sse, signal, meta }) {
    const llm = ctx.get('llm')
    if (!llm || typeof llm.stream !== 'function') throw new Error('宿主没有启用 llm 服务（ctx.llm 不可用）')
    const choice = pickRoute()
    if (!choice) throw new Error('找不到可用的模型')

    sse?.send('start', { provider: choice.provider, model: choice.model, ...(meta ?? {}) })
    let answerText = ''
    // OpenCode-derived providers refuse requests without a routing header
    // (`MissingSessionID`); any stable per-request id satisfies it and keeps
    // this helper's calls out of the user's real conversations.
    const stream = llm.stream({ provider: choice.provider, model: choice.model, sessionId, messages, signal })
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') {
        answerText += chunk.text
        sse?.send('delta', { text: chunk.text })
      } else if (chunk.type === 'finish') {
        const kind = chunk.reason?.kind
        if (kind !== 'stop') {
          const detail = chunk.reason?.failure?.message ?? chunk.reason?.failure?.code ?? kind ?? 'unknown'
          if (!answerText) throw new Error(`模型没有返回内容：${detail}`)
          sse?.send('warn', { message: String(detail) })
        }
      }
    }
    return answerText
  }

  /**
   * Answer one request. Returns the assembled answer; the caller decides what to record.
   * `signal` is aborted when the overlay closes, which is how tokens stop being spent.
   */
  async function answer({ id, text, mode, shot, selection, screen }, signal, sse) {
    const mods = await loadLlmModules()

    const blocks = []
    if (mode === 'context' && shot && shot.ref) {
      blocks.push({ type: 'image', attachment: shot.ref })
      const box = selection && selection.w > 0
        ? `截图尺寸 ${screen?.w ?? shot.width ?? 0}x${screen?.h ?? shot.height ?? 0}，选中内容在截图中的像素范围：x=${selection.x} y=${selection.y} w=${selection.w} h=${selection.h}（红框就画在这里）。`
        : `截图尺寸 ${screen?.w ?? shot.width ?? 0}x${screen?.h ?? shot.height ?? 0}。`
      blocks.push({ type: 'text', text: `${box}\n\n选中的文字：\n${text}` })
    } else {
      blocks.push({ type: 'text', text: `选中的文字：\n${text}` })
    }

    const messages = [
      systemMessage(mode === 'context' ? CONTEXT_PROMPT : TRANSLATION_PROMPT, mods),
      userMessage(blocks, mods),
    ]

    return streamTurn({ sessionId: `hud-desk-${id ?? shortId()}`, messages, sse, signal, meta: { mode } })
  }

  // ------------------------------------------------------------------ speech

  /**
   * Pronunciation. Two sources, because neither covers both jobs:
   *
   * - Youdao's dictionary voice is the one that ships real British (`type=1`) and American
   *   (`type=2`) recordings, but it only has entries the dictionary knows — a whole
   *   sentence comes back as `returned null audio`.
   * - Baidu's fanyi voice is a general TTS and reads any sentence, at roughly 1 s per 250
   *   characters, but it only has one English voice.
   *
   * So short text tries Youdao first (real accent), long text tries Baidu first. Files are
   * cached by voice+text, which makes replaying the same word instant and offline.
   */
  const AUDIO_MAX_FILES = 600

  function audioUrlFor(text, voice) {
    if (voice === 'uk') {
      return `https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(text)}&type=1`
    }
    return `https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(text)}&type=2`
  }

  function baiduUrlFor(text) {
    return `https://fanyi.baidu.com/gettts?lan=en&text=${encodeURIComponent(text)}&spd=3&source=web`
  }

  async function grabAudio(url) {
    const res = await fetch(url, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
        'referer': 'https://fanyi.baidu.com/',
      },
      signal: AbortSignal.timeout(9000),
    })
    if (!res.ok) return null
    // A failure is a small JSON/text body with a 500 inside, not a real audio stream.
    if (!String(res.headers.get('content-type') ?? '').startsWith('audio/')) return null
    const bytes = Buffer.from(await res.arrayBuffer())
    return bytes.length > 800 ? bytes : null
  }

  async function synthesize(text, voice) {
    const words = text.split(/\s+/).length
    const long = text.length > 60 || words > 8
    const order = long
      ? [['baidu', baiduUrlFor(text)], ['youdao', audioUrlFor(text, voice)]]
      : [['youdao', audioUrlFor(text, voice)], ['baidu', baiduUrlFor(text)]]
    for (const [name, url] of order) {
      try {
        const bytes = await grabAudio(url)
        if (bytes) return { bytes, provider: name }
      } catch (error) {
        log(`tts ${name} failed: ${error.message}`)
      }
    }
    return null
  }

  /** The cache is a convenience, not a store: cap it so a long session cannot fill the disk. */
  let audioWrites = 0
  function pruneAudio() {
    audioWrites += 1
    if (audioWrites % 100 !== 0) return
    try {
      const files = readdirSync(audio)
        .filter((name) => name.endsWith('.mp3'))
        .map((name) => ({ name, at: statSync(join(audio, name)).mtimeMs }))
        .sort((a, b) => a.at - b.at)
      const extra = files.length - AUDIO_MAX_FILES
      for (let i = 0; i < extra; i += 1) {
        try { unlinkSync(join(audio, files[i].name)) } catch { /* already gone */ }
      }
    } catch {
      // Nothing to prune.
    }
  }

  // ------------------------------------------------------------------ routes

  /**
   * The click the helper handled: it parks one JSON file (`translate.json`) next to its
   * log; the HUD reads it and sends it to the overlay. This route lets the overlay ask for
   * that payload itself, which keeps retries and reloads cheap.
   */
  route('/translate/describe', async (req, res) => {
    if (req.method !== 'POST') { sendJson(res, 405, { error: 'POST only' }); return }
    let body
    try { body = await readJson(req) } catch (error) { sendJson(res, 400, { error: error.message }); return }

    const text = String(body.text ?? '').trim()
    if (text.length === 0) { sendJson(res, 400, { error: '没有选中文字' }); return }
    if (text.length > MAX_TEXT) { sendJson(res, 400, { error: '选中文字太长' }); return }
    const mode = body.mode === 'context' ? 'context' : 'translate'
    const id = typeof body.id === 'string' && /^[0-9a-f]{8,32}$/i.test(body.id) ? body.id : shortId()

    let shot = null
    if (mode === 'context') {
      // The helper saves the frozen screen itself now (`shots/<id>.png`), so the page
      // never has to carry a multi-megabyte data URL around; an explicit `body.shot`
      // still wins for older callers.
      const saved = body.shot ? storeShot(id, body.shot) : {
        file: `${id}.png`,
        mediaType: 'image/png',
        bytes: existsSync(join(shots, `${id}.png`)) ? 1 : 0,
      }
      if (saved && saved.bytes > 0) {
        const file = join(shots, saved.file)
        shot = { ref: null, file: saved.file, width: body.shotWidth, height: body.shotHeight }
        try {
          const store = ctx.get('attachments')
          if (store && typeof store.saveImages === 'function') {
            const refs = await store.saveImages([{
              data: readFileSync(file),
              mediaType: saved.mediaType,
              name: `selection-${id}.${saved.file.split('.').pop()}`,
            }])
            if (Array.isArray(refs) && refs[0]) shot.ref = refs[0]
          }
        } catch (error) {
          log(`translate attachment store failed: ${error.message}`)
        }
      }
    }

    const existing = loadHistory().find((item) => item.id === id)
    const entry = {
      id,
      createdAt: existing?.createdAt ?? nowIso(),
      updatedAt: nowIso(),
      title: titleOf(text),
      text,
      mode: existing?.mode === 'context' ? 'context' : mode,
      shot: shot?.file ?? existing?.shot ?? null,
      shotWidth: shot?.width ?? existing?.shotWidth ?? 0,
      shotHeight: shot?.height ?? existing?.shotHeight ?? 0,
      selection: body.selection ?? existing?.selection ?? null,
      screen: body.screen ?? existing?.screen ?? null,
      answer: existing?.answer ?? '',
      contextAnswer: existing?.contextAnswer ?? '',
      thread: Array.isArray(existing?.thread) ? existing.thread : [],
      error: null,
    }

    const sse = openStream(res)
    const controller = new AbortController()
    req.on('close', () => { try { controller.abort() } catch { /* ignore */ } })
    sse.send('record', { id: entry.id, mode: entry.mode })

    try {
      const answerText = await answer({
        id: entry.id,
        text,
        mode,
        shot,
        selection: entry.selection,
        screen: entry.screen,
      }, controller.signal, sse)
      if (mode === 'context') entry.contextAnswer = answerText
      else entry.answer = answerText
      sse.send('done', { chars: answerText.length, id: entry.id })
    } catch (error) {
      const message = error.name === 'AbortError' ? '已取消' : String(error.message ?? error)
      entry.error = message
      sse.send('error', { message })
    } finally {
      remember(entry)
      sse.end()
    }
  })

  /** Re-attach the frozen screen for a follow-up, only after the user opted into context. */
  async function attachedShot(item) {
    if (!item?.shot) return null
    const file = join(shots, item.shot)
    try {
      if (!existsSync(file)) return null
      const store = ctx.get('attachments')
      if (!store || typeof store.saveImages !== 'function') return null
      const ext = item.shot.split('.').pop()
      const mediaType = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg'
      const refs = await store.saveImages([{
        data: readFileSync(file),
        mediaType,
        name: `selection-${item.id}.${ext}`,
      }])
      if (Array.isArray(refs) && refs[0]) return { type: 'image', attachment: refs[0] }
    } catch (error) {
      log(`translate followup shot failed: ${error.message}`)
    }
    return null
  }

  /** What the question is about: the selection, the answer it belongs to, the earlier turns. */
  function followupText(item, question) {
    const parts = [`选中的文字：\n${item.text}`]
    const prior = item.contextAnswer || item.answer
    if (prior) parts.push(`你已经给出的解释：\n${prior}`)
    const thread = Array.isArray(item.thread) ? item.thread.slice(-4) : []
    if (thread.length > 0) {
      parts.push(`这一轮已经追问过：\n${thread.map((turn) => `问：${turn.q}\n答：${turn.a}`).join('\n\n')}`)
    }
    parts.push(`用户这次追问：\n${question}`)
    return parts.join('\n\n')
  }

  /**
   * A follow-up on an existing record. The window keeps its own thread on screen; the page
   * sends only the new question and the record supplies what it is being asked about.
   */
  route('/translate/ask', async (req, res) => {
    if (req.method !== 'POST') { sendJson(res, 405, { error: 'POST only' }); return }
    let body
    try { body = await readJson(req) } catch (error) { sendJson(res, 400, { error: error.message }); return }

    const id = typeof body.id === 'string' && /^[0-9a-f]{8,32}$/i.test(body.id) ? body.id : ''
    const question = String(body.question ?? '').replace(/\s+/g, ' ').trim()
    if (question.length === 0) { sendJson(res, 400, { error: '没有要问的内容' }); return }
    if (question.length > MAX_QUESTION) { sendJson(res, 400, { error: '问题太长' }); return }

    const item = loadHistory().find((entry) => entry.id === id)
    if (!item) { sendJson(res, 404, { error: '记录不存在' }); return }

    const sse = openStream(res)
    const controller = new AbortController()
    req.on('close', () => { try { controller.abort() } catch { /* ignore */ } })
    try {
      const mods = await loadLlmModules()
      const blocks = []
      // The screenshot only exists once the user asked for context; reuse it from then on.
      if (item.contextAnswer) {
        const image = await attachedShot(item)
        if (image) blocks.push(image)
      }
      blocks.push({ type: 'text', text: followupText(item, question) })
      const messages = [systemMessage(FOLLOWUP_PROMPT, mods), userMessage(blocks, mods)]
      const answerText = await streamTurn({
        sessionId: `hud-desk-${item.id}`,
        messages,
        sse,
        signal: controller.signal,
        meta: { mode: 'ask' },
      })
      if (!Array.isArray(item.thread)) item.thread = []
      item.thread.push({ q: question, a: answerText, at: nowIso() })
      item.updatedAt = nowIso()
      remember(item)
      sse.send('done', { chars: answerText.length })
    } catch (error) {
      const message = error.name === 'AbortError' ? '已取消' : String(error.message ?? error)
      sse.send('error', { message })
    } finally {
      sse.end()
    }
  })

  /**
   * Model picker behind the settings page. GET returns the routes the host advertises
   * plus the current pick; POST stores one (both empty = follow the DSH default).
   */
  route('/translate/model', async (req, res) => {
    if (req.method === 'GET') {
      let fallback = null
      try { fallback = ctx.get('agentDefaultModel')?.currentSelection?.() ?? null } catch { /* boot timing */ }
      sendJson(res, 200, {
        ok: true,
        groups: await modelCatalogue(),
        choice: readModelChoice(),
        active: pickRoute(),
        defaultSelection: fallback === null ? null : { provider: String(fallback.provider ?? ''), model: String(fallback.model ?? '') },
      })
      return
    }
    if (req.method !== 'POST') { sendJson(res, 405, { error: 'GET or POST' }); return }
    let body
    try { body = await readJson(req) } catch (error) { sendJson(res, 400, { error: error.message }); return }
    const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
    const model = typeof body.model === 'string' ? body.model.trim() : ''
    if ((provider === '') !== (model === '')) {
      sendJson(res, 400, { error: 'provider 和 model 要同时给出或同时留空' })
      return
    }
    if (provider !== '') {
      const groups = await modelCatalogue()
      const group = groups.find((row) => row.id === provider)
      if (group === undefined) { sendJson(res, 400, { error: `没有这个提供方：${provider}` }); return }
      if (!group.models.some((row) => row.id === model)) {
        sendJson(res, 400, { error: `${provider} 下面没有这个模型：${model}` })
        return
      }
    }
    try {
      const choice = writeModelChoice(provider, model)
      log(`translate model -> ${provider === '' ? 'default' : `${provider}/${model}`}`)
      sendJson(res, 200, { ok: true, choice, active: pickRoute() })
    } catch (error) {
      sendJson(res, 500, { error: `保存失败：${error.message}` })
    }
  })

  route('/translate/history', (req, res) => {
    if (req.method !== 'GET') { sendJson(res, 405, { error: 'GET only' }); return }
    const items = loadHistory().map((item) => ({
      id: item.id,
      createdAt: item.createdAt,
      title: item.title,
      mode: item.mode,
      hasShot: Boolean(item.shot),
      hasContext: Boolean(item.contextAnswer),
      chars: (item.answer ?? '').length,
    }))
    sendJson(res, 200, { ok: true, items })
  })

  route('/translate/record', (req, res) => {
    if (req.method !== 'GET') { sendJson(res, 405, { error: 'GET only' }); return }
    const id = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('id') ?? ''
    const item = loadHistory().find((entry) => entry.id === id)
    if (!item) { sendJson(res, 404, { error: 'not found' }); return }
    sendJson(res, 200, { ok: true, item })
  })

  route('/translate/shot', (req, res) => {
    const id = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('id') ?? ''
    if (!/^[0-9a-f]{8,32}$/i.test(id)) { sendJson(res, 400, { error: 'bad id' }); return }
    const item = loadHistory().find((entry) => entry.id === id)
    if (!item?.shot) { sendJson(res, 404, { error: 'not found' }); return }
    const file = join(shots, item.shot)
    try {
      if (!existsSync(file)) { sendJson(res, 404, { error: 'not found' }); return }
      const bytes = readFileSync(file)
      const type = item.shot.endsWith('.png') ? 'image/png' : item.shot.endsWith('.webp') ? 'image/webp' : 'image/jpeg'
      res.writeHead(200, { 'content-type': type, 'cache-control': 'private, max-age=3600' })
      res.end(bytes)
    } catch {
      sendJson(res, 404, { error: 'not found' })
    }
  })

  /** One pronunciation per request; the page plays it through a single <audio> element. */
  route('/translate/tts', async (req, res) => {
    if (req.method !== 'GET') { sendJson(res, 405, { error: 'GET only' }); return }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const voice = url.searchParams.get('voice') === 'uk' ? 'uk' : 'us'
    let text = String(url.searchParams.get('text') ?? '').replace(/\s+/g, ' ').trim()
    if (text.length === 0) { sendJson(res, 400, { error: '没有要读的文字' }); return }
    if (text.length > MAX_SPEECH) text = text.slice(0, MAX_SPEECH)

    const key = createHash('sha1').update(`${voice}\n${text}`).digest('hex')
    const file = join(audio, `${key}.mp3`)

    const send = (bytes, provider) => {
      res.writeHead(200, {
        'content-type': 'audio/mpeg',
        'content-length': bytes.length,
        'cache-control': 'private, max-age=604800',
        'x-tts-provider': provider,
        'x-tts-voice': voice,
      })
      res.end(bytes)
    }

    try {
      if (existsSync(file)) {
        const bytes = readFileSync(file)
        if (bytes.length > 800) { send(bytes, 'cache'); return }
      }
    } catch {
      // Unreadable cache entry: regenerate below.
    }

    const made = await synthesize(text, voice)
    if (!made) { sendJson(res, 502, { error: '朗读服务暂时不可用' }); return }
    try {
      mkdirSync(audio, { recursive: true })
      writeFileSync(file, made.bytes)
      pruneAudio()
    } catch (error) {
      log(`tts cache write failed: ${error.message}`)
    }
    send(made.bytes, made.provider)
  })

  /** The standalone desk page. The shell opens this in its own window. */
  route('/translate/ui', (req, res) => {
    const candidates = [
      new URL('../app/translate-page.html', import.meta.url),
      new URL('./translate-page.html', import.meta.url),
    ]
    for (const file of candidates) {
      try {
        const html = readFileSync(file, 'utf8')
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(html)
        return
      } catch {
        // try the next layout (built tree vs. source checkout)
      }
    }
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('translate-page.html missing')
  })

  /** Human-readable history, the thing the user can actually browse afterwards. */
  route('/translate', (req, res) => {
    const items = loadHistory()
    const rows = items.map((item) => {
      const when = String(item.createdAt ?? '').replace('T', ' ').slice(0, 16)
      const body = (item.contextAnswer || item.answer || item.error || '(没有结果)')
      return `<article><header><b>${escapeHtml(item.title)}</b><span>${escapeHtml(when)} · ${escapeHtml(item.mode === 'context' ? '结合上下文' : '翻译')}</span></header>
<pre>${escapeHtml(body)}</pre></article>`
    }).join('\n')
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>翻译记录 · dsh-mini</title>
<style>
body{margin:0;padding:24px;font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei UI",sans-serif;background:#f7f7f8;color:#18181b}
h1{font-size:18px;margin:0 0 16px}
article{background:#fff;border:1px solid #e4e5e9;border-radius:12px;padding:14px 16px;margin:0 0 12px}
header{display:flex;justify-content:space-between;gap:12px;font-size:13px;color:#71717a}
header b{color:#18181b;font-size:14px}
pre{margin:10px 0 0;white-space:pre-wrap;word-break:break-word;font:13px/1.7 ui-monospace,Consolas,monospace;color:#3f3f46}
.empty{color:#71717a}
</style>
<h1>翻译记录 · ${items.length} 条</h1>
${rows || '<p class="empty">还没有记录。</p>'}`)
  })

  // ------------------------------------------------------------------ housekeeping

  /**
   * The helper writes one file per click and waits for a reader. Nobody reads it if the
   * window is closed, so keep at most one stale request instead of growing forever.
   */
  /**
   * What the shell last captured. The helper writes `pending.json` (text + rectangle,
   * no pixels) and the desk window polls this route; `seq` lets it ignore repeats.
   */
  route('/translate/pending', (req, res) => {
    if (req.method !== 'GET') { sendJson(res, 405, { error: 'GET only' }); return }
    let payload = {}
    try {
      payload = JSON.parse(readFileSync(join(root, 'pending.json'), 'utf8'))
    } catch {
      // No selection yet (or mid-rename): an empty payload is the honest answer.
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(payload ?? {}))
  })

  log(`translate desk ready at ${root}`)
  return {
    dir: root,
    historyPath,
    recordCount: () => loadHistory().length,
    /** Exposed for diagnostics: whether the host's llm plumbing is visible to this plugin. */
    probe: () => ({ llm: Boolean(ctx.get('llm')), route: pickRoute() }),
    modelCatalogue,
    readModelChoice,
    hashOf: (value) => createHash('sha1').update(String(value)).digest('hex'),
  }
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
