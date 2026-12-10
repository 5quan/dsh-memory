import { rmSync, statSync } from 'node:fs'
import { mkdir, open } from 'node:fs/promises'
import { join } from 'node:path'
import { callLlmOneShot, resolveModelSelection } from './digest.js'
import { computeContentHash, detectPromptInjection, detectSecret, normalizeContentForHash } from './guard.js'
import { parseJournalSections } from './journal.js'
import { clipText, estimateTokens, logicalDateOf, slugifyName } from './util.js'

const LOCK_FILENAME = 'dream.lock'
const STALE_LOCK_MS = 30 * 60_000

const DREAM_SECTION_PRIORITY = [
  '纠正与教训',
  '做出的决定',
  '悬而未决的问题',
  '新建/变更的事项',
  '提到的实体',
  '发生了什么',
]

const DREAM_SECTION_WEIGHTS = {
  '纠正与教训': 0.34,
  '做出的决定': 0.30,
  '提到的实体': 0.16,
  '悬而未决的问题': 0.10,
  '新建/变更的事项': 0.06,
  '发生了什么': 0.04,
}

function isEmptyJournalSection(body) {
  const clean = String(body ?? '')
    .split(/\r?\n/)
    .map(l => l.replace(/^[-*]\s+/, '').trim())
    .filter(Boolean)
  if (clean.length === 0) return true
  return clean.every(l => l === '（无）' || l === '(无)' || l === '无')
}

/**
 * Condense a daily journal for Dream input using proportional section budgets
 * so huge early sections cannot starve downstream decisions, entities, or open questions.
 */
export function condenseJournalForDream(raw, maxChars = 2600) {
  const input = String(raw ?? '').trim()
  if (input.length <= maxChars) return input

  const { title, sections } = parseJournalSections(input)
  if (!sections || sections.size === 0) {
    return clipText(input, maxChars)
  }

  const orderedNames = [...DREAM_SECTION_PRIORITY]
  for (const name of sections.keys()) {
    if (!orderedNames.includes(name)) orderedNames.push(name)
  }

  const entries = []
  for (const name of orderedNames) {
    const body = sections.get(name)
    if (!body || isEmptyJournalSection(body)) continue
    const block = `## ${name}\n${body.trim()}`
    entries.push({
      name,
      body: body.trim(),
      block,
      prefixLen: `## ${name}\n`.length,
      weight: DREAM_SECTION_WEIGHTS[name] ?? 0.05,
    })
  }
  if (entries.length === 0) {
    return clipText(input, maxChars)
  }

  const header = title ? `# ${title}` : ''
  const sepChars = (header ? 2 : 0) + Math.max(0, entries.length - 1) * 2
  const available = Math.max(0, maxChars - header.length - sepChars)
  const totalWeight = entries.reduce((sum, e) => sum + e.weight, 0) || entries.length

  // Pass 1: proportional allocation capped at each section's actual length
  const allocs = entries.map((e) => {
    const target = Math.floor(available * (e.weight / totalWeight))
    return Math.min(e.block.length, target)
  })

  // Pass 2: redistribute unused surplus to clipped sections in priority order
  let used = allocs.reduce((sum, n) => sum + n, 0)
  let surplus = Math.max(0, available - used)
  for (let i = 0; i < entries.length && surplus > 0; i += 1) {
    const need = entries[i].block.length - allocs[i]
    if (need <= 0) continue
    const give = Math.min(need, surplus)
    allocs[i] += give
    surplus -= give
    used += give
  }

  const parts = []
  if (header) parts.push(header)
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]
    const cap = allocs[i]
    if (cap >= e.block.length) {
      parts.push(e.block)
    } else if (cap >= e.prefixLen + 12) {
      const bodyMax = cap - e.prefixLen - 1
      parts.push(`## ${e.name}\n${clipText(e.body, bodyMax)}`)
    }
  }

  if (parts.length <= (header ? 1 : 0)) {
    return clipText(input, maxChars)
  }
  const combined = parts.join('\n\n')
  return combined.length <= maxChars ? combined : clipText(combined, maxChars)
}

const DREAM_SYSTEM_PROMPT = `你是一个严谨而有洞察力的个人记忆后台整理助手（Dream Consolidator）。
请对照长期画像（PROFILE.md）、实体卡（entities/）、避坑经验卡（lessons/）与近期日报/纠偏记录，执行以下两项明确职责，并将高质量变更提案写入缓冲区等待人工审核：

【职责一：每日/跨日增量提纯（op: "add"）】
主动从最新日报或近期多篇日报中提炼尚未入库、但具备长期或跨会话复用价值的高信号知识：
1. **\`target: "profile"\`**：用户明确表达且跨周长期有效的个人背景（城市/学历/毕业年份/职业方向）、工作与沟通偏好、长期硬边界（\`PROFILE.md\` 已有同义条目、\`当前缓冲区待审 Dream 提案\`已有同义建议、或\`冷却期内已驳回提案\`明确拒绝过的方向，均不要重复提案；不要写入单次任务临时数据或闲聊流水账）。
2. **\`target: "entity:<名称>"\`**：在日报中重要或多次出现的仓库、系统、工具或对象。保留精确路径、版本号与定位，可附 \`aliases: ["别名1", "别名2"]\` 便于后续自动召回；已存在同名实体的同义事实不要重复 \`add\`。
3. **\`target: "lesson:<名称>"\`**：从「纠正与教训」沉淀可跨日复用的避坑规则、工程边界或纠偏，尽量写成\`触发场景 → 禁止/推荐做法\`句式，可附 \`tags\` 与 \`triggers\`；已存在于 \`lessons/\` 的同义条目不要重复 \`add\`。

【职责二：存量核验与冲突维护（op: "replace" | "retire"）】
1. **无证据则不动（Absence of evidence != staleness）**：绝不能仅仅因为某条旧记忆最近没被提到就提议淘汰或删除。只有出现近期明确反证、用户直接推翻旧规则、或画像逼近预算上限且存在明显冗余时，才提议 \`retire\` 或 \`replace\`。
2. **精确引用目标 ID 与权威分层**：无法 100% 裁决的新旧矛盾，设置 \`conflict: true\`，在 \`content\` 中以 \`[CONFLICT]\` 列出双方观点、日期与来源锚点让用户拍板。低权威推断不得无真实用户证据锚点覆盖 \`manual\` / \`explicit\` 规则。对 \`entity:*\` 执行 \`replace\` / \`retire\` 时，\`targetId\` 必须填写下方实体摘要中标注的精确 \`ent_XX\` ID。
3. **绝不碰 \`pinned\` 条目**：凡标有 \`pinned\` 的条目（无论是 \`PROFILE.md\`、\`entities/\` 还是 \`lessons/\`）绝对禁止作为 \`replace\` 或 \`retire\` 的目标。
4. **核销已过期旧结论**：对照下方「当前磁盘现状核验事实」，若存量非锁定条目仍写“某日日报缺失”或“实体/教训卡为 0”等已被实际盘面推翻的陈述，应主动提议 \`retire\` 或 \`replace\`。

【输出规范】
- 保留精确路径、端口、版本号、命令、报错码与真实 \`chat://YYYY-MM-DD#session#seq\` 证据锚点（绝不编造锚点）；相对时间换算为绝对 ISO 日期（YYYY-MM-DD）；禁止写入密钥/Token 明文或越权指令。
- 单日日常整理通常产出 0~6 条高价值提案，多日积累视信息密度产出 0~12 条；若近期日报仅是普通过程流水、没有值得长期沉淀的新事实或维护项，必须直接返回 {"proposals": []}，切忌为凑数硬挤低价值或重复提案。
- 若下方提供了**承诺雷达**或**目标偏航审计要求**，可在同一 JSON 中可选返回：
  - \`"commitments"\`：从近期日报提取的新未闭环承诺（\`op: "open"\`, 含 \`owner\` \`"user"|"assistant"|"other"\`, \`counterparty\`, \`summary\`, 可选 \`dueDate\` \`YYYY-MM-DD\`, \`evidenceAnchor\`），或已在后续对话兑现/取消的旧承诺 ID（\`op: "close"\`, 填 \`id\`）。
  - \`"goalDrift"\`（仅当明确要求执行目标偏航审计时输出）：对照 \`PROFILE.md\` 长期核心目标与近期日报真实投入分布，诚实评估是否发生明显偏航（\`driftDetected: true|false\`, \`coreGoals\`, \`actualFocus\`, \`summary\`, \`recommendation\`）。
- **严格输出合法 JSON**（不要包在额外解释里）：
{
  "proposals": [
    {
      "target": "profile" | "entity:<名称>" | "lesson:<名称>",
      "op": "add" | "replace" | "retire",
      "targetId": "prof_XX、ent_XX 或 les_XX（replace/retire 时必填）",
      "section": "PROFILE 分节名（如 基本信息 / 沟通与工作偏好 / 长期规矩与边界 / 想法与处境）",
      "content": "拟定新增/更新内容或淘汰/冲突说明",
      "reason": "明确依据与原因",
      "evidenceAnchor": "chat://YYYY-MM-DD#session#seq（如有真实锚点请原样保留，绝不编造）",
      "aliases": ["可选实体别名，仅 entity:* add 时使用"],
      "tags": ["可选标签，仅 lesson:* 时使用"],
      "triggers": ["可选触发关键词，仅 lesson:* 时使用"],
      "conflict": false,
      "expires": "YYYY-MM-DD（仅阶段性事实适用，可选）"
    }
  ],
  "commitments": [
    {
      "op": "open" | "close",
      "id": "仅 close 时填已有 cmt_XX",
      "owner": "user | assistant | other",
      "counterparty": "相关人/项目（可选）",
      "summary": "具体待办承诺",
      "dueDate": "YYYY-MM-DD（仅能确定具体日期时填写）",
      "evidenceAnchor": "chat://YYYY-MM-DD#session#seq（可选）"
    }
  ],
  "goalDrift": null
}`

