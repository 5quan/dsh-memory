import { setTimeout as delay } from 'node:timers/promises'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import { formatClock, estimateTokens } from './util.js'

const SYNTHETIC_ASSISTANT_ACKS = new Set(['Noted. I have my handoff note and carry on from here.'])

const DIGEST_SYSTEM_PROMPT = `你是一个严谨的个人秘书记忆归档助手。请将给定的当天对话原文整理成结构化的每日日报（Knowledge Wiki）。
必须严格遵守以下规则：
1. **绝对保真**：只能记录原文中确实出现过的事实、决定、纠偏和悬而未决的问题，绝不猜测或编造；技术细节必须保留精确的文件路径、端口、版本号、CLI 命令与报错码，禁止模糊概括或脱敏失真。
2. 输出必须严格使用以下 6 个二级标题（不要增删标题，没有内容的段写"- （无）"）：
## 发生了什么
## 做出的决定
## 新建/变更的事项
## 纠正与教训
## 悬而未决的问题
## 提到的实体
3. **严格保留完整锚点**：重要条目必须保留原文提供的真实完整锚点，格式严格为 [chat://YYYY-MM-DD#session#seq]，严禁修改、编造或简写为 [#41] / [#1] 等短编号。
4. 在"## 纠正与教训"中重点提取用户指出"不对/别这样/我说过/不要…"等纠偏及踩坑教训，统一尽量写成结构化句式\`触发场景 → 禁止/推荐做法\`（便于后续自动召回和避坑卡沉淀）。
5. 相对时间绝对化：结合给定的目标逻辑日期，将"昨天/前天/下周三/上个月"等相对时间表述换算并写明绝对 ISO 日期（YYYY-MM-DD）。
6. 助手承诺与已执行动作作为一等事实：明确记录助手做出的重要承诺以及已执行的外部修改/命令/发布结果（归入"发生了什么"或"新建/变更的事项"）。
7. **篇幅克制与高信息密度**：整篇日报尽量控制在 2500~4000 字以内；每条用 1~2 句简洁客观的当前认知陈述句概括，合并同一话题的连续探索回合，剔除寒暄、重复的“未实测/未修改”免责声明、已被证伪的死胡同猜测与大段原文摘抄；区分单次任务临时要求与长期规则；严禁记录任何真实密钥/Token 值。
8. 直接输出 Markdown 正文，以 "# YYYY-MM-DD 日报" 开头，不要包代码块。`

const CHUNK_MAP_SYSTEM_PROMPT = `请从这一段当天的对话切片中提取结构化要点，供后续合成为完整日报。
规则：
1. 按"发生了什么 / 做出的决定 / 新建变更事项 / 纠正与教训 / 悬而未决 / 提到的实体"分条提取。
2. 每条必须原样保留对应消息前面的 [chat://...] 锚点，严禁编造或改写锚点。
3. 将相对时间结合目标逻辑日期换算为绝对 ISO 日期（YYYY-MM-DD），明确保留助手做出的承诺与已执行的外部动作。
4. 区分单次任务与长期规矩，保持简洁客观陈述，不要遗漏用户纠偏。`

export function resolveModelSelection(ctx, config, role) {
  const roleLlm = role === 'digest'
    ? config?.digest?.llm
    : role === 'dream'
      ? config?.dream?.llm
      : undefined
  const preferredProvider = roleLlm?.provider ?? config?.llm?.provider
  const preferredModel = roleLlm?.model ?? config?.llm?.model

  if (preferredProvider && preferredModel) {
    return { provider: preferredProvider, model: preferredModel }
  }
  try {
    const defSvc = typeof ctx?.get === 'function' ? ctx.get('agentDefaultModel') : ctx?.agentDefaultModel
    const sel = defSvc?.currentSelection?.()
    if (sel?.provider && sel?.model) {
      return {
        provider: preferredProvider ?? sel.provider,
        model: preferredModel ?? sel.model,
        ...(sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}),
      }
    }
  } catch {}
  try {
    const agentsSvc = typeof ctx?.get === 'function' ? ctx.get('agents') : ctx?.agents
    const agents = agentsSvc?.list?.() ?? []
    for (let i = agents.length - 1; i >= 0; i -= 1) {
      const sel = agents[i]?.model?.current?.()
      if (sel?.provider && sel?.model) {
        return {
          provider: preferredProvider ?? sel.provider,
          model: preferredModel ?? sel.model,
          ...(sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}),
        }
      }
    }
  } catch {}
  return undefined
}

