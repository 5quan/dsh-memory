import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { snapshotLiveConfig } from './config.js'
import { checkMemorySafety, MemoryGuardError } from './guard.js'
import { estimateTokens, logicalDateOf } from './util.js'

export const SERVICE_NAME = 'dshMemory'
export const DAY_ROLLED_OVER_EVENT = 'dsh-memory/day-rolled-over'

const ALLOWED_EXTERNAL_SOURCES = new Set(['explicit', 'correction', 'extracted', 'dream'])
const DOC_CONTENT_MAX = 200_000
const DOC_SLUG_RE = /^[a-zA-Z0-9\u3400-\u9FFF\uF900-\uFAFF][a-zA-Z0-9\u3400-\u9FFF\uF900-\uFAFF._-]{0,120}$/
const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const JOURNAL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function docError(code, message, details = {}) {
  const error = new Error(message)
  error.code = code
  error.details = details
  return error
}

function assertCleanDocSlug(rawKey, kind) {
  const key = typeof rawKey === 'string' ? rawKey.trim() : ''
  if (
    !key
    || key.includes('..')
    || key.includes('/')
    || key.includes('\\')
    || key.includes('\0')
    || key.includes(':')
    || WIN_RESERVED_RE.test(key)
    || !DOC_SLUG_RE.test(key)
  ) {
    throw docError('INVALID_ARGUMENT', `Invalid ${kind} key.`)
  }
  return key
}

function resolveDocInside(baseDir, fileName) {
  const root = resolve(baseDir)
  const target = resolve(root, fileName)
  if (!target.startsWith(`${root}${sep}`)) {
    throw docError('PATH_TRAVERSAL', 'Path escapes memory directory.')
  }
  return target
}

function atomicWriteDocSync(filePath, content) {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = join(dir, `.tmp.${process.pid}.${randomUUID().slice(0, 8)}`)
  writeFileSync(tmpPath, content, 'utf8')
  renameSync(tmpPath, filePath)
}

