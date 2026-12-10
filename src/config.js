import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'

export const VALID_MEMORY_MODES = new Set(['full', 'read-only', 'off'])
export const VALID_SCENE_MODES = new Set(['work', 'chat'])
export const VALID_TOOL_PROFILES = new Set(['compact', 'full'])
export const VALID_SUBAGENT_POLICIES = new Set(['user-only', 'ignore', 'all'])

const VOLATILE_WRITE_SYM = Symbol.for('cosmokit.volatile.write')

export const Config = z.object({
  home: z.string().description('记忆数据根目录（留空默认使用 $DSH_HOME/daily-memory）'),
  timeZone: z.string().description('逻辑日与日报日期时区（留空使用本机系统时区）'),
  rolloverCheckIntervalMs: z.number().step(1000).min(0).default(60_000).description('后台空闲切日巡检周期（毫秒）'),
  defaultMode: z.union([
    z.const('full').description('全读写模式'),
    z.const('read-only').description('只读模式（不写入新记忆）'),
    z.const('off').description('完全关闭（无痕模式）'),
  ]).default('full').volatile().description('新会话默认记忆模式'),
  defaultScene: z.union([
    z.const('work').description('工作模式（注入日报与工作实体/避坑增量）'),
    z.const('chat').description('聊天模式（仅注入跨场景画像并静默工作增量）'),
  ]).default('work').volatile().description('新会话默认记忆场景模式'),
  dayStartHour: z.number().step(1).min(0).max(23).default(2).volatile().description('逻辑日边界小时（0-23，默认凌晨 02:00 之前算前一天）'),
  idleMinutes: z.number().min(1).default(30).volatile().description('自动触发昨日日结所需的连续空闲分钟数'),
  snapshotRefreshIdleMinutes: z.number().step(5).min(0).default(60).volatile().description('冻结前缀闲置指纹刷新阈值（分钟；0 表示同日永不重拍，>0 时仅在闲置超阈值且内容哈希变化时重拍）'),
  ingest: z.object({
    subagentPolicy: z.union(['user-only', 'ignore', 'all']).default('user-only').description('子代理会话采集策略'),
    injectSubagentContext: z.boolean().default(false).volatile().description('是否为 subagent 子代理会话注入冻结前缀与动态记忆增量（默认关闭，仅保留按需工具查询与用户纠偏采集）'),
    includeScopes: z.array(z.string()).default(['default']).description('纳入采集与检索的 scope 白名单'),
    excludeSessionIds: z.array(z.string()).default([]).description('显式排除采集的会话 ID 列表'),
  }).description('原文采集范围与子会话过滤'),
  digest: z.object({
    maxChunkTokens: z.number().step(1).min(1).default(24_000).description('日报抽取单块 Token 上限（超出自动日内分块）'),
    llm: z.object({
      provider: z.string().default('').volatile().description('日结（Digest）专用模型提供方（留空回退通用 llm 或默认模型）'),
      model: z.string().default('').volatile().description('日结（Digest）专用模型 ID（留空回退通用 llm 或默认模型）'),
    }).description('日结专用模型覆盖'),
  }).description('日报抽取分块与模型配置'),
  onboarding: z.object({
    enabled: z.boolean().default(true).volatile().description('是否在空画像首次进入正常会话时自动触发冷启动问卷'),
  }).description('初始画像冷启动引导'),
  briefing: z.object({
    enabled: z.boolean().default(true).volatile().description('是否在每日首次正常交互时推送晨报与待确认缓冲清单'),
    maxItemsPerBriefing: z.number().step(1).min(1).default(8).volatile().description('单次晨报最多展示的待确认条目数量'),
    minPendingToPrompt: z.number().step(1).min(0).default(1).volatile().description('附带人工审批交互提示所需的最小待确认条目数'),
    cooldownDays: z.number().step(1).min(1).default(1).volatile().description('晨报推送最小间隔天数（1=每日一次）'),
    commitmentLookaheadDays: z.number().step(1).min(0).max(30).default(3).volatile().description('晨报提前预警几天内即将到期的未闭环承诺（默认 3 天）'),
    commitmentStaleDays: z.number().step(1).min(1).max(60).default(7).volatile().description('无明确截止日期的未闭环承诺几天后标记为沉睡提醒（默认 7 天）'),
  }).description('每日记忆晨报'),
  tools: z.object({
    profile: z.union([
      z.const('compact').description('精简模式（主会话隐藏低频运维工具，降低工具面冗余）'),
      z.const('full').description('完整模式（全部 15 个工具始终暴露）'),
    ]).default('compact').volatile().description('主会话工具面暴露档位'),
  }).description('记忆工具暴露面治理'),
  retrieval: z.object({
    vector: z.object({
      enabled: z.boolean().default(false).volatile().description('是否启用本地 Float32Array BLOB 向量检索 + RRF 混合重排（默认关闭，零外部向量库）'),
      dimensions: z.number().step(32).min(32).max(1024).default(128).volatile().description('本地哈希向量维度'),
      rrfK: z.number().step(1).min(1).default(60).volatile().description('RRF 混合重排平滑常数 k'),
      minScore: z.number().min(0).max(1).step(0.02).default(0.12).volatile().description('向量余弦相似度最低命中阈值'),
    }).description('可选本地向量检索层（archive.sqlite embeddings）'),
  }).description('历史记忆检索策略'),
  guard: z.object({
    blockPromptInjection: z.boolean().default(true).volatile().description('写入侧是否拦截高置信度提示词注入 / 记忆投毒载荷'),
  }).description('写入侧安全拦截'),
  correction: z.object({
    autoCapture: z.boolean().default(true).volatile().description('是否启用轻量规则自动捕获用户纠偏写入当日缓冲区'),
    semanticObserver: z.boolean().default(true).volatile().description('盘中微梦运行时是否启用 LLM 语义纠偏观察者（弥补正则盲区，捕获隐性偏好与边界变更）'),
    defaultSection: z.string().default('长期规矩与边界').volatile().description('自动捕获纠偏条目的默认 PROFILE.md 分节'),
  }).description('轻量与语义纠偏捕获'),
  dream: z.object({
    enabled: z.boolean().default(true).volatile().description('是否启用后台 Dream 整理（关闭后自动做梦完全停用）'),
    useLlm: z.boolean().default(true).volatile().description('做梦时是否启用 LLM 语义整理（默认开启；无可用模型时自动降级为纯规则层）'),
    intervalHours: z.number().step(1).min(0).default(0).volatile().description('按小时做梦间隔（0 表示按逻辑日 intervalDays 调度；>0 时按小时频率覆盖，如 1=每小时、6=每 6 小时）'),
    intervalDays: z.number().step(1).min(1).default(1).volatile().description('自动做梦的最小逻辑日间隔（默认 1=每天一次；仅在 intervalHours=0 时生效）'),
    minNewJournals: z.number().step(1).min(0).default(1).volatile().description('自动做梦所需累计新增日报数量阈值（默认 1=有新日报即触发）'),
    maxChangeRatio: z.number().min(0).max(1).step(0.05).default(0.2).volatile().description('单次做梦对非锁定画像条目的最大修改/淘汰比例'),
    maxAddPerRun: z.number().step(1).min(0).default(5).volatile().description('单次做梦允许向 PROFILE.md 新增（add）条目的最大提案数（独立于存量修改比例上限）'),
    maxJournalChars: z.number().step(500).min(1000).max(32_000).default(8000).volatile().description('单篇日报送入 Dream 的字符预算上限（按分节权重分配）'),
    maxJournalsPerRun: z.number().step(1).min(1).max(30).default(7).volatile().description('单次 Dream 最多纳入的近期日报篇数'),
    rejectCooldownDays: z.number().step(1).min(0).default(30).volatile().description('用户驳回某 Dream 提案后的免重提冷却天数'),
    instructions: z.string().default('').volatile().description('可选自然语言做梦整理目标（告知关注重点）'),
    trackCommitments: z.boolean().default(true).volatile().description('做梦与微梦时是否自动提取并闭环未完成承诺（承诺雷达）'),
    goalDriftAuditDays: z.number().step(1).min(0).max(30).default(7).volatile().description('周期性目标偏航审计间隔天数（0 表示关闭；默认 7 天对比一次近期精力与核心目标）'),
    autoCommitCards: z.boolean().default(true).volatile().description('Dream 新增（op="add"）且携带真实验证锚点的实体卡/教训卡是否直接自动落盘（修改/删除存量与核心画像仍需审批）'),
    micro: z.object({
      enabled: z.boolean().default(false).volatile().description('是否启用盘中小时级微梦（按当日消息水位增量整理并捕捉隐性语义纠偏，默认关闭按需开启）'),
      intervalHours: z.number().step(0.5).min(0.5).max(24).default(1).volatile().description('盘中微梦触发间隔小时数（默认 1=每小时）'),
      minNewMessages: z.number().step(1).min(1).max(100).default(4).volatile().description('触发一次盘中微梦所需的当日新增消息数阈值（且至少包含 1 条用户/卡片消息）'),
      maxMessagesPerRun: z.number().step(1).min(5).max(100).default(40).volatile().description('单次盘中微梦最多纳入的当日增量消息条数'),
    }).description('盘中小时级微梦（Micro-Dream）'),
    llm: z.object({
      provider: z.string().default('').volatile().description('做梦（Dream）专用模型提供方（留空回退通用 llm 或默认模型）'),
      model: z.string().default('').volatile().description('做梦（Dream）专用模型 ID（留空回退通用 llm 或默认模型）'),
    }).description('做梦专用模型覆盖'),
  }).description('Dream 后台巩固整理（M4）'),
  sections: z.object({
    profile: z.object({
      enabled: z.boolean().default(true).volatile().description('是否在冻结前缀注入核心画像 PROFILE.md'),
      maxTokens: z.number().step(100).min(100).default(2000).volatile().description('核心画像 Token 预算上限'),
    }).description('核心画像段落'),
    yesterday: z.object({
      enabled: z.boolean().default(true).volatile().description('是否在冻结前缀注入昨日完整日报'),
      maxTokens: z.number().step(100).min(100).default(1000).volatile().description('昨日日报 Token 预算上限'),
    }).description('昨日日报段落'),
    recentDays: z.object({
      enabled: z.boolean().default(true).volatile().description('是否在冻结前缀注入近 N 天日报精华'),
      days: z.number().step(1).min(1).default(5).volatile().description('近 N 天日报窗口天数'),
      maxTokens: z.number().step(100).min(100).default(1200).volatile().description('近 N 天精华 Token 预算上限'),
    }).description('近期日报精华段落'),
    historyOverview: z.object({
      enabled: z.boolean().default(true).volatile().description('是否在冻结前缀注入跨月历史 L0 总览地图'),
      maxTokens: z.number().step(100).min(100).default(600).volatile().description('历史总览 Token 预算上限'),
    }).description('跨月历史总览（M2）'),
    entities: z.object({
      enabled: z.boolean().default(true).volatile().description('是否启用实体档案卡别名动态增量注入'),
      maxTokens: z.number().step(100).min(100).default(1500).volatile().description('单轮实体档案增量注入 Token 上限'),
    }).description('实体档案卡动态召回（M2）'),
    lessons: z.object({
      enabled: z.boolean().default(true).volatile().description('是否启用避坑经验卡触发词/标签动态增量注入'),
      maxTokens: z.number().step(100).min(100).default(1500).volatile().description('单轮避坑经验增量注入 Token 上限'),
    }).description('避坑经验动态召回（M5）'),
  }).description('上下文各记忆段开关与预算'),
  buffer: z.object({
    autoCommitSources: z.array(z.string()).default(['explicit']).volatile().description('日结允许自动落盘的缓冲区来源类型'),
    requireConfirmOnOverwrite: z.boolean().default(true).volatile().description('覆盖/淘汰或修改锁定条目时是否强制人工确认'),
  }).description('每日缓冲区准入策略'),
  llm: z.object({
    provider: z.string().default('').volatile().description('日结/做梦通用模型提供方回退（留空继承默认模型）'),
    model: z.string().default('').volatile().description('日结/做梦通用模型 ID 回退（留空继承默认模型）'),
  }).description('后台整理通用模型回退'),
})

