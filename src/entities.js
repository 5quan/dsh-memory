import { readdirSync, readFileSync, statSync, unlinkSync, watch } from 'node:fs'
import { join, resolve } from 'node:path'
import { detectPromptInjection, detectSecret } from './guard.js'
import { formatProfileMeta, parseMetaParts } from './profile.js'
import {
  atomicWriteFile,
  extractExtraCardLines,
  mergeUniqueTerms,
  searchCardRecords,
  slugifyName,
  triggerMatchIndex,
} from './util.js'

export const ENTITIES_DIR = 'entities'
const META_RE = /\s*`\[([^\]]+)\]`\s*$/
const entityHomeCaches = new Map()

function safeStat(targetPath) {
  try {
    return statSync(targetPath)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    throw error
  }
}

function getCacheState(home) {
  const key = resolve(String(home ?? ''))
  let cache = entityHomeCaches.get(key)
  if (!cache) {
    cache = {
      homeKey: key,
      initialized: false,
      dirMtimeMs: null,
      entriesBySlug: new Map(),
      dirtySlugs: new Set(),
      dirty: true,
      generation: 1,
      slugByLowerSlug: new Map(),
      slugByLowerName: new Map(),
      slugByLowerAlias: new Map(),
      orderedList: [],
      activeList: [],
      watchRefCount: 0,
      watcher: null,
    }
    entityHomeCaches.set(key, cache)
  }
  return cache
}

function closeCacheWatcher(cache) {
  if (!cache?.watcher) return
  try {
    cache.watcher.close()
  } catch {}
  cache.watcher = null
}

function ensureWatcherAttached(home, cache) {
  if (!cache || cache.watchRefCount <= 0 || cache.watcher) return
  const dir = entitiesDir(home)
  if (!safeStat(dir)) return
  try {
    const watcher = watch(dir, { persistent: false }, (_eventType, filename) => {
      cache.dirty = true
      cache.generation += 1
      if (typeof filename === 'string' && filename.endsWith('.md')) {
        cache.dirtySlugs.add(filename.slice(0, -3))
      }
      if (!safeStat(dir)) {
        closeCacheWatcher(cache)
      }
    })
    watcher.on('error', () => {
      cache.dirty = true
      closeCacheWatcher(cache)
    })
    cache.watcher = watcher
  } catch {}
}

function rebuildDerivedIndexes(cache) {
  const entries = [...cache.entriesBySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug))
  cache.slugByLowerSlug = new Map()
  cache.slugByLowerName = new Map()
  cache.slugByLowerAlias = new Map()
  cache.orderedList = []
  cache.activeList = []

  for (const entry of entries) {
    const entity = entry.entity
    cache.orderedList.push(entity)
    const lowerSlug = entity.slug.toLowerCase()
    if (!cache.slugByLowerSlug.has(lowerSlug)) cache.slugByLowerSlug.set(lowerSlug, entity.slug)
    const lowerName = entity.name.toLowerCase()
    if (!cache.slugByLowerName.has(lowerName)) cache.slugByLowerName.set(lowerName, entity.slug)
    for (const alias of entity.aliases) {
      const lowerAlias = alias.toLowerCase()
      if (!cache.slugByLowerAlias.has(lowerAlias)) cache.slugByLowerAlias.set(lowerAlias, entity.slug)
    }
    if (entity.status !== 'archived') {
      cache.activeList.push({
        entity,
        triggers: [entity.name, ...entity.aliases],
      })
    }
  }
}

function loadEntryFromFile(dir, file, prev) {
  const slug = file.slice(0, -3)
  const filePath = join(dir, file)
  const st = safeStat(filePath)
  if (!st) return null
  if (prev && !prev.forceReload && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
    return prev
  }
  const raw = readFileSync(filePath, 'utf8')
  return {
    slug,
    mtimeMs: st.mtimeMs,
    size: st.size,
    entity: parseEntityMarkdown(raw, slug),
    forceReload: false,
  }
}