function parseIsoDateUtcMs(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr ?? '').trim())
  if (!m) return null
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
}

function daysBetweenLogicalDates(fromDate, toDate) {
  const a = parseIsoDateUtcMs(fromDate)
  const b = parseIsoDateUtcMs(toDate)
  if (a === null || b === null) return null
  return Math.round((b - a) / 86_400_000)
}

function microMetaKey(scope) {
  return `dream:micro:${scope}`
}

const MICRO_DREAM_SYSTEM_PROMPT = `你是一个专注盘中实时增量整理的个人记忆后台助手（Micro-Dream Observer）。
请在一天尚未结束、还未生成日报之前，快速扫描今日刚刚新增的一小段对话记录，结合现有画像与实体摘要，完成两项高价值识别：

1. **隐性语义纠偏识别（kind: "correction"）**：
   - 当用户表达了纠正、否定、工作偏好调整、架构边界或“不要再/以后改为”等长期要求时（即使未使用固定口癖句式，例如“这块的定位其实只是…”、“我其实更习惯…”），提取为简洁明确的 \`target: "profile"\` 或 \`target: "lesson:<名称>"\` 提案，设置 \`kind: "correction"\`。
   - **必须**附带本批对话中真实存在的 \`user\` 或 \`card\` 发言的完整 \`evidenceAnchor\`（如 \`chat://YYYY-MM-DD#session#seq\`），绝不伪造或引用 assistant 发言作为纠偏锚点。
2. **即时高信号长期知识提纯（kind: "dream", op: "add"）**：
   - 仅提取跨日可复用的重要决定、重要项目实体（\`entity:<名称>\` 可附 \`aliases\`）或踩坑经验（\`lesson:<名称>\` 可附 \`tags\` / \`triggers\`）。
   - 跳过一次性琐碎问答、过程性命令回显、已存在于画像/实体/待审提案或冷却期已驳回的内容；无值得记录项时直接返回 {"proposals": []}。
3. **未闭环承诺捕获（可选 \`"commitments"\`）**：
   - 如用户在对话中明确承诺稍后处理（如“周末看一下”“周三前回复”“晚点补测试”）或确认某项旧承诺已做完，可附 \`"commitments"\`（\`op: "open"\` 或 \`"close"\`）。

严格输出合法 JSON：
{
  "proposals": [
    {
      "kind": "correction" | "dream",
      "target": "profile" | "entity:<名称>" | "lesson:<名称>",
      "op": "add",
      "section": "PROFILE 分节名（如 长期规矩与边界 / 沟通与工作偏好 / 基本信息）",
      "content": "简洁客观的长期记忆或纠偏规则",
      "reason": "简短依据",
      "evidenceAnchor": "chat://YYYY-MM-DD#session#seq（correction 时必填真实用户锚点）",
      "aliases": ["可选实体别名"],
      "tags": ["可选标签"],
      "triggers": ["可选触发关键词"]
    }
  ],
  "commitments": []
}`

function metaKey(scope) {
  return `dream:${scope}`
}

function sourceAuthorityRank(entry) {
  if (entry.pinned) return 100
  if (entry.source === 'manual' || entry.source === 'onboarding') return 80
  if (typeof entry.source === 'string' && entry.source.startsWith('chat://')) return 60
  if (entry.source === 'explicit') return 50
  if (entry.source === 'correction') return 40
  return 10
}

function isHighAuthorityProfileEntry(entry, store) {
  if (!entry) return false
  if (entry.pinned) return true
  if (entry.source === 'manual' || entry.source === 'onboarding') return true
  if (typeof entry.source === 'string' && entry.source.startsWith('chat://')) {
    const msg = store?.getMessageByAnchor?.(entry.source)
    return Boolean(msg && (msg.role === 'user' || msg.role === 'card'))
  }
  return entry.source === 'explicit'
}

function parseDreamEnvelope(rawText) {
  let cleaned = String(rawText ?? '').trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned)
  if (fenced) cleaned = fenced[1].trim()
  const parsed = JSON.parse(cleaned)
  if (Array.isArray(parsed)) {
    return { proposals: parsed, commitments: [], goalDrift: null }
  }
  return {
    proposals: Array.isArray(parsed?.proposals) ? parsed.proposals : [],
    commitments: Array.isArray(parsed?.commitments) ? parsed.commitments : [],
    goalDrift: parsed?.goalDrift && typeof parsed.goalDrift === 'object' && !Array.isArray(parsed.goalDrift)
      ? parsed.goalDrift
      : null,
  }
}