export function isVolatileRef(value) {
  return value !== null
    && typeof value === 'object'
    && typeof value.get === 'function'
    && (VOLATILE_WRITE_SYM in value || value.__volatile === true)
}

function unwrap(value) {
  return isVolatileRef(value) ? value.get() : value
}

export function defineLiveField(target, prop, rawValue, normalizeFn) {
  if (isVolatileRef(rawValue)) {
    let override
    Object.defineProperty(target, prop, {
      enumerable: true,
      configurable: true,
      get() {
        const liveRaw = rawValue.get()
        if (override !== undefined) {
          if (liveRaw !== override.baseAtSet) {
            override = undefined
          } else {
            return override.value
          }
        }
        return normalizeFn(liveRaw)
      },
      set(nextVal) {
        override = {
          value: normalizeFn(nextVal),
          baseAtSet: rawValue.get(),
        }
      },
    })
    return target
  }

  let current = normalizeFn(rawValue)
  Object.defineProperty(target, prop, {
    enumerable: true,
    configurable: true,
    get() {
      return current
    },
    set(nextVal) {
      current = normalizeFn(nextVal)
    },
  })
  return target
}

export function expandHome(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed === '~') return homedir()
  if (/^~[\\/]/.test(trimmed)) return join(homedir(), trimmed.slice(2))
  return trimmed
}

