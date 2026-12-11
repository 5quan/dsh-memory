import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import * as dshMemoryPlugin from '../index.js'
import { createBufferApi } from '../src/buffer.js'
import { Config, normalizeConfig } from '../src/config.js'
import * as entityApi from '../src/entities.js'
import * as journalApi from '../src/journal.js'
import * as lessonApi from '../src/lessons.js'
import * as profileApi from '../src/profile.js'
import { createMemoryStore } from '../src/store.js'
import { createLocalEmbedder, createVectorApi } from '../src/vector.js'

test('SQLite v5->v6 buffer_items migrates losslessly, speeds dedup/forget/settle, and persists across reopen', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-perf-buf-'))
  const nowMs = Date.parse('2026-12-01T10:00:00+08:00')
  const clock = { now: () => nowMs }
  const config = normalizeConfig({ home: dir, timeZone: 'Asia/Shanghai' })
  const dbPath = join(dir, 'archive.sqlite')

  t.after(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  // Seed legacy v5 archive.sqlite (without buffer_items table)
  const v5Db = new DatabaseSync(dbPath)
  v5Db.exec(`
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL DEFAULT 'default',
      session_id TEXT NOT NULL,
      parent_session_id TEXT,
      is_subagent INTEGER NOT NULL DEFAULT 0,
      logical_date TEXT NOT NULL,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      anchor TEXT NOT NULL,
      UNIQUE(session_id, seq)
    );
    CREATE TABLE session_state (
      session_id TEXT PRIMARY KEY,
      scope TEXT NOT NULL DEFAULT 'default',
      parent_session_id TEXT,
      memory_mode TEXT NOT NULL DEFAULT 'full',
      scene_mode TEXT,
      last_seq INTEGER NOT NULL DEFAULT -1,
      replace_generation INTEGER NOT NULL DEFAULT 0,
      buffer_cursor TEXT,
      injected_entities TEXT NOT NULL DEFAULT '[]',
      injected_lessons TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE embeddings (
      doc_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'default',
      logical_date TEXT,
      title TEXT,
      snippet TEXT,
      text_hash TEXT NOT NULL,
      dims INTEGER NOT NULL,
      vector BLOB NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE rollover_state (
      logical_date TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'default',
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      completed_at INTEGER,
      updated_at INTEGER,
      lease_expires_at INTEGER,
      next_retry_at INTEGER,
      error_kind TEXT,
      PRIMARY KEY (logical_date, scope)
    );
    CREATE TABLE memory_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    PRAGMA user_version = 5;
  `)
  v5Db.close()

  // Seed JSONL buffer logs across multiple days (create + status events, including item missing content_hash)
  mkdirSync(join(dir, 'buffer'), { recursive: true })
  writeFileSync(join(dir, 'buffer', '2026-11-28.jsonl'), [
    JSON.stringify({
      event: 'create',
      id: 'buf_20261128_aaaa0001',
      logical_date: '2026-11-28',
      created_at: '2026-11-28T09:00:00.000Z',
      scope: 'default',
      source_type: 'explicit',
      target: 'profile',
      op: 'add',
      section: '沟通与工作偏好',
      content: '部署前必须跑完回归单测！',
      supersedes_id: null,
      anchor: 'chat://2026-11-28#main#1',
      pinned: true,
    }),
    JSON.stringify({
      event: 'create',
      id: 'buf_20261128_aaaa0002',
      logical_date: '2026-11-28',
      created_at: '2026-11-28T09:01:00.000Z',
      scope: 'default',
      source_type: 'extracted',
      target: 'lesson:sqlite-wal',
      op: 'add',
      section: '其他长期事实',
      content: '启用 WAL 后清理临时目录前必须 close 数据库句柄',
      supersedes_id: null,
      anchor: 'chat://2026-11-28#main#2',
      pinned: false,
      tags: ['sqlite', 'windows'],
      triggers: ['DatabaseSync', 'EPERM'],
    }),
    JSON.stringify({
      event: 'status',
      id: 'buf_20261128_aaaa0002',
      status: 'approved',
      at: '2026-11-28T09:05:00.000Z',
      by: 'user',
      reason: 'confirmed in briefing',
    }),
  ].join('\n') + '\n', 'utf8')

  writeFileSync(join(dir, 'buffer', '2026-11-29.jsonl'), [
    JSON.stringify({
      event: 'create',
      id: 'buf_20261129_bbbb0001',
      logical_date: '2026-11-29',
      created_at: '2026-11-29T10:00:00.000Z',
      scope: 'default',
      source_type: 'extracted',
      target: 'note',
      op: 'add',
      section: '其他长期事实',
      content: '今天排查了端口 3085 启动参数',
      supersedes_id: null,
      anchor: 'chat://2026-11-29#main#1',
      pinned: false,
    }),
    JSON.stringify({
      event: 'create',
      id: 'buf_20261129_bbbb0002',
      logical_date: '2026-11-29',
      created_at: '2026-11-29T10:05:00.000Z',
      scope: 'default',
      source_type: 'extracted',
      target: 'profile',
      op: 'add',
      section: '重要规则',
      content: '临时待遗忘条目 token-xyz',
      supersedes_id: null,
      anchor: 'chat://2026-11-29#main#2',
      pinned: false,
    }),
    JSON.stringify({
      event: 'status',
      id: 'buf_20261129_bbbb0002',
      status: 'rejected',
      at: '2026-11-29T10:06:00.000Z',
      by: 'user',
      reason: 'rejected manually',
    }),
  ].join('\n') + '\n', 'utf8')

  const diskOnlyApi = createBufferApi({ home: dir, config, profileApi, lessonApi, clock })
  const expectedAll = diskOnlyApi.listItems()

  const store = createMemoryStore(dbPath)
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 6)
    const bufApi = createBufferApi({ home: dir, config, store, profileApi, lessonApi, clock })

    const actualAll = bufApi.listItems()
    assert.equal(actualAll.length, expectedAll.length)
    for (let i = 0; i < expectedAll.length; i += 1) {
      assert.equal(actualAll[i].id, expectedAll[i].id)
      assert.equal(actualAll[i].status, expectedAll[i].status)
      assert.deepEqual(actualAll[i].tags ?? [], expectedAll[i].tags ?? [])
      assert.deepEqual(actualAll[i].triggers ?? [], expectedAll[i].triggers ?? [])
      assert.equal(actualAll[i].history?.length, expectedAll[i].history?.length)
    }

    assert.equal(store.getMeta('buffer_sqlite_backfilled')?.count, 4)
    assert.equal(bufApi.hasAnchor('chat://2026-11-28#main#1'), true)
    assert.equal(bufApi.hasAnchor('chat://2026-11-29#main#2'), false) // already rejected

    // O(1) indexed deduplication should match normalized content (case/whitespace/trailing punctuation)
    const dup = await bufApi.appendCreate({
      logicalDate: '2026-11-30',
      scope: 'default',
      target: 'profile',
      section: '沟通与工作偏好',
      content: '  部署前必须跑完回归单测  ',
      anchor: 'chat://2026-11-30#main#1',
    })
    assert.equal(dup.duplicate, true)
    assert.equal(dup.id, 'buf_20261128_aaaa0001')

    // Insert new item & verify JSONL + SQLite write-through
    const added = await bufApi.appendCreate({
      logicalDate: '2026-11-30',
      scope: 'default',
      target: 'profile',
      section: '重要规则',
      content: '发布前先检查 build-client --check',
      anchor: 'chat://2026-11-30#main#2',
    })
    assert.equal(added.duplicate ?? false, false)
    assert.equal(store.getBufferItem(added.id)?.status, 'pending')

    // Reject for forget via keyword updates both SQLite and JSONL
    const rejectedIds = await bufApi.rejectForForget({ keyword: 'build-client' })
    assert.deepEqual(rejectedIds, [added.id])
    assert.equal(store.getBufferItem(added.id)?.status, 'rejected')

    // Close note & settle profile item with valid user anchor
    store.insertMessage({
      scope: 'default',
      sessionId: 'main',
      logicalDate: '2026-11-28',
      seq: 1,
      role: 'user',
      text: '部署前必须跑完回归单测',
      timestamp: nowMs,
      anchor: 'chat://2026-11-28#main#1',
    })
    const settled = await bufApi.settleProfileForDate({
      logicalDate: '2026-11-28',
      scope: 'default',
      store,
      profileApi,
      config,
    })
    assert.deepEqual(settled.committed, ['buf_20261128_aaaa0001'])
    assert.equal(store.getBufferItem('buf_20261128_aaaa0001')?.status, 'committed')

    const closedNotes = await bufApi.closeNotesForDate({ logicalDate: '2026-11-29', scope: 'default' })
    assert.deepEqual(closedNotes, ['buf_20261129_bbbb0001'])
    assert.equal(store.getBufferItem('buf_20261129_bbbb0001')?.status, 'committed')

    // Verify reopened store reads identically from SQLite without re-scanning disk
    const store2 = createMemoryStore(dbPath)
    try {
      const bufApi2 = createBufferApi({ home: dir, config, store: store2, profileApi, lessonApi, clock })
      const rawDiskAll = createBufferApi({ home: dir, config, profileApi, lessonApi, clock }).listItems()
      const indexedAll = bufApi2.listItems()
      assert.equal(indexedAll.length, rawDiskAll.length)
      for (let i = 0; i < rawDiskAll.length; i += 1) {
        assert.equal(indexedAll[i].id, rawDiskAll[i].id)
        assert.equal(indexedAll[i].status, rawDiskAll[i].status)
      }
    } finally {
      store2.close()
    }
  } finally {
    store.close()
  }
})