export async function callLlmOneShot(ctx, {
  provider,
  model,
  reasoningEffort,
  system,
  prompt,
  maxTokens = 16_384,
  signal,
  emptyRetries = 2,
  retryDelayMs = 1500,
}) {
  if (!ctx?.llm?.stream) {
    throw new Error('ctx.llm.stream is unavailable')
  }
  const maxAttempts = Math.max(0, Number.isInteger(emptyRetries) ? emptyRetries : 2) + 1
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const assembler = new BlockAssembler()
    const request = {
      provider,
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens,
      ...(signal ? { signal } : {}),
    }
    for await (const chunk of ctx.llm.stream(request)) {
      assembler.push(chunk)
    }
    const finish = assembler.finish
    if (finish?.kind === 'error') {
      const code = finish.failure?.code ? ` (${finish.failure.code})` : ''
      throw new Error(`LLM stream error${code}: ${finish.failure?.message ?? 'unknown error'}`)
    }
    if (finish?.kind === 'aborted') {
      throw new Error(`LLM stream aborted: ${finish.failure?.message ?? 'aborted'}`)
    }
    const text = assembler.blocks()
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n')
      .trim()
    if (text !== '') {
      return text
    }
    if (attempt + 1 < maxAttempts && !signal?.aborted) {
      if (retryDelayMs > 0) {
        await delay(retryDelayMs * (attempt + 1), undefined, signal ? { signal } : undefined)
      }
      continue
    }
    throw new Error('LLM returned an empty digest response')
  }
  throw new Error('LLM returned an empty digest response')
}

function formatMessageLine(msg, timeZone) {
  const roleLabel = msg.role === 'user' ? 'User' : msg.role === 'assistant' ? 'Assistant' : 'Card'
  const clockStr = formatClock(msg.timestamp, timeZone)
  return `[${msg.anchor}] (${clockStr}) ${roleLabel}: ${msg.text}`
}