function syncCache(home, { verifyFiles } = {}) {
  const cache = getCacheState(home)
  const dir = entitiesDir(home)
  const dirStat = safeStat(dir)
  if (!dirStat) {
    if (!cache.initialized || cache.entriesBySlug.size > 0 || cache.dirMtimeMs !== null) {
      cache.entriesBySlug.clear()
      cache.dirtySlugs.clear()
      cache.dirMtimeMs = null
      cache.initialized = true
      cache.dirty = false
      cache.generation += 1
      rebuildDerivedIndexes(cache)
    }
    closeCacheWatcher(cache)
    return cache
  }

  ensureWatcherAttached(home, cache)

  const dirChanged = cache.dirMtimeMs !== dirStat.mtimeMs
  const needsFileVerify = verifyFiles === true || (!cache.watcher && verifyFiles !== false)
  if (cache.initialized && !cache.dirty && !dirChanged && !needsFileVerify) {
    return cache
  }

  let changed = false
  if (!cache.initialized || dirChanged || (cache.dirty && cache.dirtySlugs.size === 0)) {
    const files = readdirSync(dir)
      .filter(name => name.endsWith('.md'))
      .sort()
    const nextSlugs = new Set()
    for (const file of files) {
      const slug = file.slice(0, -3)
      nextSlugs.add(slug)
      const prev = cache.entriesBySlug.get(slug)
      const next = loadEntryFromFile(dir, file, prev)
      if (!next) continue
      if (!prev || next !== prev) {
        cache.entriesBySlug.set(slug, next)
        changed = true
      }
    }
    for (const existingSlug of cache.entriesBySlug.keys()) {
      if (!nextSlugs.has(existingSlug)) {
        cache.entriesBySlug.delete(existingSlug)
        changed = true
      }
    }
  } else if (cache.dirty && cache.dirtySlugs.size > 0) {
    for (const slug of cache.dirtySlugs) {
      const prev = cache.entriesBySlug.get(slug)
      const next = loadEntryFromFile(dir, `${slug}.md`, prev ? { ...prev, forceReload: true } : null)
      if (!next) {
        if (prev) {
          cache.entriesBySlug.delete(slug)
          changed = true
        }
      } else {
        cache.entriesBySlug.set(slug, next)
        changed = true
      }
    }
  } else if (needsFileVerify) {
    for (const [slug, prev] of cache.entriesBySlug.entries()) {
      const next = loadEntryFromFile(dir, `${slug}.md`, prev)
      if (!next) {
        cache.entriesBySlug.delete(slug)
        changed = true
      } else if (next !== prev) {
        cache.entriesBySlug.set(slug, next)
        changed = true
      }
    }
  }

  cache.dirtySlugs.clear()
  cache.dirMtimeMs = dirStat.mtimeMs
  cache.initialized = true
  cache.dirty = false

  if (changed || cache.orderedList.length !== cache.entriesBySlug.size) {
    cache.generation += 1
    rebuildDerivedIndexes(cache)
  }
  return cache
}

function writeThroughEntity(home, slug, entity) {
  const cache = getCacheState(home)
  const dir = entitiesDir(home)
  const dirStat = safeStat(dir)
  const fileStat = safeStat(entityPath(home, slug))
  ensureWatcherAttached(home, cache)
  if (fileStat) {
    cache.entriesBySlug.set(slug, {
      slug,
      mtimeMs: fileStat.mtimeMs,
      size: fileStat.size,
      entity,
      forceReload: false,
    })
  } else {
    cache.entriesBySlug.delete(slug)
  }
  cache.dirtySlugs.delete(slug)
  cache.dirMtimeMs = dirStat?.mtimeMs ?? null
  cache.initialized = true
  cache.dirty = false
  cache.generation += 1
  rebuildDerivedIndexes(cache)
}

export function invalidateEntityCache(home, slug) {
  const cache = getCacheState(home)
  cache.generation += 1
  cache.dirty = true
  if (typeof slug === 'string' && slug.trim() !== '') {
    cache.dirtySlugs.add(slug.trim())
  } else {
    cache.dirtySlugs.clear()
    cache.initialized = false
  }
}

export function getEntityCacheGeneration(home) {
  return getCacheState(home).generation
}

export function watchEntitiesDir(home) {
  const cache = getCacheState(home)
  cache.watchRefCount += 1
  ensureWatcherAttached(home, cache)
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    cache.watchRefCount = Math.max(0, cache.watchRefCount - 1)
    if (cache.watchRefCount === 0) {
      closeCacheWatcher(cache)
    }
  }
}

export function entitiesDir(home) {
  return join(home, ENTITIES_DIR)
}

export function entitySlug(name) {
  return slugifyName(name, 'ent')
}

export function entityPath(home, slug) {
  return join(entitiesDir(home), `${slug}.md`)
}