test('entity/lesson write-through cache invalidates immediately on external edit & service.saveMemoryDoc without full re-parse', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-perf-cards-'))
  const nowMs = Date.parse('2026-12-01T10:00:00+08:00')

  // 1. Standalone external in-place writeFileSync check (no watcher)
  await entityApi.upsertEntity(dir, { name: 'AlphaSvc', type: 'service', content: 'initial alpha fact', added: '2026-12-01' })
  await entityApi.upsertEntity(dir, { name: 'BetaSvc', type: 'service', content: 'initial beta fact', added: '2026-12-01' })
  await lessonApi.upsertLesson(dir, { name: 'Deploy Check', triggers: ['deploy'], tags: ['ops'], content: 'initial deploy rule', added: '2026-12-01' })

  assert.equal(entityApi.listEntities(dir).length, 2)
  assert.equal(lessonApi.listLessons(dir).length, 1)

  const betaPath = entityApi.entityPath(dir, 'betasvc')
  const updatedBetaMd = readFileSync(betaPath, 'utf8').replace('initial beta fact', 'external disk edited beta fact')
  writeFileSync(betaPath, updatedBetaMd, 'utf8')

  const lesPath = lessonApi.lessonPath(dir, 'deploy-check')
  const updatedLesMd = readFileSync(lesPath, 'utf8').replace('initial deploy rule', 'external disk edited deploy rule')
  writeFileSync(lesPath, updatedLesMd, 'utf8')

  assert.equal(entityApi.readEntity(dir, 'betasvc')?.facts?.[0]?.content, 'external disk edited beta fact')
  assert.equal(entityApi.listEntities(dir).find(e => e.slug === 'betasvc')?.facts?.[0]?.content, 'external disk edited beta fact')
  assert.equal(lessonApi.readLesson(dir, 'deploy-check')?.entries?.[0]?.content, 'external disk edited deploy rule')
  assert.equal(lessonApi.listLessons(dir)[0]?.entries?.[0]?.content, 'external disk edited deploy rule')

  // 2. Runtime watcher + service.saveMemoryDoc + single-file readEntity external edit + clean Windows disposal
  const root = new Context()
  const tools = new Map()
  root.provide('llm', { async* stream() { yield { type: 'finish', reason: { kind: 'stop' } } } })
  root.provide('tools', {
    register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name) },
    get: name => tools.get(name),
  })
  root.provide('systemPrompt', { section: () => () => {} })
  root.provide('sessions', { list: () => [], get: () => undefined })

  let rt
  await root.plugin({
    name: 'dsh-memory',
    inject: dshMemoryPlugin.inject,
    Config,
    apply(ctx) {
      rt = dshMemoryPlugin.createMemoryRuntime(ctx, Config({ home: dir, timeZone: 'Asia/Shanghai' }), {
        clock: { now: () => nowMs },
        startTimer: false,
        autoCatchUp: false,
      })
    },
  }, {})

  t.after(async () => {
    try { await root.fiber.dispose() } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  // Save via service invalidates cache immediately
  const saveRes = rt.service.saveMemoryDoc({
    kind: 'entity',
    key: 'alphasvc',
    content: '# AlphaSvc\n\n- type: service\n- status: active\n- aliases: AlphaAlias\n\n## 事实记录\n- saved via serviceMemoryDoc `[id=ent_01; added=2026-12-01; source=manual]`\n',
  })
  assert.equal(saveRes.ok, true)
  assert.equal(rt.service.getEntity('alphasvc')?.facts?.[0]?.content, 'saved via serviceMemoryDoc')
  assert.equal(rt.service.matchEntities('please inspect AlphaAlias now').matches.length, 1)

  // External in-place edit detected synchronously on readEntity (even before fs.watch tick)
  const alphaPath = entityApi.entityPath(dir, 'alphasvc')
  writeFileSync(alphaPath, readFileSync(alphaPath, 'utf8').replace('saved via serviceMemoryDoc', 'external synchronous single-file edit'), 'utf8')
  assert.equal(rt.service.getEntity('alphasvc')?.facts?.[0]?.content, 'external synchronous single-file edit')

  // External in-place edit also invalidates list via watcher within short async tick
  writeFileSync(lesPath, readFileSync(lesPath, 'utf8').replace('external disk edited deploy rule', 'watcher async lesson edit'), 'utf8')
  await delay(120)
  assert.equal(rt.service.listLessons()[0]?.entries?.[0]?.content, 'watcher async lesson edit')

  // Dispose watchers explicitly and verify Windows rmSync succeeds cleanly
  await root.fiber.dispose()
  rmSync(dir, { recursive: true, force: true })
  assert.doesNotThrow(() => mkdirSync(join(dir, 'recreate-check'), { recursive: true }))
})

