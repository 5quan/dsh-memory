import { randomUUID } from 'node:crypto'
import { computeContentHash, detectPromptInjection, detectSecret, MemoryGuardError } from './guard.js'
import { clipText, dateDiffDays, logicalDateOf } from './util.js'

const VALID_OWNERS = new Set(['user', 'assistant', 'other'])
const VALID_STATUSES = new Set(['open', 'done', 'dismissed'])
const MAX_CLOSED_RETAINED = 100

function commitmentsMetaKey(scope) {
  return `commitments:${scope}`
}

function goalDriftMetaKey(scope) {
  return `goal_drift:${scope}`
}

function normalizeDate(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : null
}

function computeUrgency(item, todayDate, lookaheadDays, staleDays) {
  if (item.status !== 'open') return item.status
  if (item.dueDate) {
    const gap = dateDiffDays(todayDate, item.dueDate)
    if (gap < 0) return 'overdue'
    if (gap <= lookaheadDays) return 'due_soon'
    return 'open'
  }
  const sourceDate = item.sourceDate || item.createdDate
  if (sourceDate) {
    const age = dateDiffDays(sourceDate, todayDate)
    if (age >= staleDays) return 'stale'
  }
  return 'open'
}

const URGENCY_RANK = {
  overdue: 0,
  due_soon: 1,
  stale: 2,
  open: 3,
  done: 4,
  dismissed: 5,
}