export function dshHomeOf(envValue = process.env.DSH_HOME) {
  const expanded = expandHome(envValue)
  return resolve(expanded || join(homedir(), '.dsh'))
}

const positiveInt = (value, fallback) => (Number.isInteger(value) && value > 0 ? value : fallback)
const nonNegativeInt = (value, fallback) => (Number.isInteger(value) && value >= 0 ? value : fallback)
const nonNegativeHour = (value, fallback) => (Number.isInteger(value) && value >= 0 && value <= 23 ? value : fallback)
const positiveNumber = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback)
const boolOr = (value, fallback) => (typeof value === 'boolean' ? value : fallback)
const stringOr = (value, fallback) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback)
const trimmedString = (value, fallback) => (typeof value === 'string' ? value.trim() : fallback)
const optionalNonEmptyString = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined)
const stringList = (value, fallback) => (
  Array.isArray(value) ? value.map(item => String(item ?? '').trim()).filter(Boolean) : [...fallback]
)

function buildLiveSection(rawSection, defaults) {
  const src = rawSection && typeof rawSection === 'object' ? rawSection : {}
  const section = {}
  defineLiveField(section, 'enabled', src.enabled, v => boolOr(v, defaults.enabled))
  defineLiveField(section, 'maxTokens', src.maxTokens, v => positiveInt(v, defaults.maxTokens))
  if (defaults.days !== undefined) {
    defineLiveField(section, 'days', src.days, v => positiveInt(v, defaults.days))
  }
  return section
}