export function parseEntityMarkdown(raw, slug) {
  const lines = String(raw ?? '').split(/\r?\n/)
  let name = slug
  let type = 'general'
  let aliases = []
  let status = 'active'
  const facts = []
  let inFacts = false

  for (const line of lines) {
    const h1 = /^#\s+(.+?)\s*$/.exec(line)
    if (h1 && name === slug) {
      name = h1[1].trim()
      continue
    }
    const h2 = /^##\s+(.+?)\s*$/.exec(line)
    if (h2) {
      inFacts = h2[1].trim() === '事实记录'
      continue
    }
    if (!inFacts) {
      const typeMatch = /^[-*]\s*type:\s*(.+?)\s*$/i.exec(line)
      if (typeMatch) {
        type = typeMatch[1].trim() || 'general'
        continue
      }
      const statusMatch = /^[-*]\s*status:\s*(.+?)\s*$/i.exec(line)
      if (statusMatch) {
        const val = statusMatch[1].trim().toLowerCase()
        status = val === 'archived' ? 'archived' : 'active'
        continue
      }
      const aliasMatch = /^[-*]\s*aliases:\s*(.+?)\s*$/i.exec(line)
      if (aliasMatch) {
        aliases = aliasMatch[1]
          .split(/[,，]/)
          .map(item => item.trim())
          .filter(Boolean)
        continue
      }
      continue
    }

    const bullet = /^[-*]\s+(.+?)\s*$/.exec(line)
    if (!bullet) continue
    const body = bullet[1]
    const metaMatch = META_RE.exec(body)
    const meta = metaMatch ? parseMetaParts(metaMatch[1]) : { pinned: false }
    const content = metaMatch ? body.slice(0, metaMatch.index).trim() : body.trim()
    facts.push({
      id: meta.id,
      content,
      added: meta.added,
      source: meta.source,
      supersedes: meta.supersedes,
      pinned: meta.pinned === true,
      meta,
      rawLine: line,
    })
  }

  return {
    slug,
    name,
    type,
    status,
    aliases: [...new Set(aliases)],
    facts,
    raw: String(raw ?? ''),
  }
}

export function serializeEntityMarkdown(entity) {
  const status = entity.status === 'archived' ? 'archived' : 'active'
  const lines = [
    `# ${entity.name}`,
    '',
    `- type: ${entity.type || 'general'}`,
    `- status: ${status}`,
    `- aliases: ${(entity.aliases ?? []).join(', ')}`,
    '',
    '## 事实记录',
  ]
  for (const fact of entity.facts ?? []) {
    if (fact.rawOnly) {
      lines.push(fact.rawLine)
      continue
    }
    const metaText = formatProfileMeta({
      id: fact.id,
      added: fact.added,
      source: fact.source,
      supersedes: fact.supersedes,
      pinned: fact.pinned === true,
    })
    lines.push(`- ${String(fact.content).trim()}${metaText}`)
  }
  return `${lines.join('\n').replace(/\n+$/, '')}\n`
}

export function listEntities(home, { verifyFiles } = {}) {
  const cache = syncCache(home, { verifyFiles })
  return [...cache.orderedList]
}

function entityMatchesQuery(ent, lower, targetSlug) {
  return (
    ent.slug.toLowerCase() === lower
    || ent.slug === targetSlug
    || ent.name.toLowerCase() === lower
    || ent.aliases.some(alias => alias.toLowerCase() === lower)
  )
}

export function readEntity(home, nameOrSlug) {
  const query = String(nameOrSlug ?? '').trim()
  if (query === '') return undefined
  const lower = query.toLowerCase()
  const targetSlug = entitySlug(query)
  const cache = syncCache(home, { verifyFiles: false })

  const candidateSlug = (
    cache.slugByLowerSlug.get(lower)
    ?? (cache.entriesBySlug.has(targetSlug) ? targetSlug : undefined)
    ?? cache.slugByLowerName.get(lower)
    ?? cache.slugByLowerAlias.get(lower)
    ?? targetSlug
  )

  if (candidateSlug) {
    const filePath = entityPath(home, candidateSlug)
    const st = safeStat(filePath)
    if (!st) {
      if (cache.entriesBySlug.has(candidateSlug)) {
        cache.entriesBySlug.delete(candidateSlug)
        cache.generation += 1
        rebuildDerivedIndexes(cache)
      }
    } else {
      const prev = cache.entriesBySlug.get(candidateSlug)
      if (!prev || prev.mtimeMs !== st.mtimeMs || prev.size !== st.size || cache.dirtySlugs.has(candidateSlug)) {
        const raw = readFileSync(filePath, 'utf8')
        const parsed = parseEntityMarkdown(raw, candidateSlug)
        cache.entriesBySlug.set(candidateSlug, {
          slug: candidateSlug,
          mtimeMs: st.mtimeMs,
          size: st.size,
          entity: parsed,
          forceReload: false,
        })
        cache.dirtySlugs.delete(candidateSlug)
        cache.generation += 1
        rebuildDerivedIndexes(cache)
        if (entityMatchesQuery(parsed, lower, targetSlug)) {
          return parsed
        }
      } else if (entityMatchesQuery(prev.entity, lower, targetSlug)) {
        return prev.entity
      }
    }
  }

  const verified = syncCache(home, { verifyFiles: true })
  return verified.orderedList.find(ent => entityMatchesQuery(ent, lower, targetSlug))
}