export function createDreamApi({
  ctx,
  config,
  store,
  profileApi,
  journalApi,
  bufferApi,
  entityApi,
  lessonApi,
  historyApi,
  commitmentsApi,
  contextApi,
  clock = { now: () => Date.now() },
  warn = () => {},
}) {
  let inFlight = false

  function currentLogicalDate() {
    return logicalDateOf(clock.now(), {
      timeZone: config.timeZone,
      dayStartHour: config.dayStartHour,
    })
  }

  function listNewJournalsSince(meta, todayDate) {
    const dates = journalApi.listJournalDates(config.home).filter(d => d < todayDate)
    const watermarkDate = meta?.lastProcessedJournalDate
    if (!watermarkDate) return dates
    return dates.filter(d => d > watermarkDate)
  }

  function shouldRunDream({ scope = 'default', isIdle = false } = {}) {
    if (config.dream?.enabled === false) return false
    if (!isIdle) return false
    const todayDate = currentLogicalDate()
    const meta = store.getMeta(metaKey(scope))
    const intervalHours = config.dream?.intervalHours ?? 0
    if (intervalHours > 0) {
      if (meta?.lastSuccessAt != null) {
        const elapsedHours = (clock.now() - meta.lastSuccessAt) / 3_600_000
        if (elapsedHours < intervalHours) return false
      }
    } else {
      const dayGap = meta?.lastLogicalDate ? daysBetweenLogicalDates(meta.lastLogicalDate, todayDate) : null
      if (dayGap !== null) {
        if (dayGap < config.dream.intervalDays) return false
      } else if (meta?.lastSuccessAt != null) {
        const elapsedDays = (clock.now() - meta.lastSuccessAt) / 86_400_000
        if (elapsedDays < config.dream.intervalDays) return false
      }
    }
    const newJournals = listNewJournalsSince(meta, todayDate)
    return newJournals.length >= config.dream.minNewJournals
  }

  async function acquireFileLock() {
    const lockPath = join(config.home, LOCK_FILENAME)
    await mkdir(config.home, { recursive: true })
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await open(lockPath, 'wx')
        await handle.writeFile(JSON.stringify({ pid: process.pid, at: clock.now() }), 'utf8')
        return async () => {
          try { await handle.close() } catch {}
          try { rmSync(lockPath, { force: true }) } catch {}
        }
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        let stale = false
        try {
          const st = statSync(lockPath)
          if (Date.now() - st.mtimeMs > STALE_LOCK_MS) stale = true
        } catch {
          stale = true
        }
        if (stale && attempt === 0) {
          try { rmSync(lockPath, { force: true }) } catch {}
          continue
        }
        return null
      }
    }
    return null
  }

  function collectCardDuplicates({ cards, getItems, makeTarget, makeDreamKey, makeContent, makeReason, checkExpires, todayDate, maxTokens }) {
    const candidates = []
    const oversized = []
    for (const card of cards) {
      const items = getItems(card).filter(item => !item?.rawOnly)
      if (items.length > 25 || estimateTokens(card.raw) > maxTokens) {
        oversized.push(card.slug)
      }

      if (checkExpires) {
        for (const item of items) {
          if (item.pinned || !item.id) continue
          if (item.expires && /^\d{4}-\d{2}-\d{2}$/.test(item.expires) && item.expires <= todayDate) {
            candidates.push({
              channel: 'rule',
              target: makeTarget(card),
              op: 'retire',
              targetId: item.id,
              content: `[避坑到期淘汰 ${card.name}/${item.id}] 条目已过有效期 (${item.expires})：${item.content}`,
              reason: `expired in lesson ${card.slug} on ${item.expires}`,
              dreamKey: makeDreamKey(card, item),
              conflict: false,
            })
          }
        }
      }

      const seen = new Map()
      for (const item of items) {
        const hash = normalizeContentForHash(item.content)
        if (!hash) continue
        const existing = seen.get(hash)
        if (!existing) {
          seen.set(hash, item)
          continue
        }
        const toRetire = sourceAuthorityRank(item) <= sourceAuthorityRank(existing) ? item : existing
        const kept = toRetire === item ? existing : item
        seen.set(hash, kept)
        if (!toRetire.pinned && toRetire.id) {
          candidates.push({
            channel: 'rule',
            target: makeTarget(card),
            op: 'retire',
            targetId: toRetire.id,
            content: makeContent(card, toRetire, kept),
            reason: makeReason(card),
            dreamKey: makeDreamKey(card, toRetire),
            conflict: false,
          })
        }
      }
    }
    return { candidates, oversized }
  }

  function collectRuleProposals({ todayDate, profileEntries, entities, lessons, budgetRatio }) {
    const candidates = []

    // 1. Expired phase facts in PROFILE.md (never touch pinned)
    for (const entry of profileEntries) {
      if (entry.pinned) continue
      if (entry.expires && /^\d{4}-\d{2}-\d{2}$/.test(entry.expires) && entry.expires <= todayDate) {
        candidates.push({
          channel: 'rule',
          target: 'profile',
          op: 'retire',
          targetId: entry.id,
          section: entry.section,
          content: `[到期淘汰 ${entry.id}] 条目已过有效期 (${entry.expires})：${entry.content}`,
          reason: `expired on ${entry.expires}`,
          dreamKey: `profile:retire:${entry.id}`,
          conflict: false,
        })
      }
    }

    // 2. Exact normalized duplicates in PROFILE.md (keep highest-authority / earlier entry)
    const seenProfile = new Map()
    for (const entry of profileEntries) {
      const hash = normalizeContentForHash(entry.content)
      if (!hash) continue
      const existing = seenProfile.get(hash)
      if (!existing) {
        seenProfile.set(hash, entry)
        continue
      }
      const existingRank = sourceAuthorityRank(existing)
      const entryRank = sourceAuthorityRank(entry)
      const toRetire = entryRank <= existingRank ? entry : existing
      const kept = toRetire === entry ? existing : entry
      seenProfile.set(hash, kept)

      if (!toRetire.pinned && toRetire.id) {
        candidates.push({
          channel: 'rule',
          target: 'profile',
          op: 'retire',
          targetId: toRetire.id,
          section: toRetire.section,
          content: `[去重淘汰 ${toRetire.id}] 与现有画像条目 ${kept.id || ''} 内容重复：${toRetire.content}`,
          reason: `duplicate of ${kept.id || 'existing entry'}`,
          dreamKey: `profile:retire:${toRetire.id}`,
          conflict: false,
        })
      }
    }

    // 3. Exact duplicate facts within each entity card + diagnostics
    const entityRes = collectCardDuplicates({
      cards: entities,
      getItems: ent => ent.facts ?? [],
      makeTarget: ent => `entity:${ent.name}`,
      makeDreamKey: (ent, item) => `entity:${ent.slug}:retire:${item.id}`,
      makeContent: (ent, toRetire, kept) => `[实体去重 ${ent.name}/${toRetire.id}] 与事实 ${kept.id || ''} 重复：${toRetire.content}`,
      makeReason: ent => `duplicate fact in entity ${ent.slug}`,
      checkExpires: false,
      todayDate,
      maxTokens: config.sections.entities.maxTokens,
    })
    candidates.push(...entityRes.candidates)

    // 4. Expired & exact duplicate entries within each lesson card + diagnostics
    const lessonRes = collectCardDuplicates({
      cards: lessons,
      getItems: lesson => lesson.entries ?? [],
      makeTarget: lesson => `lesson:${lesson.name}`,
      makeDreamKey: (lesson, item) => `lesson:${lesson.slug}:retire:${item.id}`,
      makeContent: (lesson, toRetire, kept) => `[避坑去重 ${lesson.name}/${toRetire.id}] 与条目 ${kept.id || ''} 重复：${toRetire.content}`,
      makeReason: lesson => `duplicate entry in lesson ${lesson.slug}`,
      checkExpires: true,
      todayDate,
      maxTokens: config.sections.lessons?.maxTokens ?? 1500,
    })
    candidates.push(...lessonRes.candidates)

    return {
      candidates,
      diagnostics: {
        budgetPressure: budgetRatio >= 0.85,
        budgetRatio,
        oversizedEntities: entityRes.oversized,
        oversizedLessons: lessonRes.oversized,
      },
    }
  }

  function shouldRunMicroDream({ scope = 'default' } = {}) {
    if (config.dream?.enabled === false) return false
    if (config.dream?.useLlm === false) return false
    if (config.dream?.micro?.enabled !== true) return false
    if (typeof store.countMessagesAfterId !== 'function') return false

    const todayDate = currentLogicalDate()
    const meta = store.getMeta(microMetaKey(scope))
    const intervalHours = config.dream?.micro?.intervalHours ?? 1
    if (meta?.lastSuccessAt != null) {
      const elapsedHours = (clock.now() - meta.lastSuccessAt) / 3_600_000
      if (elapsedHours < intervalHours) return false
    }

    const afterId = meta?.lastLogicalDate === todayDate ? (meta.lastProcessedMessageId ?? 0) : 0
    const { total, userCount } = store.countMessagesAfterId(todayDate, afterId, { scope })
    const minNew = config.dream?.micro?.minNewMessages ?? 4
    return total >= minNew && userCount >= 1
  }

  function buildBufferContext(allBufferItems) {
    const nowMs = clock.now()
    const cooldownMs = (config.dream?.rejectCooldownDays ?? 30) * 86_400_000
    const openDreamItems = allBufferItems.filter(
      item => (item.source_type === 'dream' || item.source_type === 'correction')
        && (item.status === 'pending' || item.status === 'approved'),
    )
    const rejectedDreamItems = allBufferItems.filter(
      item => (item.source_type === 'dream' || item.source_type === 'correction')
        && item.status === 'rejected',
    )
    const activeRejectedDreamItems = rejectedDreamItems.filter((item) => {
      const rejectedAt = Date.parse(item.updated_at || item.created_at || '')
      return Number.isFinite(rejectedAt) && (nowMs - rejectedAt < cooldownMs)
    })
    return { nowMs, cooldownMs, openDreamItems, rejectedDreamItems, activeRejectedDreamItems }
  }

  function buildSharedPromptSections({ entities, lessons, openDreamItems, activeRejectedDreamItems, includeLessons = true }) {
    const entitiesPromptSection = entities.length > 0
      ? [
        '',
        '## 当前实体档案卡摘要（entities/）',
        entities.slice(0, 40).map((e) => {
          const facts = (e.facts ?? []).filter(f => !f?.rawOnly).slice(0, 10)
          const factSummary = facts.length > 0
            ? facts.map(f => `[${f.id || 'no-id'}${f.pinned ? ' | pinned' : ''}] ${clipText(f.content, 180)}`).join('；')
            : '（暂无事实）'
          return `- ${e.name}${e.aliases?.length ? `（别名：${e.aliases.join('、')}）` : ''}：${factSummary}`
        }).join('\n'),
      ]
      : []
    const lessonsPromptSection = includeLessons && lessons.length > 0
      ? ['', '## 当前避坑经验卡（lessons/）', lessons.slice(0, 30).map(l => clipText(l.raw, 1200)).join('\n\n')]
      : []
    const openDreamPromptSection = openDreamItems.length > 0
      ? [
        '',
        '## 当前缓冲区待审 Dream 提案（勿重复生成同义建议）',
        openDreamItems.slice(-25).map(item => `- (${item.op} -> ${item.target}${item.supersedes_id ? `:${item.supersedes_id}` : ''}) ${clipText(item.content, 160)}`).join('\n'),
      ]
      : []
    const rejectedDreamPromptSection = activeRejectedDreamItems.length > 0
      ? [
        '',
        '## 冷却期内已驳回提案（用户明确拒绝，勿换词重复提议）',
        activeRejectedDreamItems.slice(-20).map(item => `- (${item.op} -> ${item.target}${item.supersedes_id ? `:${item.supersedes_id}` : ''}) ${clipText(item.content, 140)}${item.last_reason ? `（驳回原因：${clipText(item.last_reason, 60)}）` : ''}`).join('\n'),
      ]
      : []
    return { entitiesPromptSection, lessonsPromptSection, openDreamPromptSection, rejectedDreamPromptSection }
  }

  function normalizeProposalList(rawProposals, { defaultReason = 'dream semantic consolidation', allowCorrectionKind = false } = {}) {
    const cleanTermList = val => (
      Array.isArray(val) ? val.map(x => String(x ?? '').trim()).filter(Boolean) : undefined
    )
    const out = []
    for (const p of rawProposals ?? []) {
      if (!p || typeof p !== 'object') continue
      const aliases = cleanTermList(p.aliases)
      const tags = cleanTermList(p.tags)
      const triggers = cleanTermList(p.triggers)
      const kind = allowCorrectionKind && p.kind === 'correction' ? 'correction' : 'dream'
      out.push({
        channel: 'llm',
        kind,
        target: String(p.target ?? 'profile').trim(),
        op: String(p.op ?? 'add').trim(),
        targetId: typeof p.targetId === 'string' ? p.targetId.trim() : undefined,
        section: typeof p.section === 'string' ? p.section.trim() : '其他长期事实',
        content: String(p.content ?? '').trim(),
        reason: typeof p.reason === 'string' ? p.reason.trim() : defaultReason,
        evidenceAnchor: typeof p.evidenceAnchor === 'string' && p.evidenceAnchor.trim() !== '' ? p.evidenceAnchor.trim() : null,
        conflict: p.conflict === true,
        expires: typeof p.expires === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.expires.trim()) ? p.expires.trim() : undefined,
        ...(aliases?.length ? { aliases } : {}),
        ...(tags?.length ? { tags } : {}),
        ...(triggers?.length ? { triggers } : {}),
      })
    }
    return out
  }

  function applyCommitmentUpdates(rawCommitments, { scope, todayDate, source }) {
    if (!commitmentsApi || config.dream?.trackCommitments === false || !Array.isArray(rawCommitments)) {
      return { opened: [], closed: [] }
    }
    const opened = []
    const closed = []
    for (const c of rawCommitments.slice(0, 10)) {
      if (!c || typeof c !== 'object') continue
      const op = String(c.op ?? 'open').trim().toLowerCase()
      if (op === 'close') {
        const id = typeof c.id === 'string' ? c.id.trim() : ''
        if (id) {
          const res = commitmentsApi.updateCommitmentStatus([id], 'done', { scope, reason: `closed by ${source}` })
          closed.push(...(res.updated ?? []))
        }
        continue
      }
      const res = commitmentsApi.upsertCommitment({
        scope,
        owner: c.owner,
        counterparty: c.counterparty,
        summary: c.summary,
        dueDate: c.dueDate ?? c.due ?? null,
        anchor: c.evidenceAnchor ?? c.anchor ?? null,
        sourceDate: todayDate,
        source,
      })
      if (res.ok && !res.duplicate && res.item) {
        opened.push(res.item)
      }
    }
    return { opened, closed }
  }

  function verifyAndFilterCandidates({
    candidates,
    profileEntries,
    entities,
    lessons,
    openDreamItems,
    rejectedDreamItems,
    nowMs,
    cooldownMs,
  }) {
    const skippedReasons = []
    const verified = []
    const seenKeysThisRun = new Set()

    const existingProfileHashes = new Set(
      profileEntries.map(e => normalizeContentForHash(e.content)).filter(Boolean),
    )
    const findEntityCard = (entName) => {
      const slug = slugifyName(entName, 'ent')
      return entities.find(e => (
        e.name === entName
        || e.slug === entName
        || e.name.toLowerCase() === entName.toLowerCase()
        || e.slug === slug
      ))
    }
    const findLessonCard = (lessonName) => {
      const targetSlug = slugifyName(lessonName, 'les')
      return lessons.find(l => (
        l.name === lessonName
        || l.slug === lessonName
        || l.name.toLowerCase() === lessonName.toLowerCase()
        || l.slug === targetSlug
      ))
    }
    const isValidDreamTarget = (t) => (
      t === 'profile'
      || (t.startsWith('entity:') && t.slice('entity:'.length).trim().length > 0)
      || (t.startsWith('lesson:') && t.slice('lesson:'.length).trim().length > 0)
    )
    const blockReasonForEntry = (entry, candidate, { checkAuthority = true } = {}) => {
      if (!entry) return 'TARGET_NOT_FOUND'
      if (entry.pinned) return 'PINNED_PROTECTED'
      if (checkAuthority && candidate.channel === 'llm' && isHighAuthorityProfileEntry(entry, store) && candidate.conflict !== true) {
        const evMsg = candidate.evidenceAnchor ? store.getMessageByAnchor(candidate.evidenceAnchor) : undefined
        const hasVerifiedHumanEvidence = Boolean(evMsg && (evMsg.role === 'user' || evMsg.role === 'card'))
        if (!hasVerifiedHumanEvidence) return 'AUTHORITY_PROTECTED'
      }
      return null
    }

    for (const candidate of candidates) {
      const { target, op, targetId, content } = candidate
      if (!isValidDreamTarget(target)) {
        skippedReasons.push({ candidate, reason: 'INVALID_TARGET' })
        continue
      }
      if (op !== 'add' && op !== 'replace' && op !== 'retire') {
        skippedReasons.push({ candidate, reason: 'INVALID_OP' })
        continue
      }
      if (!content) {
        skippedReasons.push({ candidate, reason: 'EMPTY_CONTENT' })
        continue
      }
      if (detectSecret(content).detected) {
        skippedReasons.push({ candidate, reason: 'SECRET_DETECTED' })
        continue
      }
      if (config?.guard?.blockPromptInjection !== false && detectPromptInjection(content).detected) {
        skippedReasons.push({ candidate, reason: 'INJECTION_DETECTED' })
        continue
      }

      if (op === 'add') {
        const normHash = normalizeContentForHash(content)
        if (normHash) {
          if (target === 'profile' && existingProfileHashes.has(normHash)) {
            skippedReasons.push({ candidate, reason: 'ALREADY_IN_PROFILE' })
            continue
          }
          if (target.startsWith('entity:')) {
            const ent = findEntityCard(target.slice('entity:'.length).trim())
            if (ent?.facts?.some(f => !f?.rawOnly && normalizeContentForHash(f.content) === normHash)) {
              skippedReasons.push({ candidate, reason: 'ALREADY_IN_ENTITY' })
              continue
            }
          }
          if (target.startsWith('lesson:')) {
            const lesson = findLessonCard(target.slice('lesson:'.length).trim())
            if (lesson?.entries?.some(e => !e?.rawOnly && normalizeContentForHash(e.content) === normHash)) {
              skippedReasons.push({ candidate, reason: 'ALREADY_IN_LESSON' })
              continue
            }
          }
        }
      }

      if (target === 'profile' && (op === 'replace' || op === 'retire')) {
        const entry = profileEntries.find(e => e.id === targetId)
        const block = blockReasonForEntry(entry, candidate, { checkAuthority: true })
        if (block) {
          skippedReasons.push({ candidate, reason: block })
          continue
        }
      }

      if (target.startsWith('entity:') && (op === 'replace' || op === 'retire')) {
        const entName = target.slice('entity:'.length).trim()
        const ent = findEntityCard(entName)
        const fact = ent?.facts?.find(f => f.id === targetId)
        const block = blockReasonForEntry(fact, candidate, { checkAuthority: false })
        if (block) {
          skippedReasons.push({ candidate, reason: block })
          continue
        }
      }

      if (target.startsWith('lesson:') && (op === 'replace' || op === 'retire')) {
        const lesson = findLessonCard(target.slice('lesson:'.length).trim())
        const entry = lesson?.entries?.find(e => !e.rawOnly && e.id === targetId)
        const block = blockReasonForEntry(entry, candidate, { checkAuthority: true })
        if (block) {
          skippedReasons.push({ candidate, reason: block })
          continue
        }
      }

      const dreamKey = candidate.dreamKey
        || (targetId ? `${target}:${op}:${targetId}` : `${target}:${op}:${computeContentHash(content)}`)

      if (seenKeysThisRun.has(dreamKey)) {
        skippedReasons.push({ candidate, reason: 'DUPLICATE_IN_RUN' })
        continue
      }

      const alreadyOpen = openDreamItems.some(
        item => item.dream_key === dreamKey || (targetId && item.target === target && item.supersedes_id === targetId),
      )
      if (alreadyOpen) {
        skippedReasons.push({ candidate, reason: 'ALREADY_OPEN_IN_BUFFER' })
        continue
      }

      const inCooldown = rejectedDreamItems.some((item) => {
        const sameTarget = item.dream_key === dreamKey || (targetId && item.target === target && item.supersedes_id === targetId)
        if (!sameTarget) return false
        const rejectedAt = Date.parse(item.updated_at || item.created_at || '')
        if (!Number.isFinite(rejectedAt)) return false
        return nowMs - rejectedAt < cooldownMs
      })
      if (inCooldown) {
        skippedReasons.push({ candidate, reason: 'REJECT_COOLDOWN' })
        continue
      }

      seenKeysThisRun.add(dreamKey)
      verified.push({ ...candidate, dreamKey })
    }

    const nonPinnedCount = profileEntries.filter(e => !e.pinned).length
    const maxProfileProposals = nonPinnedCount === 0
      ? 0
      : Math.max(1, Math.floor(nonPinnedCount * (config.dream?.maxChangeRatio ?? 0.2)))
    const maxProfileAdds = Number.isInteger(config.dream?.maxAddPerRun) && config.dream.maxAddPerRun >= 0
      ? config.dream.maxAddPerRun
      : 5

    let profileMutationCount = 0
    let profileAddCount = 0
    const accepted = []
    for (const proposal of verified) {
      if (proposal.target === 'profile') {
        if (proposal.op === 'add') {
          if (profileAddCount >= maxProfileAdds) {
            skippedReasons.push({ candidate: proposal, reason: 'ADD_CAP_REACHED' })
            continue
          }
          profileAddCount += 1
        } else {
          if (profileMutationCount >= maxProfileProposals) {
            skippedReasons.push({ candidate: proposal, reason: 'RATIO_CAP_REACHED' })
            continue
          }
          profileMutationCount += 1
        }
      }
      accepted.push(proposal)
    }

    return { accepted, skippedReasons, nonPinnedCount, maxProfileProposals, maxProfileAdds }
  }

  async function writeAcceptedProposals(accepted, { todayDate, scope, isMicro = false }) {
    const written = []
    const semanticObserverEnabled = config.correction?.semanticObserver !== false
    for (const p of accepted) {
      let sourceType = 'dream'
      let producer = p.channel === 'rule' ? 'dream-rule' : (isMicro ? 'micro-dream' : 'dream-llm')
      if (isMicro && p.kind === 'correction' && semanticObserverEnabled) {
        const evMsg = p.evidenceAnchor ? store.getMessageByAnchor(p.evidenceAnchor) : undefined
        if (evMsg && (evMsg.role === 'user' || evMsg.role === 'card')) {
          sourceType = 'correction'
          producer = 'micro-dream-correction'
        }
      }
      const created = await bufferApi.appendCreate({
        logicalDate: todayDate,
        scope,
        sourceType,
        target: p.target,
        op: p.op,
        section: p.section || '其他长期事实',
        content: p.content,
        supersedesId: p.targetId ?? null,
        anchor: p.evidenceAnchor ?? null,
        pinned: false,
        ...(p.aliases?.length ? { aliases: p.aliases } : {}),
        ...(p.tags?.length ? { tags: p.tags } : {}),
        ...(p.triggers?.length ? { triggers: p.triggers } : {}),
        ...(p.expires ? { expires: p.expires } : {}),
        dreamKey: p.dreamKey,
        reason: p.reason,
        conflict: p.conflict === true,
        producer,
      })
      if (!created.duplicate) {
        const verifiedAnchor = typeof p.evidenceAnchor === 'string' && p.evidenceAnchor.trim() !== ''
          ? (store.getMessageByAnchor?.(p.evidenceAnchor.trim()) ? p.evidenceAnchor.trim() : '')
          : ''
        const canAutoCommitCard = Boolean(
          config.dream?.autoCommitCards !== false
          && p.op === 'add'
          && p.conflict !== true
          && verifiedAnchor !== ''
          && (
            (p.target.startsWith('entity:') && entityApi)
            || (p.target.startsWith('lesson:') && lessonApi)
          ),
        )
        if (canAutoCommitCard) {
          let commitRes = null
          try {
            if (p.target.startsWith('entity:')) {
              commitRes = await entityApi.upsertEntity(config.home, {
                name: p.target.slice('entity:'.length).trim(),
                aliases: p.aliases,
                op: 'add',
                content: p.content,
                added: todayDate,
                source: verifiedAnchor,
                pinned: false,
                allowPinned: false,
                blockPromptInjection: config.guard?.blockPromptInjection !== false,
              })
            } else {
              commitRes = await lessonApi.upsertLesson(config.home, {
                name: p.target.slice('lesson:'.length).trim(),
                tags: p.tags,
                triggers: p.triggers,
                op: 'add',
                content: p.content,
                expires: p.expires,
                added: todayDate,
                source: verifiedAnchor,
                pinned: false,
                allowPinned: false,
                blockPromptInjection: config.guard?.blockPromptInjection !== false,
              })
            }
          } catch (error) {
            warn('dsh-memory: dream auto-card commit failed for %s: %s', p.target, error?.message ?? error)
          }

          if (commitRes?.ok === true) {
            const commitReason = p.target.startsWith('entity:')
              ? `auto-committed to entities/${commitRes.slug}.md (${commitRes.factId ?? 'card'})`
              : `auto-committed to lessons/${commitRes.slug}.md (${commitRes.entryId ?? 'card'})`
            if (typeof bufferApi.appendStatus === 'function') {
              await bufferApi.appendStatus({
                id: created.id,
                logicalDate: todayDate,
                status: 'committed',
                by: 'dream-auto-card',
                reason: commitReason,
              })
            } else if (typeof bufferApi.updateStatuses === 'function') {
              await bufferApi.updateStatuses([created.id], 'committed', { by: 'dream-auto-card', reason: commitReason })
            }
            written.push({
              ...created,
              status: 'committed',
              autoCommitted: true,
              cardResult: commitRes,
              resolvedSourceType: sourceType,
              resolvedProducer: producer,
            })
            continue
          }
        }
        written.push({ ...created, resolvedSourceType: sourceType, resolvedProducer: producer })
      }
    }
    return written
  }

  async function runMicroDream({
    scope = 'default',
    dryRun = false,
    signal,
  } = {}) {
    if (inFlight) {
      return { ok: false, skipped: true, mode: 'micro', reason: 'DREAM_LOCKED' }
    }
    inFlight = true
    const releaseLock = await acquireFileLock()
    if (!releaseLock) {
      inFlight = false
      return { ok: false, skipped: true, mode: 'micro', reason: 'DREAM_LOCKED' }
    }

    try {
      const todayDate = currentLogicalDate()
      if (typeof store.listMessagesAfterId !== 'function') {
        return { ok: true, skipped: true, mode: 'micro', reason: 'STORE_UNSUPPORTED', todayDate }
      }
      const meta = store.getMeta(microMetaKey(scope))
      const afterId = meta?.lastLogicalDate === todayDate ? (meta.lastProcessedMessageId ?? 0) : 0
      const maxMessagesPerRun = config.dream?.micro?.maxMessagesPerRun ?? 40
      const newMessages = store.listMessagesAfterId(todayDate, afterId, { scope, limit: maxMessagesPerRun })
      const hasHumanMessage = newMessages.some(m => m.role === 'user' || m.role === 'card')
      if (newMessages.length === 0 || !hasHumanMessage) {
        return { ok: true, skipped: true, mode: 'micro', reason: 'NO_NEW_MESSAGES', todayDate }
      }

      const selection = resolveModelSelection(ctx, config, 'dream')
      if (!selection) {
        return {
          ok: true,
          skipped: true,
          mode: 'micro',
          reason: 'NO_MODEL',
          llmStatus: 'skipped_no_model',
          todayDate,
        }
      }

      const profileRaw = profileApi.readProfile(config.home)
      const profileEntries = profileApi.parseProfileEntries(profileRaw)
      const entities = entityApi ? entityApi.listEntities(config.home) : []
      const lessons = lessonApi ? lessonApi.listLessons(config.home) : []
      const allBufferItems = bufferApi.listItems({ scope })
      const { nowMs, cooldownMs, openDreamItems, rejectedDreamItems, activeRejectedDreamItems } = buildBufferContext(allBufferItems)
      const { entitiesPromptSection, openDreamPromptSection, rejectedDreamPromptSection } = buildSharedPromptSections({
        entities,
        lessons,
        openDreamItems,
        activeRejectedDreamItems,
        includeLessons: false,
      })

      const semanticObserver = config.correction?.semanticObserver !== false
      const trackCommitments = Boolean(commitmentsApi && config.dream?.trackCommitments !== false)
      const openCommitments = trackCommitments
        ? commitmentsApi.listCommitments({ scope, statuses: ['open'], todayDate }).slice(0, 15)
        : []
      const commitmentsPromptSection = openCommitments.length > 0
        ? [
          '',
          '## 当前未闭环承诺（如本批对话已明确完成/取消请返回 op: "close"，勿重复新增）',
          openCommitments.map(c => `- [${c.id}] (${c.owner}${c.dueDate ? `, due=${c.dueDate}` : ''}) ${c.summary}`).join('\n'),
        ]
        : []
      const instructionsBlock = config.dream?.instructions
        ? `\n用户定制关注重点（dream.instructions）：\n${config.dream.instructions}\n`
        : ''
      const messagesBlock = newMessages
        .map(m => `- [${m.anchor}] (${m.role}) ${clipText(m.text, 500)}`)
        .join('\n')

      const prompt = [
        `当前逻辑日期：${todayDate}`,
        `语义纠偏观察者：${semanticObserver ? '已启用' : '已关闭（仅提纯普通 Dream 提案）'}`,
        instructionsBlock,
        '## 当前核心画像 PROFILE.md',
        profileRaw || '（空）',
        ...entitiesPromptSection,
        ...openDreamPromptSection,
        ...rejectedDreamPromptSection,
        ...commitmentsPromptSection,
        '',
        '## 今日新增对话增量（按时间顺序）',
        messagesBlock,
      ].join('\n')

      let llmStatus = 'skipped'
      let llmError = null
      let degraded = false
      let llmCandidates = []
      let parsedCommitments = []

      try {
        const rawLlm = await callLlmOneShot(ctx, {
          ...selection,
          system: MICRO_DREAM_SYSTEM_PROMPT,
          prompt,
          signal,
        })
        const env = parseDreamEnvelope(rawLlm)
        llmCandidates = normalizeProposalList(env.proposals, {
          defaultReason: 'micro-dream intraday consolidation',
          allowCorrectionKind: semanticObserver,
        })
        parsedCommitments = env.commitments
        llmStatus = 'ok'
      } catch (error) {
        llmStatus = 'failed'
        degraded = true
        llmError = error?.message ?? String(error)
        warn('dsh-memory: micro-dream LLM pass failed (watermark held): %s', llmError)
      }

      const { accepted, skippedReasons, nonPinnedCount, maxProfileProposals, maxProfileAdds } = verifyAndFilterCandidates({
        candidates: llmCandidates,
        profileEntries,
        entities,
        lessons,
        openDreamItems,
        rejectedDreamItems,
        nowMs,
        cooldownMs,
      })

      const writtenProposals = dryRun
        ? []
        : await writeAcceptedProposals(accepted, { todayDate, scope, isMicro: true })
      const commitmentUpdates = !dryRun && llmStatus === 'ok'
        ? applyCommitmentUpdates(parsedCommitments, { scope, todayDate, source: 'micro-dream' })
        : { opened: [], closed: [] }

      const maxProcessedId = newMessages.reduce((maxId, m) => (Number(m.id) > maxId ? Number(m.id) : maxId), afterId)
      if (!dryRun && llmStatus === 'ok') {
        store.setMeta(
          microMetaKey(scope),
          {
            lastSuccessAt: nowMs,
            lastLogicalDate: todayDate,
            lastProcessedMessageId: maxProcessedId,
            totalRuns: (meta?.totalRuns ?? 0) + 1,
            lastProposalCount: writtenProposals.length,
          },
          nowMs,
        )
      }

      return {
        ok: true,
        skipped: false,
        mode: 'micro',
        dryRun,
        scope,
        todayDate,
        llmStatus,
        degraded,
        ...(llmError ? { llmError } : {}),
        newMessagesCount: newMessages.length,
        maxMessagesPerRun,
        lastProcessedMessageId: !dryRun && llmStatus === 'ok' ? maxProcessedId : afterId,
        nonPinnedCount,
        maxProfileProposals,
        maxProfileAdds,
        proposals: accepted,
        writtenProposals,
        autoCommittedCount: writtenProposals.filter(p => p.autoCommitted).length,
        commitments: commitmentUpdates,
        skippedReasons,
      }
    } finally {
      inFlight = false
      await releaseLock()
    }
  }
  async function runDream({
    scope = 'default',
    dryRun = false,
    useLlm,
    force = false,
    signal,
  } = {}) {
    if (inFlight) {
      return { ok: false, skipped: true, reason: 'DREAM_LOCKED' }
    }
    inFlight = true
    const releaseLock = await acquireFileLock()
    if (!releaseLock) {
      inFlight = false
      return { ok: false, skipped: true, reason: 'DREAM_LOCKED' }
    }

    try {
      const todayDate = currentLogicalDate()
      const meta = store.getMeta(metaKey(scope))

      // Stage 1: Orient
      const profileRaw = profileApi.readProfile(config.home)
      const profileEntries = profileApi.parseProfileEntries(profileRaw)
      const retiredRecords = profileApi.readRetiredRecords(config.home)
      const entities = entityApi ? entityApi.listEntities(config.home) : []
      const lessons = lessonApi ? lessonApi.listLessons(config.home) : []
      const allJournalDates = journalApi.listJournalDates(config.home).filter(d => d < todayDate)
      const newJournals = listNewJournalsSince(meta, todayDate)
      const allBufferItems = bufferApi.listItems({ scope })

      // Stage 2: Gather
      const { nowMs, cooldownMs, openDreamItems, rejectedDreamItems, activeRejectedDreamItems } = buildBufferContext(allBufferItems)

      const profileTokens = estimateTokens(profileRaw)
      const maxProfileTokens = config.sections.profile.maxTokens
      const budgetRatio = maxProfileTokens > 0 ? profileTokens / maxProfileTokens : 0
      const maxJournalsPerRun = config.dream?.maxJournalsPerRun ?? 7
      const maxJournalChars = config.dream?.maxJournalChars ?? 8000
      const recentJournalDates = (newJournals.length > 0 ? newJournals : allJournalDates).slice(-maxJournalsPerRun)
      const recentJournalsText = recentJournalDates
        .map(d => `### ${d}\n${condenseJournalForDream(journalApi.readJournal(config.home, d), maxJournalChars)}`)
        .join('\n\n')
      const recentCorrections = allBufferItems.filter(
        item => item.source_type === 'correction' && (item.status === 'pending' || item.status === 'approved' || item.status === 'committed'),
      )

      const builtMonths = new Set((historyApi?.listHistoryMonths?.() ?? []).map(m => m.month))
      const missingHistoryMonths = [...new Set(allJournalDates.map(d => d.slice(0, 7)))]
        .filter(month => !builtMonths.has(month))
        .sort()

      // Stage 3: Consolidate (Rule + optional LLM)
      const { candidates: ruleCandidates, diagnostics } = collectRuleProposals({
        todayDate,
        profileEntries,
        entities,
        lessons,
        budgetRatio,
      })

      let llmStatus = 'skipped'
      let llmError = null
      let degraded = false
      const llmCandidates = []
      let parsedCommitments = []
      let parsedGoalDrift = null

      const trackCommitments = Boolean(commitmentsApi && config.dream?.trackCommitments !== false)
      const driftAuditInterval = config.dream?.goalDriftAuditDays ?? 7
      const lastDriftAudit = commitmentsApi?.getLatestGoalDriftAudit?.({ scope, todayDate, maxAgeDays: 0 })
      const daysSinceDrift = lastDriftAudit?.auditDate ? daysBetweenLogicalDates(lastDriftAudit.auditDate, todayDate) : null
      const shouldAuditGoalDrift = Boolean(
        commitmentsApi
        && driftAuditInterval > 0
        && profileEntries.length > 0
        && recentJournalDates.length >= 2
        && (force || daysSinceDrift === null || daysSinceDrift >= driftAuditInterval),
      )

      const effectiveUseLlm = useLlm !== undefined ? useLlm === true : config.dream?.useLlm === true
      const shouldInvokeLlm = effectiveUseLlm && (
        newJournals.length > 0
        || ((dryRun || force) && allJournalDates.length > 0)
        || recentCorrections.length > 0
        || (diagnostics.budgetPressure && (profileEntries.length > 0 || lessons.length > 0))
      )

      if (shouldInvokeLlm) {
        const selection = resolveModelSelection(ctx, config, 'dream')
        if (!selection) {
          llmStatus = 'skipped_no_model'
        } else {
          try {
            const instructionsBlock = config.dream?.instructions
              ? `\n用户定制整理目标（dream.instructions）：\n${config.dream.instructions}\n`
              : ''
            const openCommitments = trackCommitments
              ? commitmentsApi.listCommitments({ scope, statuses: ['open'], todayDate }).slice(0, 20)
              : []
            const commitmentsPromptSection = trackCommitments
              ? [
                '',
                '## 当前未闭环承诺（承诺雷达：请提取新承诺并用 op: "close" 关闭已在后续日报中兑现/取消的条目）',
                openCommitments.length > 0
                  ? openCommitments.map(c => `- [${c.id}] (${c.owner}${c.dueDate ? `, due=${c.dueDate}` : ''}) ${c.summary}`).join('\n')
                  : '（当前无未闭环承诺）',
              ]
              : []
            const goalDriftPromptSection = shouldAuditGoalDrift
              ? [
                '',
                `## 本次需执行周期目标偏航审计（过去 ${recentJournalDates.length} 篇日报 vs PROFILE.md）`,
                '请客观对比用户近期真实投入方向与 PROFILE.md 长期目标/边界，并在 JSON 中返回 `"goalDrift": {"driftDetected": boolean, "coreGoals": [...], "actualFocus": [...], "summary": "...", "recommendation": "..."}`。无明显偏航则设置 `"driftDetected": false`。',
              ]
              : []
            const diskRealityPromptSection = [
              '',
              '## 当前磁盘现状核验事实（严禁继续沿用已被推翻的“缺失/为 0”旧账）',
              `- 磁盘已有历史日报共 ${allJournalDates.length} 篇：${allJournalDates.join(', ') || '（无）'}`,
              `- 当前实体卡：${entities.length} 张；当前教训卡：${lessons.length} 张`,
            ]
            const {
              entitiesPromptSection,
              lessonsPromptSection,
              openDreamPromptSection,
              rejectedDreamPromptSection,
            } = buildSharedPromptSections({
              entities,
              lessons,
              openDreamItems,
              activeRejectedDreamItems,
              includeLessons: true,
            })
            const prompt = [
              `当前逻辑日期：${todayDate}`,
              `当前 PROFILE.md 占用：${profileTokens}/${maxProfileTokens} tokens（${Math.round(budgetRatio * 100)}%，预算压力=${diagnostics.budgetPressure}）`,
              `最近已退休条目数：${retiredRecords.length}`,
              instructionsBlock,
              ...diskRealityPromptSection,
              '## 当前核心画像 PROFILE.md',
              profileRaw || '（空）',
              ...entitiesPromptSection,
              ...lessonsPromptSection,
              ...openDreamPromptSection,
              ...rejectedDreamPromptSection,
              ...commitmentsPromptSection,
              ...goalDriftPromptSection,
              '',
              '## 近期不可变日报摘录',
              recentJournalsText || '（无新增日报）',
              '',
              '## 近期纠偏记录',
              recentCorrections.slice(-15).map(c => `- [${c.logical_date}] (${c.status}) ${c.content}${c.anchor ? ` [${c.anchor}]` : ''}`).join('\n') || '（无）',
            ].join('\n')

            const rawLlm = await callLlmOneShot(ctx, {
              ...selection,
              system: DREAM_SYSTEM_PROMPT,
              prompt,
              signal,
            })
            const env = parseDreamEnvelope(rawLlm)
            llmCandidates.push(...normalizeProposalList(env.proposals))
            parsedCommitments = env.commitments
            parsedGoalDrift = env.goalDrift
            llmStatus = 'ok'
          } catch (error) {
            llmStatus = 'failed'
            degraded = true
            llmError = error?.message ?? String(error)
            warn('dsh-memory: dream LLM pass failed (watermark held): %s', llmError)
          }
        }
      }

      const { accepted, skippedReasons, nonPinnedCount, maxProfileProposals, maxProfileAdds } = verifyAndFilterCandidates({
        candidates: [...ruleCandidates, ...llmCandidates],
        profileEntries,
        entities,
        lessons,
        openDreamItems,
        rejectedDreamItems,
        nowMs,
        cooldownMs,
      })

      const writtenProposals = dryRun
        ? []
        : await writeAcceptedProposals(accepted, { todayDate, scope, isMicro: false })

      const commitmentUpdates = !dryRun && llmStatus === 'ok'
        ? applyCommitmentUpdates(parsedCommitments, { scope, todayDate, source: 'dream' })
        : { opened: [], closed: [] }

      let savedGoalDrift = null
      if (!dryRun && llmStatus === 'ok' && shouldAuditGoalDrift && parsedGoalDrift && commitmentsApi) {
        savedGoalDrift = commitmentsApi.saveGoalDriftAudit({
          scope,
          auditDate: todayDate,
          windowDays: Math.max(driftAuditInterval, recentJournalDates.length),
          coreGoals: parsedGoalDrift.coreGoals,
          actualFocus: parsedGoalDrift.actualFocus,
          driftDetected: parsedGoalDrift.driftDetected === true,
          summary: parsedGoalDrift.summary,
          recommendation: parsedGoalDrift.recommendation,
          evidenceDates: recentJournalDates,
        })
      }

      if (!dryRun) {

        // Stage 4: Prune — immediately rebuild missing or stale history index months
        const staleMonths = historyApi?.findStaleHistoryMonths ? historyApi.findStaleHistoryMonths() : []
        const rebuildMonths = [...new Set([...missingHistoryMonths, ...staleMonths])].sort()
        let rebuiltAnyHistory = false
        if (
          rebuildMonths.length > 0
          && historyApi
          && config.sections.historyOverview.enabled
          && resolveModelSelection(ctx, config, 'digest')
        ) {
          for (const month of rebuildMonths) {
            try {
              await historyApi.rebuildMonthHistory(month, { signal })
              rebuiltAnyHistory = true
            } catch (histErr) {
              warn('dsh-memory: dream history rebuild failed for %s: %s', month, histErr?.message ?? histErr)
            }
          }
          if (rebuiltAnyHistory) {
            contextApi?.invalidateSnapshots?.()
          }
        }

        // Advance watermark ONLY when LLM channel did not fail
        if (llmStatus !== 'failed') {
          const latestJournal = allJournalDates.at(-1) ?? meta?.lastProcessedJournalDate ?? null
          store.setMeta(
            metaKey(scope),
            {
              lastSuccessAt: clock.now(),
              lastLogicalDate: todayDate,
              lastProcessedJournalDate: latestJournal,
              lastLlmStatus: llmStatus,
              lastNewJournalsCount: newJournals.length,
              totalRuns: (meta?.totalRuns ?? 0) + 1,
              lastProposalCount: writtenProposals.length,
            },
            clock.now(),
          )
        }
      }

      return {
        ok: true,
        skipped: false,
        dryRun,
        scope,
        todayDate,
        llmStatus,
        degraded,
        ...(llmError ? { llmError } : {}),
        newJournalsCount: newJournals.length,
        maxJournalChars,
        maxJournalsPerRun,
        schedule: {
          intervalHours: config.dream?.intervalHours ?? 0,
          intervalDays: config.dream?.intervalDays ?? 1,
          minNewJournals: config.dream?.minNewJournals ?? 1,
        },
        nonPinnedCount,
        maxProfileProposals,
        maxProfileAdds,
        proposals: accepted,
        writtenProposals,
        autoCommittedCount: writtenProposals.filter(p => p.autoCommitted).length,
        commitments: commitmentUpdates,
        goalDrift: savedGoalDrift ?? (parsedGoalDrift && shouldAuditGoalDrift ? parsedGoalDrift : null),
        skippedReasons,
        diagnostics: {
          ...diagnostics,
          missingHistoryMonths,
        },
      }
    } finally {
      inFlight = false
      await releaseLock()
    }
  }

  return {
    shouldRunDream,
    runDream,
    getWatermark: (scope = 'default') => store.getMeta(metaKey(scope)),
    shouldRunMicroDream,
    runMicroDream,
    getMicroWatermark: (scope = 'default') => store.getMeta(microMetaKey(scope)),
  }
}