test('vector syncIndex skips clean corpus and uses decoded Float32Array cache across repeated searches', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-perf-vec-'))
  const nowMs = Date.parse('2026-12-01T10:00:00+08:00')
  const config = normalizeConfig({ home: dir, timeZone: 'Asia/Shanghai' })
  const store = createMemoryStore(join(dir, 'archive.sqlite'))

  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  await profileApi.applyProfileMutation(dir, {
    op: 'add',
    section: '沟通与工作偏好',
    content: '生产数据库迁移前先做完整快照备份',
    added: '2026-12-01',
    source: 'manual',
  })
  await entityApi.upsertEntity(dir, {
    name: 'GatewayProd',
    type: 'server',
    content: 'Kubernetes gateway rollout checks health endpoint',
    added: '2026-12-01',
  })
  await journalApi.writeJournalAtomic(dir, '2026-11-30', '# 2026-11-30 日报\n## 发生了什么\n- 完成灰度部署验证。\n')

  const baseEmb = createLocalEmbedder({ dimensions: 128 })
  let embedCalls = 0
  const spyEmbedder = {
    dimensions: 128,
    embed(text) {
      embedCalls += 1
      return baseEmb.embed(text)
    },
  }
  let listHashesCalls = 0
  let listEmbeddingsCalls = 0
  const trackedStore = {
    ...store,
    listEmbeddingHashes(opts) {
      listHashesCalls += 1
      return store.listEmbeddingHashes(opts)
    },
    listEmbeddings(opts) {
      listEmbeddingsCalls += 1
      return store.listEmbeddings(opts)
    },
  }

  const vecApi = createVectorApi({
    config,
    store: trackedStore,
    journalApi,
    entityApi,
    lessonApi,
    profileApi,
    embedder: spyEmbedder,
    clock: { now: () => nowMs },
  })

  // First search: embeds 3 docs + 1 query = 4 embed calls; reads hashes once + embeddings once
  const first = vecApi.search({ query: 'deploy', limit: 5, minScore: 0.05 })
  assert.equal(first.length > 0, true)
  assert.equal(embedCalls, 4)
  assert.equal(listHashesCalls, 1)
  assert.equal(listEmbeddingsCalls, 1)

  // Second search on clean corpus: ONLY embeds the 1 query; 0 SQLite embedding table reads!
  embedCalls = 0
  listHashesCalls = 0
  listEmbeddingsCalls = 0
  const second = vecApi.search({ query: 'rollback', limit: 5, minScore: 0.01 })
  assert.equal(second.length >= 0, true)
  assert.equal(embedCalls, 1)
  assert.equal(listHashesCalls, 0)
  assert.equal(listEmbeddingsCalls, 0)

  // Modify 1 entity: only the 1 modified doc + 1 query are embedded, synced via listEmbeddingHashes + reloaded once
  await entityApi.upsertEntity(dir, {
    name: 'GatewayProd',
    type: 'server',
    content: 'Nginx TLS renewal uses certbot dry-run',
    added: '2026-12-01',
  })
  embedCalls = 0
  listHashesCalls = 0
  listEmbeddingsCalls = 0
  const third = vecApi.search({ query: 'nginx', limit: 5, minScore: 0.05 })
  assert.equal(third.some(h => h.docKey === 'entity:gatewayprod'), true)
  assert.equal(embedCalls, 2) // 1 changed entity + 1 query
  assert.equal(listHashesCalls, 1)
  assert.equal(listEmbeddingsCalls, 1)

  // Repeat clean search again: back to 0 SQLite embedding reads
  embedCalls = 0
  listHashesCalls = 0
  listEmbeddingsCalls = 0
  vecApi.search({ query: 'certbot', limit: 5, minScore: 0.05 })
  assert.equal(embedCalls, 1)
  assert.equal(listHashesCalls, 0)
  assert.equal(listEmbeddingsCalls, 0)
})