function nextFactId(facts) {
  let maxNum = 0
  for (const fact of facts) {
    const m = /^ent_(\d+)$/.exec(fact.id ?? '')
    if (m) maxNum = Math.max(maxNum, Number(m[1]))
  }
  return `ent_${String(maxNum + 1).padStart(2, '0')}`
}

export async function upsertEntity(home, options) {
  const rawName = String(options?.name ?? '').trim()
  if (rawName === '') {
    return { ok: false, reason: 'NAME_REQUIRED' }
  }

  const op = options.op ?? 'add'
  const rawContent = String(options.content ?? '').trim()
  if (op !== 'retire' && rawContent !== '') {
    const secret = detectSecret(rawContent)
    if (secret.detected) {
      return { ok: false, reason: secret.code, kind: secret.kind, message: secret.message }
    }
    if (options.blockPromptInjection !== false) {
      const inj = detectPromptInjection(`${rawName}\n${rawContent}`)
      if (inj.detected) {
        return { ok: false, reason: inj.code, kind: inj.kind, message: inj.message }
      }
    }
  }

  const existing = readEntity(home, rawName)
  const slug = existing?.slug ?? entitySlug(rawName)
  const entity = existing
    ? { ...existing, facts: [...existing.facts], aliases: [...existing.aliases] }
    : { slug, name: rawName, type: 'general', status: 'active', aliases: [], facts: [] }

  if (typeof options.type === 'string' && options.type.trim() !== '') {
    entity.type = options.type.trim()
  }
  if (options.status === 'active' || options.status === 'archived') {
    entity.status = options.status
  }
  if (Array.isArray(options.aliases)) {
    entity.aliases = mergeUniqueTerms(entity.aliases, options.aliases)
  }

  let factId

  if (op === 'add') {
    const content = String(options.content ?? '').trim()
    if (content !== '') {
      factId = options.id || nextFactId(entity.facts)
      entity.facts.push({
        id: factId,
        content,
        added: options.added || '',
        source: options.source || 'manual',
        supersedes: options.supersedes || options.supersedesId || undefined,
        pinned: options.pinned === true,
      })
    }
  } else if (op === 'replace' || op === 'retire') {
    const targetId = options.targetId || options.supersedesId
    const idx = entity.facts.findIndex(f => f.id === targetId)
    if (idx === -1) {
      return { ok: false, reason: 'TARGET_NOT_FOUND', targetId }
    }
    const target = entity.facts[idx]
    if (target.pinned && !options.allowPinned) {
      return { ok: false, reason: 'PINNED_PROTECTED', targetId }
    }
    if (op === 'retire') {
      entity.facts.splice(idx, 1)
      factId = targetId
    } else {
      const content = String(options.content ?? '').trim()
      if (content === '') return { ok: false, reason: 'CONTENT_REQUIRED' }
      factId = options.id || nextFactId(entity.facts)
      entity.facts[idx] = {
        id: factId,
        content,
        added: options.added || target.added || '',
        source: options.source || target.source || 'manual',
        supersedes: target.id,
        pinned: options.pinned === true || target.pinned,
      }
    }
  } else {
    return { ok: false, reason: `UNSUPPORTED_OP:${op}` }
  }

  const markdown = serializeEntityMarkdown(entity)
  await atomicWriteFile(entityPath(home, slug), markdown)
  const saved = parseEntityMarkdown(markdown, slug)
  writeThroughEntity(home, slug, saved)
  return { ok: true, slug, factId, entity: saved }
}