export function normalizeConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const dshHome = dshHomeOf()
  const rawHome = unwrap(src.home)
  const home = typeof rawHome === 'string' && rawHome.trim() !== ''
    ? resolve(expandHome(rawHome))
    : join(dshHome, 'daily-memory')

  const systemTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  const rawTz = unwrap(src.timeZone)
  const timeZone = typeof rawTz === 'string' && rawTz.trim() !== '' ? rawTz.trim() : systemTz

  const rawIngest = unwrap(src.ingest)
  const ingestObj = rawIngest && typeof rawIngest === 'object' ? rawIngest : {}
  const subagentRaw = unwrap(ingestObj.subagentPolicy)
  const subagentPolicy = VALID_SUBAGENT_POLICIES.has(subagentRaw) ? subagentRaw : 'user-only'
  const includeScopes = stringList(unwrap(ingestObj.includeScopes), ['default'])

  const rawDigest = unwrap(src.digest)
  const digestObj = rawDigest && typeof rawDigest === 'object' ? rawDigest : {}
  const rawDigestLlm = unwrap(digestObj.llm) ?? {}

  const rawSections = unwrap(src.sections) ?? {}
  const rawBuffer = unwrap(src.buffer) ?? {}
  const rawOnboarding = unwrap(src.onboarding) ?? {}
  const rawBriefing = unwrap(src.briefing) ?? {}
  const rawTools = unwrap(src.tools) ?? {}
  const rawRetrieval = unwrap(src.retrieval) ?? {}
  const rawVector = unwrap(rawRetrieval.vector) ?? {}
  const rawGuard = unwrap(src.guard) ?? {}
  const rawCorrection = unwrap(src.correction) ?? {}
  const rawDream = unwrap(src.dream) ?? {}
  const rawDreamMicro = unwrap(rawDream.micro) ?? {}
  const rawDreamLlm = unwrap(rawDream.llm) ?? {}
  const rawLlm = unwrap(src.llm) ?? {}

  const rawRolloverInterval = unwrap(src.rolloverCheckIntervalMs)

  const config = {
    home,
    timeZone,
    rolloverCheckIntervalMs: Number.isInteger(rawRolloverInterval) && rawRolloverInterval >= 0 ? rawRolloverInterval : 60_000,
    ingest: {
      subagentPolicy,
      includeScopes: includeScopes.length > 0 ? includeScopes : ['default'],
      excludeSessionIds: stringList(unwrap(ingestObj.excludeSessionIds), []),
    },
    digest: {
      maxChunkTokens: positiveInt(unwrap(digestObj.maxChunkTokens), 24_000),
      llm: {},
    },
    sections: {
      profile: buildLiveSection(rawSections.profile, { enabled: true, maxTokens: 2000 }),
      yesterday: buildLiveSection(rawSections.yesterday, { enabled: true, maxTokens: 1000 }),
      recentDays: buildLiveSection(rawSections.recentDays, { enabled: true, days: 5, maxTokens: 1200 }),
      historyOverview: buildLiveSection(rawSections.historyOverview, { enabled: true, maxTokens: 600 }),
      entities: buildLiveSection(rawSections.entities, { enabled: true, maxTokens: 1500 }),
      lessons: buildLiveSection(rawSections.lessons, { enabled: true, maxTokens: 1500 }),
    },
    buffer: {},
    onboarding: {},
    briefing: {},
    tools: {},
    retrieval: { vector: {} },
    guard: {},
    correction: {},
    dream: {},
    llm: {},
  }

  defineLiveField(config, 'defaultMode', src.defaultMode, v => (VALID_MEMORY_MODES.has(v) ? v : 'full'))
  defineLiveField(config, 'defaultScene', src.defaultScene, v => (VALID_SCENE_MODES.has(v) ? v : 'work'))
  defineLiveField(config, 'dayStartHour', src.dayStartHour, v => nonNegativeHour(v, 2))
  defineLiveField(config, 'idleMinutes', src.idleMinutes, v => positiveNumber(v, 30))
  defineLiveField(config, 'snapshotRefreshIdleMinutes', src.snapshotRefreshIdleMinutes, v => (
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 60
  ))
  defineLiveField(config.ingest, 'injectSubagentContext', ingestObj.injectSubagentContext, v => boolOr(v, false))

  defineLiveField(config.buffer, 'autoCommitSources', rawBuffer.autoCommitSources, v => stringList(v, ['explicit']))
  defineLiveField(config.buffer, 'requireConfirmOnOverwrite', rawBuffer.requireConfirmOnOverwrite, v => boolOr(v, true))

  defineLiveField(config.onboarding, 'enabled', rawOnboarding.enabled, v => boolOr(v, true))
  defineLiveField(config.briefing, 'enabled', rawBriefing.enabled, v => boolOr(v, true))
  defineLiveField(config.briefing, 'maxItemsPerBriefing', rawBriefing.maxItemsPerBriefing, v => positiveInt(v, 8))
  defineLiveField(config.briefing, 'minPendingToPrompt', rawBriefing.minPendingToPrompt, v => nonNegativeInt(v, 1))
  defineLiveField(config.briefing, 'cooldownDays', rawBriefing.cooldownDays, v => positiveInt(v, 1))
  defineLiveField(config.briefing, 'commitmentLookaheadDays', rawBriefing.commitmentLookaheadDays, v => Math.min(nonNegativeInt(v, 3), 30))
  defineLiveField(config.briefing, 'commitmentStaleDays', rawBriefing.commitmentStaleDays, v => Math.min(positiveInt(v, 7), 60))

  defineLiveField(config.tools, 'profile', rawTools.profile, v => (VALID_TOOL_PROFILES.has(v) ? v : 'compact'))

  defineLiveField(config.retrieval.vector, 'enabled', rawVector.enabled, v => boolOr(v, false))
  defineLiveField(config.retrieval.vector, 'dimensions', rawVector.dimensions, v => {
    const n = positiveInt(v, 128)
    return Math.min(Math.max(n, 32), 1024)
  })
  defineLiveField(config.retrieval.vector, 'rrfK', rawVector.rrfK, v => positiveInt(v, 60))
  defineLiveField(config.retrieval.vector, 'minScore', rawVector.minScore, v => (
    typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : 0.12
  ))

  defineLiveField(config.guard, 'blockPromptInjection', rawGuard.blockPromptInjection, v => boolOr(v, true))

  defineLiveField(config.correction, 'autoCapture', rawCorrection.autoCapture, v => boolOr(v, true))
  defineLiveField(config.correction, 'semanticObserver', rawCorrection.semanticObserver, v => boolOr(v, true))
  defineLiveField(config.correction, 'defaultSection', rawCorrection.defaultSection, v => stringOr(v, '长期规矩与边界'))

  defineLiveField(config.digest.llm, 'provider', rawDigestLlm.provider, optionalNonEmptyString)
  defineLiveField(config.digest.llm, 'model', rawDigestLlm.model, optionalNonEmptyString)

  defineLiveField(config.dream, 'enabled', rawDream.enabled, v => boolOr(v, true))
  defineLiveField(config.dream, 'useLlm', rawDream.useLlm, v => boolOr(v, true))
  defineLiveField(config.dream, 'intervalHours', rawDream.intervalHours, v => nonNegativeInt(v, 0))
  defineLiveField(config.dream, 'intervalDays', rawDream.intervalDays, v => positiveInt(v, 1))
  defineLiveField(config.dream, 'minNewJournals', rawDream.minNewJournals, v => nonNegativeInt(v, 1))
  defineLiveField(
    config.dream,
    'maxChangeRatio',
    rawDream.maxChangeRatio,
    v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : 0.2),
  )
  defineLiveField(config.dream, 'maxAddPerRun', rawDream.maxAddPerRun, v => nonNegativeInt(v, 5))
  defineLiveField(config.dream, 'maxJournalChars', rawDream.maxJournalChars, v => {
    const n = positiveInt(v, 8000)
    return Math.min(Math.max(n, 1000), 32_000)
  })
  defineLiveField(config.dream, 'maxJournalsPerRun', rawDream.maxJournalsPerRun, v => {
    const n = positiveInt(v, 7)
    return Math.min(Math.max(n, 1), 30)
  })
  defineLiveField(config.dream, 'rejectCooldownDays', rawDream.rejectCooldownDays, v => nonNegativeInt(v, 30))
  defineLiveField(config.dream, 'instructions', rawDream.instructions, v => trimmedString(v, ''))
  defineLiveField(config.dream, 'trackCommitments', rawDream.trackCommitments, v => boolOr(v, true))
  defineLiveField(config.dream, 'goalDriftAuditDays', rawDream.goalDriftAuditDays, v => Math.min(nonNegativeInt(v, 7), 30))
  defineLiveField(config.dream, 'autoCommitCards', rawDream.autoCommitCards, v => boolOr(v, true))
  config.dream.micro = {}
  defineLiveField(config.dream.micro, 'enabled', rawDreamMicro.enabled, v => boolOr(v, false))
  defineLiveField(config.dream.micro, 'intervalHours', rawDreamMicro.intervalHours, v => {
    const n = positiveNumber(v, 1)
    return Math.min(Math.max(n, 0.5), 24)
  })
  defineLiveField(config.dream.micro, 'minNewMessages', rawDreamMicro.minNewMessages, v => {
    const n = positiveInt(v, 4)
    return Math.min(Math.max(n, 1), 100)
  })
  defineLiveField(config.dream.micro, 'maxMessagesPerRun', rawDreamMicro.maxMessagesPerRun, v => {
    const n = positiveInt(v, 40)
    return Math.min(Math.max(n, 5), 100)
  })
  config.dream.llm = {}
  defineLiveField(config.dream.llm, 'provider', rawDreamLlm.provider, optionalNonEmptyString)
  defineLiveField(config.dream.llm, 'model', rawDreamLlm.model, optionalNonEmptyString)

  defineLiveField(config.llm, 'provider', rawLlm.provider, optionalNonEmptyString)
  defineLiveField(config.llm, 'model', rawLlm.model, optionalNonEmptyString)

  return config
}

