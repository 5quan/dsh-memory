import { readdirSync, readFileSync, statSync, unlinkSync, watch } from 'node:fs'
import { join, resolve } from 'node:path'
import { computeContentHash, detectPromptInjection, detectSecret } from './guard.js'
import { formatProfileMeta, parseMetaParts } from './profile.js'
import {
  atomicWriteFile,
  extractExtraCardLines,
  mergeUniqueTerms,
  searchCardRecords,
  slugifyName,
  triggerMatchIndex,
} from './util.js'

export const LESSONS_DIR = 'lessons'
const META_RE = /\s*`\[([^\]]+)\]`\s*$/
const lessonHomeCaches = new Map()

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
  let cache = lessonHomeCaches.get(key)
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
      orderedList: [],
      activeList: [],
      watchRefCount: 0,
      watcher: null,
    }
    lessonHomeCaches.set(key, cache)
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
  const dir = lessonsDir(home)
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
  cache.orderedList = []
  cache.activeList = []

  for (const entry of entries) {
    const lesson = entry.lesson
    cache.orderedList.push(lesson)
    const lowerSlug = lesson.slug.toLowerCase()
    if (!cache.slugByLowerSlug.has(lowerSlug)) cache.slugByLowerSlug.set(lowerSlug, lesson.slug)
    const lowerName = lesson.name.toLowerCase()
    if (!cache.slugByLowerName.has(lowerName)) cache.slugByLowerName.set(lowerName, lesson.slug)
    if (lesson.status !== 'archived') {
      cache.activeList.push({
        lesson,
        triggers: mergeUniqueTerms([lesson.name], [...lesson.triggers, ...lesson.tags]),
        lowerTagMap: new Map(lesson.tags.map(tag => [tag.toLowerCase(), tag])),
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
    lesson: parseLessonMarkdown(raw, slug),
    forceReload: false,
  }
}

function syncCache(home, { verifyFiles } = {}) {
  const cache = getCacheState(home)
  const dir = lessonsDir(home)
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

function writeThroughLesson(home, slug, lesson) {
  const cache = getCacheState(home)
  const dir = lessonsDir(home)
  const dirStat = safeStat(dir)
  const fileStat = safeStat(lessonPath(home, slug))
  ensureWatcherAttached(home, cache)
  if (fileStat) {
    cache.entriesBySlug.set(slug, {
      slug,
      mtimeMs: fileStat.mtimeMs,
      size: fileStat.size,
      lesson,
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

export function invalidateLessonCache(home, slug) {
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

export function getLessonCacheGeneration(home) {
  return getCacheState(home).generation
}

export function watchLessonsDir(home) {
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

export function lessonsDir(home) {
  return join(home, LESSONS_DIR)
}

export function lessonSlug(name) {
  return slugifyName(name, 'les')
}

export function lessonPath(home, slug) {
  return join(lessonsDir(home), `${slug}.md`)
}

function splitTermList(raw) {
  return mergeUniqueTerms([], String(raw ?? '').split(/[,，]/))
}

export function parseLessonMarkdown(raw, slug) {
  const lines = String(raw ?? '').split(/\r?\n/)
  let name = slug
  let status = 'active'
  let tags = []
  let triggers = []
  const entries = []
  let inEntries = false

  for (const line of lines) {
    const h1 = /^#\s+(.+?)\s*$/.exec(line)
    if (h1 && name === slug) {
      name = h1[1].trim()
      continue
    }
    const h2 = /^##\s+(.+?)\s*$/.exec(line)
    if (h2) {
      inEntries = h2[1].trim() === '避坑条目'
      continue
    }
    if (!inEntries) {
      const statusMatch = /^[-*]\s*status:\s*(.+?)\s*$/i.exec(line)
      if (statusMatch) {
        status = statusMatch[1].trim().toLowerCase() === 'archived' ? 'archived' : 'active'
        continue
      }
      const tagsMatch = /^[-*]\s*tags:\s*(.+?)\s*$/i.exec(line)
      if (tagsMatch) {
        tags = splitTermList(tagsMatch[1])
        continue
      }
      const triggersMatch = /^[-*]\s*triggers:\s*(.+?)\s*$/i.exec(line)
      if (triggersMatch) {
        triggers = splitTermList(triggersMatch[1])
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
    entries.push({
      id: meta.id,
      content,
      added: meta.added,
      source: meta.source,
      supersedes: meta.supersedes,
      expires: meta.expires,
      pinned: meta.pinned === true,
      meta,
      rawLine: line,
    })
  }

  return {
    slug,
    name,
    status,
    tags,
    triggers,
    entries,
    raw: String(raw ?? ''),
  }
}

export function serializeLessonMarkdown(lesson) {
  const status = lesson.status === 'archived' ? 'archived' : 'active'
  const lines = [
    `# ${lesson.name}`,
    '',
    `- status: ${status}`,
    `- tags: ${(lesson.tags ?? []).join(', ')}`,
    `- triggers: ${(lesson.triggers ?? []).join(', ')}`,
    '',
    '## 避坑条目',
  ]
  for (const entry of lesson.entries ?? []) {
    if (entry.rawOnly) {
      lines.push(entry.rawLine)
      continue
    }
    const metaText = formatProfileMeta({
      id: entry.id,
      added: entry.added,
      source: entry.source,
      supersedes: entry.supersedes,
      expires: entry.expires,
      pinned: entry.pinned === true,
    })
    lines.push(`- ${String(entry.content).trim()}${metaText}`)
  }
  return `${lines.join('\n').replace(/\n+$/, '')}\n`
}

export function listLessons(home, { verifyFiles } = {}) {
  const cache = syncCache(home, { verifyFiles })
  return [...cache.orderedList]
}

function lessonMatchesQuery(lesson, lower, targetSlug) {
  return (
    lesson.slug.toLowerCase() === lower
    || lesson.slug === targetSlug
    || lesson.name.toLowerCase() === lower
  )
}

export function readLesson(home, nameOrSlug) {
  const query = String(nameOrSlug ?? '').trim()
  if (query === '') return undefined
  const lower = query.toLowerCase()
  const targetSlug = lessonSlug(query)
  const cache = syncCache(home, { verifyFiles: false })

  const candidateSlug = (
    cache.slugByLowerSlug.get(lower)
    ?? (cache.entriesBySlug.has(targetSlug) ? targetSlug : undefined)
    ?? cache.slugByLowerName.get(lower)
    ?? targetSlug
  )

  if (candidateSlug) {
    const filePath = lessonPath(home, candidateSlug)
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
        const parsed = parseLessonMarkdown(raw, candidateSlug)
        cache.entriesBySlug.set(candidateSlug, {
          slug: candidateSlug,
          mtimeMs: st.mtimeMs,
          size: st.size,
          lesson: parsed,
          forceReload: false,
        })
        cache.dirtySlugs.delete(candidateSlug)
        cache.generation += 1
        rebuildDerivedIndexes(cache)
        if (lessonMatchesQuery(parsed, lower, targetSlug)) {
          return parsed
        }
      } else if (lessonMatchesQuery(prev.lesson, lower, targetSlug)) {
        return prev.lesson
      }
    }
  }

  const verified = syncCache(home, { verifyFiles: true })
  return verified.orderedList.find(lesson => lessonMatchesQuery(lesson, lower, targetSlug))
}

function nextLessonEntryId(entries) {
  let maxNum = 0
  for (const entry of entries) {
    const m = /^les_(\d+)$/.exec(entry.id ?? '')
    if (m) maxNum = Math.max(maxNum, Number(m[1]))
  }
  return `les_${String(maxNum + 1).padStart(2, '0')}`
}

function normalizeExpires(rawExpires, fallback) {
  if (rawExpires === undefined) return fallback
  const clean = typeof rawExpires === 'string' ? rawExpires.trim() : ''
  return /^\d{4}-\d{2}-\d{2}$/.test(clean) ? clean : undefined
}

export async function upsertLesson(home, options) {
  const rawName = String(options?.name ?? '').trim()
  if (rawName === '') {
    return { ok: false, reason: 'NAME_REQUIRED' }
  }

  const op = options?.op ?? 'add'
  const rawContent = String(options?.content ?? '').trim()
  if (rawContent !== '' && op !== 'retire') {
    const secret = detectSecret(rawContent)
    if (secret.detected) {
      return {
        ok: false,
        reason: secret.code,
        kind: secret.kind,
        message: secret.message,
      }
    }
    if (options?.blockPromptInjection !== false) {
      const inj = detectPromptInjection(`${rawName}\n${rawContent}`)
      if (inj.detected) {
        return {
          ok: false,
          reason: inj.code,
          kind: inj.kind,
          message: inj.message,
        }
      }
    }
  }

  const existing = readLesson(home, rawName)
  const slug = existing?.slug ?? lessonSlug(rawName)
  const lesson = existing
    ? {
      ...existing,
      tags: [...existing.tags],
      triggers: [...existing.triggers],
      entries: [...existing.entries],
    }
    : { slug, name: rawName, status: 'active', tags: [], triggers: [], entries: [] }

  if (options?.status === 'active' || options?.status === 'archived') {
    lesson.status = options.status
  }

  if (Array.isArray(options?.tags)) {
    lesson.tags = mergeUniqueTerms(lesson.tags, options.tags)
  }
  if (Array.isArray(options?.triggers)) {
    lesson.triggers = mergeUniqueTerms(lesson.triggers, options.triggers)
  }

  let entryId
  if (op === 'add') {
    if (rawContent !== '') {
      const incomingHash = computeContentHash(rawContent)
      const dup = incomingHash && options?.allowDuplicate !== true
        ? lesson.entries.find(e => !e.rawOnly && computeContentHash(e.content) === incomingHash)
        : undefined
      if (dup) {
        return {
          ok: true,
          slug,
          entryId: dup.id,
          duplicate: true,
          lesson: existing ?? parseLessonMarkdown(serializeLessonMarkdown(lesson), slug),
        }
      }
      entryId = options?.id || nextLessonEntryId(lesson.entries)
      lesson.entries.push({
        id: entryId,
        content: rawContent,
        added: options?.added || '',
        source: options?.source || 'manual',
        supersedes: options?.supersedes || options?.supersedesId || undefined,
        expires: normalizeExpires(options?.expires),
        pinned: options?.pinned === true,
      })
    }
  } else if (op === 'replace' || op === 'retire') {
    const targetId = options?.targetId || options?.supersedesId
    const idx = lesson.entries.findIndex(e => e.id === targetId)
    if (idx === -1) {
      return { ok: false, reason: 'TARGET_NOT_FOUND', targetId }
    }
    const target = lesson.entries[idx]
    if (target.pinned && !options?.allowPinned) {
      return { ok: false, reason: 'PINNED_PROTECTED', targetId }
    }
    if (op === 'retire') {
      lesson.entries.splice(idx, 1)
      entryId = targetId
    } else {
      if (rawContent === '') return { ok: false, reason: 'CONTENT_REQUIRED' }
      entryId = options?.id || nextLessonEntryId(lesson.entries)
      lesson.entries[idx] = {
        id: entryId,
        content: rawContent,
        added: options?.added || target.added || '',
        source: options?.source || target.source || 'manual',
        supersedes: target.id,
        expires: normalizeExpires(options?.expires, target.expires),
        pinned: options?.pinned === true || target.pinned,
      }
    }
  } else {
    return { ok: false, reason: `UNSUPPORTED_OP:${op}` }
  }

  const markdown = serializeLessonMarkdown(lesson)
  await atomicWriteFile(lessonPath(home, slug), markdown)
  const saved = parseLessonMarkdown(markdown, slug)
  writeThroughLesson(home, slug, saved)
  return { ok: true, slug, entryId, lesson: saved }
}

export async function deleteLesson(home, nameOrSlug, { force = false } = {}) {
  const lesson = readLesson(home, nameOrSlug)
  if (!lesson) return { ok: false, reason: 'NOT_FOUND' }
  if (!force && lesson.entries.some(e => e.pinned)) {
    return { ok: false, reason: 'PINNED_PROTECTED', slug: lesson.slug }
  }
  try {
    unlinkSync(lessonPath(home, lesson.slug))
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  writeThroughLesson(home, lesson.slug, null)
  return { ok: true, slug: lesson.slug }
}

export function matchLessonsInText(home, text, { tags = [] } = {}) {
  const input = String(text ?? '')
  const hasText = input.trim() !== ''
  const lowerText = hasText ? input.toLowerCase() : ''

  const requestedTagSet = new Set(
    (Array.isArray(tags) ? tags : [])
      .map(t => String(t ?? '').trim().toLowerCase())
      .filter(Boolean),
  )
  if (!hasText && requestedTagSet.size === 0) return []

  const cache = syncCache(home)
  const matched = []

  for (const { lesson, triggers, lowerTagMap } of cache.activeList) {
    let bestIndex = -1
    let bestTrigger
    if (hasText) {
      for (const trigger of triggers) {
        const idx = triggerMatchIndex(trigger, input, lowerText)
        if (idx !== -1 && (bestIndex === -1 || idx < bestIndex)) {
          bestIndex = idx
          bestTrigger = trigger
        }
      }
    }

    const matchedTags = []
    if (requestedTagSet.size > 0) {
      for (const [lowerTag, tag] of lowerTagMap.entries()) {
        if (requestedTagSet.has(lowerTag)) matchedTags.push(tag)
      }
    }

    if (bestIndex !== -1 || matchedTags.length > 0) {
      matched.push({
        lesson,
        matchedTrigger: bestTrigger,
        matchIndex: bestIndex,
        matchedTags,
      })
    }
  }

  return matched.sort((a, b) => {
    const aDual = a.matchedTags.length > 0 && a.matchIndex !== -1 ? 1 : 0
    const bDual = b.matchedTags.length > 0 && b.matchIndex !== -1 ? 1 : 0
    if (bDual !== aDual) return bDual - aDual
    if (b.matchedTags.length !== a.matchedTags.length) return b.matchedTags.length - a.matchedTags.length
    const aHasIdx = a.matchIndex !== -1 ? 1 : 0
    const bHasIdx = b.matchIndex !== -1 ? 1 : 0
    if (bHasIdx !== aHasIdx) return bHasIdx - aHasIdx
    if (a.matchIndex !== b.matchIndex) return a.matchIndex - b.matchIndex
    return a.lesson.slug.localeCompare(b.lesson.slug)
  })
}

export function formatLessonCardForPrompt(lesson) {
  const metaParts = []
  if (lesson.tags.length > 0) metaParts.push(`tags: ${lesson.tags.join(', ')}`)
  if (lesson.triggers.length > 0) metaParts.push(`触发词: ${lesson.triggers.join(', ')}`)
  const metaSuffix = metaParts.length > 0 ? `（${metaParts.join('；')}）` : ''
  const header = `### 避坑经验：${lesson.name}${metaSuffix}`
  const body = lesson.entries.length > 0
    ? lesson.entries.map((entry) => {
      const notes = []
      if (entry.source) notes.push(`来源: ${entry.source}`)
      if (entry.expires) notes.push(`有效期至: ${entry.expires}`)
      return `- ${entry.content}${notes.length > 0 ? `（${notes.join('；')}）` : ''}`
    })
    : ['- （暂无具体避坑条目）']
  return [header, ...body].join('\n')
}

export async function redactLessonsForForget(home, { anchors = [], keyword, force = false, todayDate } = {}) {
  const anchorSet = new Set((anchors ?? []).filter(Boolean))
  const lowerKeyword = typeof keyword === 'string' && keyword.trim() !== '' ? keyword.trim().toLowerCase() : undefined
  if (anchorSet.size === 0 && lowerKeyword === undefined) {
    return { updatedLessons: [], skippedPinnedIds: [] }
  }

  const updatedLessons = []
  const skippedPinnedIds = []
  const markerText = `[已按用户要求遗忘 · ${todayDate}]`

  for (const lesson of listLessons(home)) {
    let changed = false
    const nextEntries = lesson.entries.map((entry) => {
      const hitAnchor = [...anchorSet].some(a => entry.rawLine?.includes(a))
      const hitKeyword = lowerKeyword !== undefined && entry.content.toLowerCase().includes(lowerKeyword)
      if (!hitAnchor && !hitKeyword) return entry
      if (entry.pinned && !force) {
        skippedPinnedIds.push(entry.id ? `${lesson.slug}:${entry.id}` : lesson.slug)
        return entry
      }
      changed = true
      return {
        rawOnly: true,
        rawLine: `- ${markerText}`,
        pinned: false,
      }
    })
    if (changed) {
      const nextRaw = serializeLessonMarkdown({ ...lesson, entries: nextEntries })
      await atomicWriteFile(lessonPath(home, lesson.slug), nextRaw)
      writeThroughLesson(home, lesson.slug, parseLessonMarkdown(nextRaw, lesson.slug))
      updatedLessons.push(lesson.slug)
    }
  }

  return { updatedLessons, skippedPinnedIds }
}

export function searchLessons(home, { query = '', limit = 10 } = {}) {
  return searchCardRecords(listLessons(home), {
    query,
    limit,
    buildHeaderLower: lesson => [lesson.name, lesson.slug, ...lesson.tags, ...lesson.triggers].filter(Boolean).join(' ').toLowerCase(),
    buildBodyItems: lesson => [
      ...lesson.entries.map(entry => ({
        content: entry.content,
        entryId: entry.id || null,
        source: entry.source || '',
        added: entry.added || '',
      })),
      ...extractExtraCardLines(lesson.raw, '避坑条目', /^[-*]\s*(?:status|tags|triggers):/i).map(line => ({
        content: line,
      })),
    ],
    formatFallbackSummary: (lesson) => {
      const metaParts = []
      if (lesson.tags.length > 0) metaParts.push(`tags: ${lesson.tags.join(', ')}`)
      if (lesson.triggers.length > 0) metaParts.push(`triggers: ${lesson.triggers.join(', ')}`)
      const metaText = metaParts.length > 0 ? `(${metaParts.join('; ')})` : '(lesson)'
      const preview = lesson.entries[0]?.content ? ` — ${lesson.entries[0].content}` : ''
      return `${metaText}${preview}`
    },
    toHit: (lesson, score) => ({
      kind: 'lesson',
      slug: lesson.slug,
      name: lesson.name,
      tags: [...lesson.tags],
      ...score,
    }),
  })
}