export async function deleteEntity(home, nameOrSlug, { force = false } = {}) {
  const entity = readEntity(home, nameOrSlug)
  if (!entity) return { ok: false, reason: 'NOT_FOUND' }
  if (!force && entity.facts.some(f => f.pinned)) {
    return { ok: false, reason: 'PINNED_PROTECTED', slug: entity.slug }
  }
  try {
    unlinkSync(entityPath(home, entity.slug))
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  writeThroughEntity(home, entity.slug, null)
  return { ok: true, slug: entity.slug }
}

export function matchEntitiesInText(home, text) {
  const input = String(text ?? '')
  if (input.trim() === '') return []
  const lowerText = input.toLowerCase()
  const cache = syncCache(home)
  const matched = []

  for (const { entity, triggers } of cache.activeList) {
    let bestIndex = -1
    let bestTrigger
    for (const trigger of triggers) {
      const idx = triggerMatchIndex(trigger, input, lowerText)
      if (idx !== -1 && (bestIndex === -1 || idx < bestIndex)) {
        bestIndex = idx
        bestTrigger = trigger
      }
    }
    if (bestIndex !== -1) {
      matched.push({ entity, matchedTrigger: bestTrigger, matchIndex: bestIndex })
    }
  }
  return matched.sort((a, b) => a.matchIndex - b.matchIndex || a.entity.slug.localeCompare(b.entity.slug))
}

export function formatEntityCardForPrompt(entity) {
  const aliasNote = entity.aliases.length > 0 ? `；别名：${entity.aliases.join(', ')}` : ''
  const header = `### 实体：${entity.name}（${entity.type}${aliasNote}）`
  const body = entity.facts.length > 0
    ? entity.facts.map(f => `- ${f.content}${f.source ? `（来源: ${f.source}）` : ''}`)
    : ['- （暂无详细事实记录）']
  return [header, ...body].join('\n')
}

export async function redactEntitiesForForget(home, { anchors = [], keyword, todayDate } = {}) {
  const anchorSet = new Set(anchors.filter(Boolean))
  const lowerKeyword = typeof keyword === 'string' && keyword.trim() !== '' ? keyword.trim().toLowerCase() : undefined
  if (anchorSet.size === 0 && lowerKeyword === undefined) return { updatedEntities: [] }

  const updatedEntities = []
  const markerText = `[已按用户要求遗忘 · ${todayDate}]`

  for (const entity of listEntities(home)) {
    let changed = false
    const nextFacts = entity.facts.map((fact) => {
      const hitAnchor = [...anchorSet].some(a => fact.rawLine.includes(a))
      const hitKeyword = lowerKeyword !== undefined && fact.content.toLowerCase().includes(lowerKeyword)
      if (!hitAnchor && !hitKeyword) return fact
      changed = true
      return {
        rawOnly: true,
        rawLine: `- ${markerText}`,
        pinned: false,
      }
    })
    if (changed) {
      const nextRaw = serializeEntityMarkdown({ ...entity, facts: nextFacts })
      await atomicWriteFile(entityPath(home, entity.slug), nextRaw)
      writeThroughEntity(home, entity.slug, parseEntityMarkdown(nextRaw, entity.slug))
      updatedEntities.push(entity.slug)
    }
  }

  return { updatedEntities }
}

export function searchEntities(home, { query = '', limit = 10 } = {}) {
  return searchCardRecords(listEntities(home), {
    query,
    limit,
    buildHeaderLower: entity => [entity.name, entity.slug, entity.type, ...entity.aliases].filter(Boolean).join(' ').toLowerCase(),
    buildBodyItems: entity => [
      ...entity.facts.map(fact => ({
        content: fact.content,
        entryId: fact.id || null,
        source: fact.source || '',
        added: fact.added || '',
      })),
      ...extractExtraCardLines(entity.raw, '事实记录', /^[-*]\s*(?:type|status|aliases):/i).map(line => ({
        content: line,
      })),
    ],
    formatFallbackSummary: (entity) => {
      const aliasPart = entity.aliases.length > 0 ? `; aliases: ${entity.aliases.join(', ')}` : ''
      const preview = entity.facts[0]?.content ? ` — ${entity.facts[0].content}` : ''
      return `(${entity.type}${aliasPart})${preview}`
    },
    toHit: (entity, score) => ({
      kind: 'entity',
      slug: entity.slug,
      name: entity.name,
      type: entity.type,
      ...score,
    }),
  })
}