export function snapshotLiveConfig(config) {
  return {
    home: config.home,
    timeZone: config.timeZone,
    defaultMode: config.defaultMode,
    defaultScene: config.defaultScene,
    dayStartHour: config.dayStartHour,
    idleMinutes: config.idleMinutes,
    snapshotRefreshIdleMinutes: config.snapshotRefreshIdleMinutes,
    ingest: {
      subagentPolicy: config.ingest.subagentPolicy,
      injectSubagentContext: config.ingest.injectSubagentContext,
    },
    digest: {
      maxChunkTokens: config.digest.maxChunkTokens,
      llm: {
        provider: config.digest.llm.provider ?? null,
        model: config.digest.llm.model ?? null,
      },
    },
    onboarding: { enabled: config.onboarding.enabled },
    briefing: {
      enabled: config.briefing.enabled,
      maxItemsPerBriefing: config.briefing.maxItemsPerBriefing,
      minPendingToPrompt: config.briefing.minPendingToPrompt,
      cooldownDays: config.briefing.cooldownDays,
      commitmentLookaheadDays: config.briefing.commitmentLookaheadDays,
      commitmentStaleDays: config.briefing.commitmentStaleDays,
    },
    tools: {
      profile: config.tools.profile,
    },
    retrieval: {
      vector: {
        enabled: config.retrieval.vector.enabled,
        dimensions: config.retrieval.vector.dimensions,
        rrfK: config.retrieval.vector.rrfK,
        minScore: config.retrieval.vector.minScore,
      },
    },
    guard: {
      blockPromptInjection: config.guard.blockPromptInjection,
    },
    correction: {
      autoCapture: config.correction.autoCapture,
      semanticObserver: config.correction.semanticObserver,
      defaultSection: config.correction.defaultSection,
    },
    dream: {
      enabled: config.dream.enabled,
      useLlm: config.dream.useLlm,
      intervalHours: config.dream.intervalHours,
      intervalDays: config.dream.intervalDays,
      minNewJournals: config.dream.minNewJournals,
      maxChangeRatio: config.dream.maxChangeRatio,
      maxAddPerRun: config.dream.maxAddPerRun,
      maxJournalChars: config.dream.maxJournalChars,
      maxJournalsPerRun: config.dream.maxJournalsPerRun,
      rejectCooldownDays: config.dream.rejectCooldownDays,
      instructions: config.dream.instructions,
      trackCommitments: config.dream.trackCommitments,
      goalDriftAuditDays: config.dream.goalDriftAuditDays,
      autoCommitCards: config.dream.autoCommitCards,
      micro: {
        enabled: config.dream.micro.enabled,
        intervalHours: config.dream.micro.intervalHours,
        minNewMessages: config.dream.micro.minNewMessages,
        maxMessagesPerRun: config.dream.micro.maxMessagesPerRun,
      },
      llm: {
        provider: config.dream.llm.provider ?? null,
        model: config.dream.llm.model ?? null,
      },
    },
    sections: {
      profile: { enabled: config.sections.profile.enabled, maxTokens: config.sections.profile.maxTokens },
      yesterday: { enabled: config.sections.yesterday.enabled, maxTokens: config.sections.yesterday.maxTokens },
      recentDays: {
        enabled: config.sections.recentDays.enabled,
        days: config.sections.recentDays.days,
        maxTokens: config.sections.recentDays.maxTokens,
      },
      historyOverview: { enabled: config.sections.historyOverview.enabled, maxTokens: config.sections.historyOverview.maxTokens },
      entities: { enabled: config.sections.entities.enabled, maxTokens: config.sections.entities.maxTokens },
      lessons: { enabled: config.sections.lessons.enabled, maxTokens: config.sections.lessons.maxTokens },
    },
    buffer: {
      autoCommitSources: [...config.buffer.autoCommitSources],
      requireConfirmOnOverwrite: config.buffer.requireConfirmOnOverwrite,
    },
    llm: {
      provider: config.llm.provider ?? null,
      model: config.llm.model ?? null,
    },
  }
}