export function chunkMessages(messages, maxChunkTokens, timeZone = 'UTC') {
  const chunks = []
  let current = []
  let currentTokens = 0

  for (const msg of messages) {
    const line = formatMessageLine(msg, timeZone)
    const cost = estimateTokens(line) + 4
    if (current.length > 0 && currentTokens + cost > maxChunkTokens) {
      chunks.push(current)
      current = []
      currentTokens = 0
    }
    current.push(line)
    currentTokens += cost
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

function buildDigestPrompt({ logicalDate, transcriptText, notes }) {
  const noteBlock = notes.length > 0
    ? `\n\n以下是用户在今天缓冲区补充的待归档备忘（target=note，请一并整合进对应段落）：\n${notes.map(n => `- ${n.anchor ? `[${n.anchor}] ` : ''}${n.content}`).join('\n')}`
    : ''
  return `目标逻辑日期：${logicalDate}\n\n请根据以下对话原文生成 "# ${logicalDate} 日报"：\n\n${transcriptText}${noteBlock}`
}

export function createDigestApi({ ctx, config, store, bufferApi, profileApi, journalApi, entityApi, lessonApi, historyApi, clock = { now: () => Date.now() }, warn = () => {} }) {
  async function generateDailyDigest(logicalDate, { scope = 'default', force = false, signal } = {}) {
    const existing = journalApi.readJournal(config.home, logicalDate)
    if (existing !== '' && !force) {
      return { ok: true, skipped: true, reason: 'ALREADY_EXISTS', logicalDate, path: journalApi.journalPath(config.home, logicalDate) }
    }

    const messages = store.getMessagesForDate(logicalDate, scope).filter(
      msg => !(msg.role === 'assistant' && SYNTHETIC_ASSISTANT_ACKS.has(String(msg.text ?? '').trim())),
    )
    const notes = bufferApi.listItems({ scope, logicalDate, target: 'note', statuses: ['pending', 'approved'] })

    if (messages.length === 0 && notes.length === 0) {
      return { ok: true, skipped: true, reason: 'NO_MESSAGES', logicalDate }
    }

    const selection = resolveModelSelection(ctx, config, 'digest')
    if (!selection) {
      throw new Error('No LLM provider/model resolved for daily digest generation')
    }

    const chunks = chunkMessages(messages, config.digest.maxChunkTokens, config.timeZone)
    let rawDigest = ''

    if (chunks.length <= 1) {
      const transcriptText = chunks[0]?.join('\n') ?? '（无对话原文，仅缓冲区备忘）'
      rawDigest = await callLlmOneShot(ctx, {
        ...selection,
        system: DIGEST_SYSTEM_PROMPT,
        prompt: buildDigestPrompt({ logicalDate, transcriptText, notes }),
        signal,
      })
    } else {
      // Intra-day Map-Reduce so long days fit comfortably without cross-day summarization
      const partialSummaries = []
      for (let i = 0; i < chunks.length; i += 1) {
        const partPrompt = `目标逻辑日期：${logicalDate}（分块 ${i + 1}/${chunks.length}）\n\n${chunks[i].join('\n')}`
        const part = await callLlmOneShot(ctx, {
          ...selection,
          system: CHUNK_MAP_SYSTEM_PROMPT,
          prompt: partPrompt,
          signal,
        })
        partialSummaries.push(`### 分块 ${i + 1}\n${part}`)
      }
      rawDigest = await callLlmOneShot(ctx, {
        ...selection,
        system: DIGEST_SYSTEM_PROMPT,
        prompt: buildDigestPrompt({
          logicalDate,
          transcriptText: `以下是同一天分块提取的要点（已保留原始锚点），请合成为一份完整 6 段日报：\n\n${partialSummaries.join('\n\n')}`,
          notes,
        }),
        signal,
      })
    }

    const { markdown, unverifiedAnchors, repairedAnchors = [] } = journalApi.verifyJournalAnchors(rawDigest, logicalDate, store)
    if (repairedAnchors.length > 0) {
      warn('dsh-memory: repaired %d shorthand anchor(s) in %s journal', repairedAnchors.length, logicalDate)
    }
    if (unverifiedAnchors.length > 0) {
      warn('dsh-memory: stripped %d unverified anchor(s) in %s journal: %s', unverifiedAnchors.length, logicalDate, unverifiedAnchors.join(', '))
    }

    await journalApi.writeJournalAtomic(config.home, logicalDate, markdown, { force })
    const closedNotes = notes.length > 0
      ? await bufferApi.closeNotesForDate({ logicalDate, scope })
      : []

    const profileSettlement = await bufferApi.settleProfileForDate({
      logicalDate,
      scope,
      store,
      profileApi,
      config,
      nowIso: new Date(clock.now()).toISOString(),
    })

    for (const warning of profileSettlement.warnings) {
      warn('dsh-memory: buffer item %s was not auto-committed (%s)', warning.id, warning.reason)
    }

    const entitySettlement = entityApi
      ? await bufferApi.settleEntitiesForDate({
        logicalDate,
        scope,
        store,
        entityApi,
        config,
      })
      : { committed: [], deferred: [], warnings: [] }

    for (const warning of entitySettlement.warnings) {
      warn('dsh-memory: entity buffer item %s was not auto-committed (%s)', warning.id, warning.reason)
    }

    const lessonSettlement = lessonApi
      ? await bufferApi.settleLessonsForDate({
        logicalDate,
        scope,
        store,
        lessonApi,
        config,
      })
      : { committed: [], deferred: [], warnings: [] }

    for (const warning of lessonSettlement.warnings) {
      warn('dsh-memory: lesson buffer item %s was not auto-committed (%s)', warning.id, warning.reason)
    }

    let historyRefresh = null
    if (historyApi && config.sections.historyOverview.enabled) {
      try {
        historyRefresh = await historyApi.rebuildMonthHistory(logicalDate.slice(0, 7), { signal })
      } catch (historyError) {
        warn('dsh-memory: monthly history refresh failed for %s: %s', logicalDate.slice(0, 7), historyError?.message ?? historyError)
      }
    }

    return {
      ok: true,
      skipped: false,
      logicalDate,
      path: journalApi.journalPath(config.home, logicalDate),
      unverifiedAnchors,
      repairedAnchors,
      closedNotes,
      profileSettlement,
      entitySettlement,
      lessonSettlement,
      historyRefresh,
      chunks: chunks.length,
    }
  }

  return {
    generateDailyDigest,
    resolveModelSelection: (role = 'digest') => resolveModelSelection(ctx, config, role),
  }
}