export function createPublicService({
  config,
  store,
  bufferApi,
  entityApi,
  lessonApi,
  briefingApi,
  onboardingApi,
  commitmentsApi,
  vectorApi,
  contextApi,
  clock = { now: () => Date.now() },
}) {
  function getCurrentLogicalDate() {
    return logicalDateOf(clock.now(), {
      timeZone: config.timeZone,
      dayStartHour: config.dayStartHour,
    })
  }

  function getMorningBriefing(options = {}) {
    return briefingApi.getMorningBriefing(options)
  }

  function markBriefingDelivered(options = {}) {
    return briefingApi.markDelivered(options)
  }

  async function confirmBufferItems(options = {}) {
    return await briefingApi.confirmItems(options)
  }

  function packMatchedCards(rawHits, { maxTokens, formatCard, toMatch }) {
    const kept = []
    const blocks = []
    let usedTokens = 0

    for (const hit of rawHits) {
      const cardText = formatCard(hit)
      const cost = estimateTokens(cardText)
      if (maxTokens > 0 && usedTokens + cost > maxTokens && kept.length > 0) {
        continue
      }
      kept.push(toMatch(hit, cardText))
      blocks.push(cardText)
      usedTokens += cost
    }

    return {
      totalMatched: rawHits.length,
      matches: kept,
      text: blocks.join('\n\n'),
      estimatedTokens: usedTokens,
    }
  }

  function matchEntities(text, { maxTokens = config.sections.entities.maxTokens } = {}) {
    if (!entityApi) {
      return { matches: [], text: '', totalMatched: 0, estimatedTokens: 0 }
    }
    const rawHits = entityApi.matchEntitiesInText(config.home, text)
    return packMatchedCards(rawHits, {
      maxTokens,
      formatCard: hit => entityApi.formatEntityCardForPrompt(hit.entity),
      toMatch: (hit, cardText) => ({
        slug: hit.entity.slug,
        name: hit.entity.name,
        type: hit.entity.type,
        aliases: [...hit.entity.aliases],
        matchedTrigger: hit.matchedTrigger,
        matchIndex: hit.matchIndex,
        facts: hit.entity.facts.map(f => ({
          id: f.id,
          content: f.content,
          added: f.added,
          source: f.source,
          pinned: f.pinned === true,
        })),
        cardText,
      }),
    })
  }

  function getEntity(nameOrSlug) {
    return entityApi?.readEntity(config.home, nameOrSlug)
  }

  function listEntities() {
    return entityApi ? entityApi.listEntities(config.home) : []
  }

  function matchLessons(text = '', { tags = [], maxTokens = config.sections.lessons?.maxTokens ?? 1500 } = {}) {
    if (!lessonApi) {
      return { matches: [], text: '', totalMatched: 0, estimatedTokens: 0 }
    }
    const rawHits = lessonApi.matchLessonsInText(config.home, text, { tags })
    return packMatchedCards(rawHits, {
      maxTokens,
      formatCard: hit => lessonApi.formatLessonCardForPrompt(hit.lesson),
      toMatch: (hit, cardText) => ({
        slug: hit.lesson.slug,
        name: hit.lesson.name,
        tags: [...hit.lesson.tags],
        triggers: [...hit.lesson.triggers],
        matchedTrigger: hit.matchedTrigger,
        matchIndex: hit.matchIndex,
        matchedTags: [...hit.matchedTags],
        entries: hit.lesson.entries
          .filter(e => !e.rawOnly)
          .map(e => ({
            id: e.id,
            content: e.content,
            added: e.added,
            source: e.source,
            ...(e.expires ? { expires: e.expires } : {}),
            pinned: e.pinned === true,
          })),
        cardText,
      }),
    })
  }

  function getLesson(nameOrSlug) {
    return lessonApi?.readLesson(config.home, nameOrSlug)
  }

  function listLessons() {
    return lessonApi ? lessonApi.listLessons(config.home) : []
  }

  async function submitBufferCandidate(input = {}) {
    const content = String(input.content ?? '').trim()
    if (content === '') {
      return { ok: false, reason: 'CONTENT_REQUIRED' }
    }

    const target = input.target ?? 'profile'
    const validTarget = (
      target === 'profile'
      || target === 'note'
      || (typeof target === 'string' && target.startsWith('entity:') && target.slice('entity:'.length).trim().length > 0)
      || (typeof target === 'string' && target.startsWith('lesson:') && target.slice('lesson:'.length).trim().length > 0)
    )
    if (!validTarget) {
      return { ok: false, reason: 'INVALID_TARGET', target }
    }

    const requestedSource = ALLOWED_EXTERNAL_SOURCES.has(input.sourceType) ? input.sourceType : 'extracted'
    let effectiveSource = requestedSource
    let downgraded = false

    let candidateAnchor = typeof input.anchor === 'string' && input.anchor.trim() !== '' ? input.anchor.trim() : null
    if (!candidateAnchor && input.sessionId) {
      candidateAnchor = store.getLatestUserOrCardMessage?.(input.sessionId)?.anchor ?? store.getLatestUserMessage?.(input.sessionId)?.anchor ?? null
    }

    if (effectiveSource === 'explicit' || effectiveSource === 'correction') {
      const msg = candidateAnchor ? store.getMessageByAnchor(candidateAnchor) : undefined
      if (!msg || (msg.role !== 'user' && msg.role !== 'card')) {
        effectiveSource = 'extracted'
        downgraded = true
      }
    }

    const logicalDate = input.logicalDate || getCurrentLogicalDate()
    let created
    try {
      created = await bufferApi.appendCreate({
        logicalDate,
        scope: input.scope ?? 'default',
        sourceType: effectiveSource,
        target,
        op: input.op === 'replace' || input.op === 'retire' ? input.op : 'add',
        section: input.section ?? '其他长期事实',
        content,
        supersedesId: input.supersedesId ?? null,
        anchor: candidateAnchor,
        pinned: input.pinned === true && !downgraded,
        ...(Array.isArray(input.tags) ? { tags: input.tags } : {}),
        ...(Array.isArray(input.triggers) ? { triggers: input.triggers } : {}),
        ...(typeof input.expires === 'string' && input.expires.trim() !== '' ? { expires: input.expires.trim() } : {}),
        producer: typeof input.producer === 'string' && input.producer.trim() !== '' ? input.producer.trim() : 'external-service',
      })
    } catch (error) {
      if (error instanceof MemoryGuardError) {
        return {
          ok: false,
          reason: error.code,
          message: error.message,
          details: error.details,
        }
      }
      throw error
    }

    return {
      ok: true,
      id: created.id,
      status: created.status,
      sourceType: created.source_type,
      downgraded,
      ...(created.duplicate ? { duplicate: true, duplicateIn: created.duplicateIn } : {}),
      item: created,
    }
  }

  function getOnboardingState(options = {}) {
    return onboardingApi.getState(options)
  }

  async function submitOnboarding(input = {}) {
    return await onboardingApi.submit(input)
  }

  function skipOnboarding(options = {}) {
    return onboardingApi.skip(options)
  }

  function resetOnboarding(options = {}) {
    return onboardingApi.reset(options)
  }

  function getScene(sessionId) {
    return store.getEffectiveScene?.(sessionId, config.defaultScene) ?? config.defaultScene ?? 'work'
  }

  function setScene(sessionId, scene) {
    return store.setSessionScene(sessionId, scene, clock.now())
  }

  function reindexVectors(options = {}) {
    return vectorApi ? vectorApi.reindexAll(options) : { total: 0, updated: 0, removed: 0 }
  }

  function listCommitments(options = {}) {
    return commitmentsApi ? commitmentsApi.listCommitments(options) : []
  }

  function upsertCommitment(input = {}) {
    return commitmentsApi ? commitmentsApi.upsertCommitment(input) : { ok: false, reason: 'UNAVAILABLE' }
  }

  function updateCommitmentStatus(ids, status, options = {}) {
    return commitmentsApi ? commitmentsApi.updateCommitmentStatus(ids, status, options) : { ok: false, updated: [], notFound: [] }
  }

  function getGoalDriftAudit(options = {}) {
    return commitmentsApi ? commitmentsApi.getLatestGoalDriftAudit(options) : null
  }

  function resolveDocTarget(kindInput, keyInput, { writable = false } = {}) {
    const kind = String(kindInput ?? '').trim()
    const home = typeof config?.home === 'string' ? config.home.trim() : ''
    if (!home) {
      throw docError('INVALID_ARGUMENT', 'dsh-memory home directory is not configured.')
    }
    if (kind === 'profile') {
      return {
        kind,
        key: '',
        editable: true,
        filePath: resolve(home, 'PROFILE.md'),
      }
    }
    if (kind === 'entity') {
      const slug = assertCleanDocSlug(keyInput, 'entity')
      return {
        kind,
        key: slug,
        editable: true,
        filePath: resolveDocInside(join(home, 'entities'), `${slug}.md`),
      }
    }
    if (kind === 'lesson') {
      const slug = assertCleanDocSlug(keyInput, 'lesson')
      return {
        kind,
        key: slug,
        editable: true,
        filePath: resolveDocInside(join(home, 'lessons'), `${slug}.md`),
      }
    }
    if (kind === 'journal') {
      if (writable) {
        throw docError('IMMUTABLE_DOCUMENT', 'Daily journals are immutable and cannot be edited directly.')
      }
      const date = typeof keyInput === 'string' ? keyInput.trim() : ''
      if (!JOURNAL_DATE_RE.test(date)) {
        throw docError('INVALID_ARGUMENT', 'Journal key must be YYYY-MM-DD.')
      }
      return {
        kind,
        key: date,
        editable: false,
        filePath: resolveDocInside(join(home, 'journals'), `${date}.md`),
      }
    }
    throw docError('INVALID_ARGUMENT', `Unsupported memory kind "${kind}".`)
  }

  function readMemoryDoc({ kind, key } = {}) {
    const target = resolveDocTarget(kind, key, { writable: false })
    try {
      const content = readFileSync(target.filePath, 'utf8')
      return {
        kind: target.kind,
        key: target.key,
        exists: true,
        content,
        editable: target.editable,
      }
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return {
          kind: target.kind,
          key: target.key,
          exists: false,
          content: '',
          editable: target.editable,
        }
      }
      throw error
    }
  }

  function saveMemoryDoc({ kind, key, content } = {}) {
    const target = resolveDocTarget(kind, key, { writable: true })
    if (typeof content !== 'string') {
      throw docError('INVALID_ARGUMENT', 'content must be a string.')
    }
    if (content.length > DOC_CONTENT_MAX) {
      throw docError('INVALID_ARGUMENT', `content must be at most ${DOC_CONTENT_MAX} characters.`)
    }
    const safety = checkMemorySafety(content, {
      blockPromptInjection: config.guard?.blockPromptInjection !== false,
    })
    if (safety.detected) {
      throw new MemoryGuardError(safety.code, safety.message, {
        kind: safety.kind,
        docKind: target.kind,
        key: target.key,
      })
    }
    atomicWriteDocSync(target.filePath, content)
    if (target.kind === 'entity') {
      entityApi?.invalidateEntityCache?.(config.home, target.key)
    } else if (target.kind === 'lesson') {
      lessonApi?.invalidateLessonCache?.(config.home, target.key)
    }
    vectorApi?.markDirty?.()
    contextApi?.invalidateSnapshots?.()
    return {
      ok: true,
      kind: target.kind,
      key: target.key,
      chars: content.length,
      snapshotsInvalidated: typeof contextApi?.invalidateSnapshots === 'function',
    }
  }

  return Object.freeze({
    contractVersion: 1,
    serviceName: SERVICE_NAME,
    dayRolledOverEvent: DAY_ROLLED_OVER_EVENT,
    home: config.home,
    getCurrentLogicalDate,
    getMorningBriefing,
    markBriefingDelivered,
    confirmBufferItems,
    matchEntities,
    getEntity,
    listEntities,
    matchLessons,
    getLesson,
    listLessons,
    readMemoryDoc,
    saveMemoryDoc,
    submitBufferCandidate,
    getOnboardingState,
    submitOnboarding,
    skipOnboarding,
    resetOnboarding,
    getScene,
    setScene,
    reindexVectors,
    listCommitments,
    upsertCommitment,
    updateCommitmentStatus,
    getGoalDriftAudit,
    getSettingsSnapshot: () => snapshotLiveConfig(config),
  })
}
