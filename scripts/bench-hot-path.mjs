import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createBufferApi } from '../src/buffer.js'
import { normalizeConfig } from '../src/config.js'
import * as entityApi from '../src/entities.js'
import * as journalApi from '../src/journal.js'
import * as lessonApi from '../src/lessons.js'
import * as profileApi from '../src/profile.js'
import { createMemoryStore } from '../src/store.js'
import { createLocalEmbedder, createVectorApi, decodeFloat32, encodeFloat32 } from '../src/vector.js'

function formatDateOffset(baseUtcMs, dayOffset) {
  return new Date(baseUtcMs + dayOffset * 86_400_000).toISOString().slice(0, 10)
}

function measureMs(iters, fn) {
  const start = performance.now()
  for (let i = 0; i < iters; i += 1) fn(i)
  return (performance.now() - start) / iters
}

async function measureAsyncMs(iters, fn) {
  const start = performance.now()
  for (let i = 0; i < iters; i += 1) await fn(i)
  return (performance.now() - start) / iters
}

function legacyFullJsonlFold(dir) {
  const byId = new Map()
  const files = readdirSync(join(dir, 'buffer'))
    .filter(name => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
    .sort()
  for (const name of files) {
    const raw = readFileSync(join(dir, 'buffer', name), 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const evt = JSON.parse(trimmed)
      if (evt.event === 'create') {
        byId.set(evt.id, { ...evt, status: evt.status ?? 'pending' })
      } else if (evt.event === 'status') {
        const cur = byId.get(evt.id)
        if (cur && typeof evt.status === 'string') cur.status = evt.status
      }
    }
  }
  return [...byId.values()]
}

function legacyReadAndParseAllEntities(dir) {
  const entDir = join(dir, 'entities')
  return readdirSync(entDir)
    .filter(name => name.endsWith('.md'))
    .sort()
    .map(file => entityApi.parseEntityMarkdown(readFileSync(join(entDir, file), 'utf8'), file.slice(0, -3)))
}

function legacyReadAndParseAllLessons(dir) {
  const lesDir = join(dir, 'lessons')
  return readdirSync(lesDir)
    .filter(name => name.endsWith('.md'))
    .sort()
    .map(file => lessonApi.parseLessonMarkdown(readFileSync(join(lesDir, file), 'utf8'), file.slice(0, -3)))
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-bench-'))
  const baseMs = Date.UTC(2026, 0, 1)
  const nowMs = Date.UTC(2026, 11, 31, 9, 0, 0)
  const clock = { now: () => nowMs }
  const config = normalizeConfig({ home: dir, timeZone: 'Asia/Shanghai' })

  let store
  let stopEntWatch
  let stopLesWatch

  try {
    // 1. Seed 365 days x 5 buffer items (1,825 items; last 2 days keep pending items)
    mkdirSync(join(dir, 'buffer'), { recursive: true })
    for (let day = 0; day < 365; day += 1) {
      const logicalDate = formatDateOffset(baseMs, day)
      const lines = []
      const isTailPending = day >= 363
      for (let k = 0; k < 5; k += 1) {
        const id = `buf_${logicalDate.replaceAll('-', '')}_${String(k).padStart(4, '0')}`
        lines.push(JSON.stringify({
          event: 'create',
          id,
          logical_date: logicalDate,
          created_at: `${logicalDate}T09:00:00.000Z`,
          scope: 'default',
          source_type: 'extracted',
          target: k === 0 ? 'profile' : 'note',
          op: 'add',
          section: '其他长期事实',
          content: `Benchmark memory item #${day}-${k} for deployment, sqlite, and rollout cadence.`,
          supersedes_id: null,
          anchor: `chat://${logicalDate}#main#${k + 1}`,
          pinned: false,
        }))
        if (!isTailPending) {
          lines.push(JSON.stringify({
            event: 'status',
            id,
            status: k % 4 === 0 ? 'committed' : 'rejected',
            at: `${logicalDate}T22:00:00.000Z`,
            by: 'system',
            reason: 'rolled over',
          }))
        }
      }
      writeFileSync(join(dir, 'buffer', `${logicalDate}.jsonl`), `${lines.join('\n')}\n`, 'utf8')
    }

    // 2. Seed 200 entity cards, 200 lesson cards, 30 journals, and PROFILE.md
    mkdirSync(join(dir, 'entities'), { recursive: true })
    mkdirSync(join(dir, 'lessons'), { recursive: true })
    for (let i = 0; i < 200; i += 1) {
      const name = `ServiceNode-${String(i).padStart(3, '0')}`
      const md = entityApi.serializeEntityMarkdown({
        slug: entityApi.entitySlug(name),
        name,
        type: 'service',
        status: 'active',
        aliases: [`Alias-${i}`, `Svc-${i}`],
        facts: [{ id: 'ent_01', content: `Runs behind reverse proxy on port ${8000 + i}.`, added: '2026-10-01', source: 'manual', pinned: false }],
      })
      writeFileSync(entityApi.entityPath(dir, entityApi.entitySlug(name)), md, 'utf8')

      const lName = `RunbookRule-${String(i).padStart(3, '0')}`
      const lMd = lessonApi.serializeLessonMarkdown({
        slug: lessonApi.lessonSlug(lName),
        name: lName,
        status: 'active',
        tags: ['ops', `tag-${i % 10}`],
        triggers: [`trigger-${i}`],
        entries: [{ id: 'les_01', content: `Always snapshot database before migration step ${i}.`, added: '2026-10-01', source: 'manual', pinned: false }],
      })
      writeFileSync(lessonApi.lessonPath(dir, lessonApi.lessonSlug(lName)), lMd, 'utf8')
    }
    for (let j = 0; j < 30; j += 1) {
      const d = formatDateOffset(baseMs, 330 + j)
      await journalApi.writeJournalAtomic(dir, d, `# ${d} 日报\n\n## 发生了什么\n- Verified rollout for cluster ${j}.\n`)
    }
    await profileApi.applyProfileMutation(dir, {
      op: 'add',
      section: '重要规则',
      content: 'Benchmark baseline profile constraint',
      added: '2026-12-01',
      source: 'manual',
    })

    // Initialize SQLite store + watchers + initial backfill/vector sync
    store = createMemoryStore(join(dir, 'archive.sqlite'))
    const bufferApi = createBufferApi({ home: dir, config, store, profileApi, lessonApi, clock })
    bufferApi.listItems({ scope: 'default', statuses: ['pending'] }) // trigger one-time backfill

    stopEntWatch = entityApi.watchEntitiesDir(dir)
    stopLesWatch = lessonApi.watchLessonsDir(dir)
    entityApi.listEntities(dir) // warm entity cache
    lessonApi.listLessons(dir) // warm lesson cache

    const vectorApi = createVectorApi({
      config,
      store,
      journalApi,
      entityApi,
      lessonApi,
      profileApi,
      clock,
    })
    vectorApi.syncIndex({ scope: 'default' })
    vectorApi.search({ query: 'rollout health check', limit: 5, autoSync: true }) // warm decoded cache

    const sampleText = 'Please verify ServiceNode-042 and trigger-150 deployment health check'
    const emb = createLocalEmbedder({ dimensions: 128 })

    // Run benchmarks
    const results = []
    {
      const base = measureMs(20, () => legacyFullJsonlFold(dir).filter(i => i.scope === 'default' && i.status === 'pending'))
      const opt = measureMs(200, () => bufferApi.listItems({ scope: 'default', statuses: ['pending'] }))
      results.push({ name: 'buffer list pending (365d / 1825 items)', base, opt })
    }
    {
      const targetAnchor = 'chat://2026-12-30#main#1'
      const base = measureMs(20, () => legacyFullJsonlFold(dir).some(i => i.anchor === targetAnchor && i.status !== 'rejected'))
      const opt = measureMs(500, () => bufferApi.hasAnchor(targetAnchor, { scope: 'default' }))
      results.push({ name: 'buffer hasAnchor (365d)', base, opt })
    }
    {
      const base = measureMs(15, () => {
        const items = legacyFullJsonlFold(dir)
        return items.some(i => i.status === 'pending' && i.content.includes('Benchmark memory item #364-0'))
      })
      const opt = await measureAsyncMs(15, async () => bufferApi.appendCreate({
        logicalDate: '2026-12-31',
        scope: 'default',
        target: 'profile',
        section: '其他长期事实',
        content: 'Benchmark memory item #364-0 for deployment, sqlite, and rollout cadence.',
        anchor: 'chat://2026-12-31#main#9',
      }))
      results.push({ name: 'buffer appendCreate dedup (365d)', base, opt })
    }
    {
      const base = measureMs(30, () => {
        const ents = legacyReadAndParseAllEntities(dir)
        return ents.filter(e => sampleText.toLowerCase().includes(e.name.toLowerCase()))
      })
      const opt = measureMs(500, () => entityApi.matchEntitiesInText(dir, sampleText))
      results.push({ name: 'entities matchEntitiesInText (200 cards)', base, opt })
    }
    {
      const base = measureMs(30, () => {
        const les = legacyReadAndParseAllLessons(dir)
        return les.filter(l => l.triggers.some(tr => sampleText.includes(tr)))
      })
      const opt = measureMs(500, () => lessonApi.matchLessonsInText(dir, sampleText))
      results.push({ name: 'lessons matchLessonsInText (200 cards)', base, opt })
    }
    {
      const base = measureMs(30, () => legacyReadAndParseAllEntities(dir).find(e => e.slug === 'servicenode-150'))
      const opt = measureMs(500, () => entityApi.readEntity(dir, 'ServiceNode-150'))
      results.push({ name: 'entity readEntity single card (200 cards)', base, opt })
    }
    {
      // Simulate legacy uncached search (full corpus read + hash + full blob decode on every call)
      const base = measureMs(10, () => {
        const ents = legacyReadAndParseAllEntities(dir)
        const les = legacyReadAndParseAllLessons(dir)
        const q = emb.embed('kubernetes rollout migration snapshot')
        const rows = store.listEmbeddings({ scope: 'default' })
        for (const r of rows) decodeFloat32(r.vectorBlob)
        return ents.length + les.length + rows.length + q.length
      })
      const opt = measureMs(200, () => vectorApi.search({ query: 'kubernetes rollout migration snapshot', limit: 5, autoSync: true }))
      results.push({ name: 'vector search + autoSync (430 docs)', base, opt })
    }

    console.log('\n=== dsh-memory Hot-Path Benchmark (365d buffer + 200 entities + 200 lessons + 30 journals) ===')
    for (const r of results) {
      const speedup = r.base / Math.max(r.opt, 0.0001)
      console.log(
        `${r.name.padEnd(44)} | legacy: ${r.base.toFixed(3).padStart(8)} ms | opt: ${r.opt.toFixed(4).padStart(8)} ms | speedup: ${speedup.toFixed(1)}x`,
      )
    }
  } finally {
    stopEntWatch?.()
    stopLesWatch?.()
    store?.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

await main()