export function createCommitmentsApi({ config, store, clock = { now: () => Date.now() } }) {
  function currentLogicalDate() {
    return logicalDateOf(clock.now(), {
      timeZone: config.timeZone,
      dayStartHour: config.dayStartHour,
    })
  }

  function readAllScopesCommitments() {
    if (typeof store.listMetaByPrefix === 'function') {
      return store.listMetaByPrefix('commitments:')
    }
    const items = store.getMeta(commitmentsMetaKey('default'))
    return Array.isArray(items) ? [{ key: commitmentsMetaKey('default'), value: items }] : []
  }

  function loadList(scope = 'default') {
    const raw = store.getMeta(commitmentsMetaKey(scope))
    return Array.isArray(raw) ? raw.filter(item => item && typeof item === 'object' && item.id) : []
  }

  function saveList(scope, list) {
    const open = list.filter(i => i.status === 'open')
    const closed = list
      .filter(i => i.status !== 'open')
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, MAX_CLOSED_RETAINED)
    store.setMeta(commitmentsMetaKey(scope), [...open, ...closed], clock.now())
  }

  function upsertCommitment({
    scope = 'default',
    owner = 'user',
    counterparty = '',
    summary = '',
    dueDate = null,
    anchor = null,
    sourceDate = null,
    source = 'dream',
    throwOnGuard = false,
  } = {}) {
    const cleanSummary = clipText(String(summary ?? '').replace(/\s+/g, ' ').trim(), 280)
    if (!cleanSummary) {
      return { ok: false, reason: 'SUMMARY_REQUIRED' }
    }

    const secret = detectSecret(cleanSummary)
    if (secret.detected) {
      if (throwOnGuard) throw new MemoryGuardError(secret.code, secret.message, { kind: secret.kind })
      return { ok: false, reason: secret.code, message: secret.message }
    }
    if (config?.guard?.blockPromptInjection !== false) {
      const inj = detectPromptInjection(cleanSummary)
      if (inj.detected) {
        if (throwOnGuard) throw new MemoryGuardError(inj.code, inj.message, { kind: inj.kind })
        return { ok: false, reason: inj.code, message: inj.message }
      }
    }

    const cleanOwner = VALID_OWNERS.has(owner) ? owner : 'user'
    const cleanCounterparty = clipText(String(counterparty ?? '').trim(), 80)
    const cleanDue = normalizeDate(dueDate)
    const cleanAnchor = typeof anchor === 'string' && anchor.trim() !== '' ? anchor.trim() : null
    const cleanSourceDate = normalizeDate(sourceDate) || currentLogicalDate()
    const contentHash = computeContentHash(cleanSummary)
    const now = clock.now()

    const list = loadList(scope)
    const existing = list.find(i => i.status === 'open' && i.contentHash === contentHash)
    if (existing) {
      let updated = false
      if (!existing.dueDate && cleanDue) {
        existing.dueDate = cleanDue
        updated = true
      }
      if (!existing.anchor && cleanAnchor) {
        existing.anchor = cleanAnchor
        updated = true
      }
      if (!existing.counterparty && cleanCounterparty) {
        existing.counterparty = cleanCounterparty
        updated = true
      }
      if (updated) {
        existing.updatedAt = now
        saveList(scope, list)
      }
      return { ok: true, duplicate: true, updated, item: { ...existing } }
    }

    const item = {
      id: `cmt_${cleanSourceDate.replaceAll('-', '')}_${randomUUID().slice(0, 6)}`,
      scope,
      owner: cleanOwner,
      counterparty: cleanCounterparty,
      summary: cleanSummary,
      dueDate: cleanDue,
      anchor: cleanAnchor,
      sourceDate: cleanSourceDate,
      createdDate: cleanSourceDate,
      source: String(source || 'dream'),
      contentHash,
      status: 'open',
      createdAt: now,
      updatedAt: now,
    }
    list.push(item)
    saveList(scope, list)
    return { ok: true, duplicate: false, item: { ...item } }
  }

  function listCommitments({ scope = 'default', statuses = ['open'], todayDate } = {}) {
    const refDate = todayDate || currentLogicalDate()
    const lookahead = config?.briefing?.commitmentLookaheadDays ?? 3
    const staleDays = config?.briefing?.commitmentStaleDays ?? 7
    const statusFilter = Array.isArray(statuses) && statuses.length > 0 ? new Set(statuses) : null

    const items = loadList(scope)
      .filter(i => !statusFilter || statusFilter.has(i.status))
      .map(i => ({
        ...i,
        urgency: computeUrgency(i, refDate, lookahead, staleDays),
      }))

    items.sort((a, b) => {
      const ra = URGENCY_RANK[a.urgency] ?? 9
      const rb = URGENCY_RANK[b.urgency] ?? 9
      if (ra !== rb) return ra - rb
      if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) return a.dueDate.localeCompare(b.dueDate)
      if (a.dueDate && !b.dueDate) return -1
      if (!a.dueDate && b.dueDate) return 1
      return String(a.sourceDate || '').localeCompare(String(b.sourceDate || ''))
    })
    return items
  }

  function updateCommitmentStatus(ids, nextStatus, { scope = 'default', reason = '' } = {}) {
    if (!VALID_STATUSES.has(nextStatus)) {
      throw new Error(`Invalid commitment status "${nextStatus}". Valid: open, done, dismissed.`)
    }
    const idList = [...new Set((Array.isArray(ids) ? ids : [ids]).map(x => String(x ?? '').trim()).filter(Boolean))]
    if (idList.length === 0) return { ok: true, updated: [], notFound: [] }

    const list = loadList(scope)
    const byId = new Map(list.map(i => [i.id, i]))
    const now = clock.now()
    const updated = []
    const notFound = []
    for (const id of idList) {
      const item = byId.get(id)
      if (!item) {
        notFound.push(id)
        continue
      }
      item.status = nextStatus
      if (reason) item.reason = clipText(String(reason).trim(), 200)
      item.updatedAt = now
      updated.push(id)
    }
    if (updated.length > 0) saveList(scope, list)
    return { ok: true, updated, notFound }
  }

  function forgetCommitments({ anchor, anchors = [], date, keyword, scope } = {}) {
    const anchorSet = new Set([
      ...(anchor ? [anchor] : []),
      ...(Array.isArray(anchors) ? anchors : []),
    ].filter(Boolean))
    const lowerKeyword = keyword ? String(keyword).trim().toLowerCase() : ''

    const targetKeys = scope
      ? [{ key: commitmentsMetaKey(scope), value: loadList(scope) }]
      : readAllScopesCommitments()

    let removedCount = 0
    for (const entry of targetKeys) {
      const items = Array.isArray(entry.value) ? entry.value : []
      if (items.length === 0) continue
      const kept = items.filter((item) => {
        const hitAnchor = item.anchor && anchorSet.has(item.anchor)
        const hitDate = date && (item.sourceDate === date || item.createdDate === date || item.dueDate === date)
        const hitKeyword = lowerKeyword && (
          String(item.summary ?? '').toLowerCase().includes(lowerKeyword)
          || String(item.counterparty ?? '').toLowerCase().includes(lowerKeyword)
        )
        if (hitAnchor || hitDate || hitKeyword) {
          removedCount += 1
          return false
        }
        return true
      })
      if (kept.length !== items.length) {
        store.setMeta(entry.key, kept, clock.now())
      }
    }
    return { removedCount }
  }

  function saveGoalDriftAudit({
    scope = 'default',
    auditDate,
    windowDays = 7,
    coreGoals = [],
    actualFocus = [],
    driftDetected = false,
    summary = '',
    recommendation = '',
    evidenceDates = [],
  } = {}) {
    const cleanAuditDate = normalizeDate(auditDate) || currentLogicalDate()
    const cleanSummary = clipText(String(summary ?? '').trim(), 500)
    const cleanRec = clipText(String(recommendation ?? '').trim(), 300)
    if (!cleanSummary) return null
    if (detectSecret(cleanSummary).detected || detectSecret(cleanRec).detected) return null
    if (config?.guard?.blockPromptInjection !== false && (detectPromptInjection(cleanSummary).detected || detectPromptInjection(cleanRec).detected)) {
      return null
    }
    const cleanList = (arr, limit = 6) => (Array.isArray(arr) ? arr.map(x => clipText(String(x ?? '').trim(), 120)).filter(Boolean).slice(0, limit) : [])
    const record = {
      scope,
      auditDate: cleanAuditDate,
      windowDays: Number.isInteger(windowDays) && windowDays > 0 ? windowDays : 7,
      coreGoals: cleanList(coreGoals),
      actualFocus: cleanList(actualFocus),
      driftDetected: driftDetected === true,
      summary: cleanSummary,
      recommendation: cleanRec,
      evidenceDates: cleanList(evidenceDates, 14),
      createdAt: clock.now(),
    }
    store.setMeta(goalDriftMetaKey(scope), record, clock.now())
    return record
  }

  function getLatestGoalDriftAudit({ scope = 'default', todayDate, maxAgeDays = 10 } = {}) {
    const rec = store.getMeta(goalDriftMetaKey(scope))
    if (!rec || typeof rec !== 'object') return null
    const refDate = todayDate || currentLogicalDate()
    if (maxAgeDays > 0 && rec.auditDate && dateDiffDays(rec.auditDate, refDate) > maxAgeDays) {
      return null
    }
    return rec
  }

  return {
    upsertCommitment,
    listCommitments,
    updateCommitmentStatus,
    forgetCommitments,
    saveGoalDriftAudit,
    getLatestGoalDriftAudit,
  }
}
