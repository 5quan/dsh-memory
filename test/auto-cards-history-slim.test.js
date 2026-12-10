import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createBufferApi } from '../src/buffer.js'
import { normalizeConfig } from '../src/config.js'
import { createContextApi } from '../src/context.js'
import { createDreamApi } from '../src/dream.js'
import * as entityApi from '../src/entities.js'
import { createHistoryApi } from '../src/history.js'
import * as journalApi from '../src/journal.js'
import * as lessonApi from '../src/lessons.js'
import * as profileApi from '../src/profile.js'
import { createMemoryStore } from '../src/store.js'
import { createToolsApi } from '../src/tools.js'

function mockCtx(llmStream) {
  const registered = new Map()
  const preStepHandlers = []
  return {
    registered,
    preStepHandlers,
    llm: llmStream ? { stream: llmStream } : undefined,
    effect(fn) { return fn() },
    systemPrompt: { section() { return () => {} } },
    on(eventName, fn) {
      if (eventName === 'agent/pre-step') preStepHandlers.push(fn)
      return () => {}
    },
    tools: {
      register(def, opts) {
        registered.set(def.name, { def, opts })
        return () => registered.delete(def.name)
      },
    },
  }
}

async function* textStream(text) {
  yield { type: 'text-delta', text }
  yield { type: 'finish', finishReason: 'stop' }
}

test('evidence-gated Dream auto-commits new verified entity/lesson cards while buffering unverified, profile, and replace proposals', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-autocards-'))
  const nowMs = Date.parse('2026-12-10T10:00:00+08:00')
  const clock = { now: () => nowMs }
  const config = normalizeConfig({
    home: dir,
    timeZone: 'Asia/Shanghai',
    dream: { minNewJournals: 1, useLlm: true, llm: { provider: 'deepseek', model: 'deepseek-chat' } },
  })
  const store = createMemoryStore(join(dir, 'archive.sqlite'))
  const bufferApi = createBufferApi({ home: dir, config, profileApi, lessonApi, clock })

  let dreamPromptSeen = ''
  const proposals = [
    {
      target: 'entity:DS-Bot',
      op: 'add',
      content: '本地多 Bot 协同宿主，运行端口 3085',
      aliases: ['ds-bot', 'DSBot'],
      reason: 'verified mention',
      evidenceAnchor: 'chat://2026-12-09#s1#1',
    },
    {
      target: 'lesson:PowerShell 链式命令边界',
      op: 'add',
      content: '触发场景：Windows PowerShell 5.1 执行命令 → 禁止使用 && 和 ||，改用分号判断 $LASTEXITCODE',
      tags: ['powershell', 'windows'],
      triggers: ['pwsh', '&&'],
      reason: 'verified lesson',
      evidenceAnchor: 'chat://2026-12-09#s1#2',
    },
    {
      target: 'entity:NoAnchorProj',
      op: 'add',
      content: '无真实锚点的实体不能直写，必须进缓冲待审',
      reason: 'missing anchor',
    },
    {
      target: 'lesson:FakeAnchorLesson',
      op: 'add',
      content: '伪造锚点的教训也应降级待审',
      reason: 'fake anchor',
      evidenceAnchor: 'chat://2026-12-09#s1#999',
    },
    {
      target: 'profile',
      op: 'add',
      section: '沟通与工作偏好',
      content: 'profile 新增条目即使带真锚点也仍走人工确认',
      reason: 'profile protection',
      evidenceAnchor: 'chat://2026-12-09#s1#1',
    },
    {
      target: 'entity:PreExisting',
      op: 'replace',
      targetId: 'ent_01',
      content: '存量修改/淘汰即便带锚点也走人工确认',
      reason: 'replace protection',
      evidenceAnchor: 'chat://2026-12-09#s1#1',
    },
  ]

  const ctx = mockCtx(async function* (request) {
    dreamPromptSeen = request.messages[0].content[0].text
    yield* textStream(JSON.stringify({ proposals }))
  })
  const dreamApi = createDreamApi({
    ctx,
    config,
    store,
    profileApi,
    journalApi,
    bufferApi,
    entityApi,
    lessonApi,
    clock,
  })

  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  store.insertMessage({
    sessionId: 's1',
    logicalDate: '2026-12-09',
    seq: 1,
    role: 'user',
    text: 'DS Bot 本地端口是 3085。',
    timestamp: Date.parse('2026-12-09T14:00:00+08:00'),
    anchor: 'chat://2026-12-09#s1#1',
  })
  store.insertMessage({
    sessionId: 's1',
    logicalDate: '2026-12-09',
    seq: 2,
    role: 'user',
    text: '记住 Windows PowerShell 5.1 别用 &&。',
    timestamp: Date.parse('2026-12-09T14:05:00+08:00'),
    anchor: 'chat://2026-12-09#s1#2',
  })
  await entityApi.upsertEntity(dir, {
    name: 'PreExisting',
    op: 'add',
    content: '初始已有实体事实',
    added: '2026-12-01',
    source: 'manual',
  })
  await journalApi.writeJournalAtomic(dir, '2026-12-09', '# 2026-12-09 日报\n## 纠正与教训\n- [chat://2026-12-09#s1#2] PS5.1 不用 &&\n')

  const res = await dreamApi.runDream({ scope: 'default', dryRun: false })
  assert.equal(res.autoCommittedCount, 2)
  assert.match(dreamPromptSeen, /当前磁盘现状核验事实/)
  assert.match(dreamPromptSeen, /2026-12-09/)

  // Verified entity & lesson auto-committed directly to cards and logged as committed in buffer
  const dsBot = entityApi.readEntity(dir, 'ds-bot')
  assert.ok(dsBot)
  assert.equal(dsBot.facts.length, 1)
  assert.match(dsBot.facts[0].content, /3085/)

  const psLesson = lessonApi.readLesson(dir, 'PowerShell 链式命令边界')
  assert.ok(psLesson)
  assert.equal(psLesson.entries.length, 1)
  assert.equal(psLesson.triggers.includes('pwsh'), true)

  // Missing-anchor, fake-anchor, profile add, and replace stayed pending in buffer
  const pending = bufferApi.listItems({ statuses: ['pending'] })
  assert.equal(pending.length, 4)
  assert.equal(entityApi.readEntity(dir, 'PreExisting').facts[0].content, '初始已有实体事实')
  assert.equal(entityApi.readEntity(dir, 'NoAnchorProj'), undefined)
  assert.equal(lessonApi.readLesson(dir, 'FakeAnchorLesson'), undefined)
  assert.equal(bufferApi.listItems({ statuses: ['committed'] }).length, 2)

  // Disabling dream.autoCommitCards keeps verified cards in pending buffer
  config.dream.autoCommitCards = false
  const res2 = await dreamApi.runDream({ scope: 'default', dryRun: false, force: true })
  assert.equal(res2.autoCommittedCount, 0)
})

test('stale history abstract mentioning missing journals or zero cards triggers immediate rebuild grounded in disk reality', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-stale-hist-'))
  const clock = { now: () => Date.parse('2026-12-10T10:00:00+08:00') }
  const config = normalizeConfig({
    home: dir,
    timeZone: 'Asia/Shanghai',
    digest: { llm: { provider: 'deepseek', model: 'deepseek-chat' } },
  })
  const store = createMemoryStore(join(dir, 'archive.sqlite'))
  const bufferApi = createBufferApi({ home: dir, config, profileApi, lessonApi, clock })
  const prompts = []
  const ctx = mockCtx(async function* (request) {
    prompts.push(request.messages[0].content[0].text)
    yield* textStream('===L0_ABSTRACT===\n2026-11 已补全 11-26 日报并已沉淀 DSBot 实体卡。\n===L1_OVERVIEW===\n# 2026-11 月度概览\n\n## 核心事件索引\n- [2026-11-26] [chat://2026-11-26#s1#1] 完成核验。')
  })

  const historyApi = createHistoryApi({ ctx, config, store, journalApi, entityApi, lessonApi })
  const contextApi = createContextApi({ ctx, config, store, profileApi, journalApi, bufferApi, entityApi, lessonApi, clock })
  const toolsApi = createToolsApi({ ctx, config, store, bufferApi, journalApi, contextApi, historyApi, entityApi, lessonApi, profileApi, clock })
  toolsApi.install()

  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  store.insertMessage({
    sessionId: 's1',
    logicalDate: '2026-11-26',
    seq: 1,
    role: 'user',
    text: '补全 11-26 日报并记录核心原则',
    timestamp: Date.parse('2026-11-26T10:00:00+08:00'),
    anchor: 'chat://2026-11-26#s1#1',
  })
  await journalApi.writeJournalAtomic(dir, '2026-11-26', '# 2026-11-26 日报\n## 发生了什么\n- [chat://2026-11-26#s1#1] 补全记录\n')

  // Simulate pre-existing stale 2026-11 abstract claiming zero cards and missing journal
  const { atomicWriteFile } = await import('../src/util.js')
  const { monthAbstractPath } = await import('../src/history.js')
  await atomicWriteFile(monthAbstractPath(dir, '2026-11'), '11-26 日报缺失；实体与教训卡均为 0。\n')

  // Before any card exists & no meta yet -> not zero-card stale yet unless backfilled or card added;
  // once user/Dream creates an entity card, findStaleHistoryMonths detects the stale zero-card claim and rebuilds immediately!
  const toolOut = await ctx.registered.get('memory_entity_manage').def.execute(
    { action: 'upsert', name: 'DSBot', content: '核心助手宿主', aliases: ['dsbot'] },
    { agent: { id: 's1' } },
  )
  assert.match(toolOut, /Updated entity/)
  assert.equal(prompts.length, 1)
  assert.match(prompts[0], /当前磁盘现状核验/)
  assert.match(prompts[0], /2026-11-26/)
  assert.match(prompts[0], /当前实体卡：1 张/)
  assert.match(historyApi.readHistory({ month: '2026-11', level: 'L0' }).abstract, /已沉淀 DSBot 实体卡/)
  assert.deepEqual(historyApi.findStaleHistoryMonths(), [])
})

test('balanced frozen prefix defaults trim overall tokens while preserving high-signal yesterday sections', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-slim-ctx-'))
  const clock = { now: () => Date.parse('2026-12-10T09:00:00+08:00') }
  const config = normalizeConfig({ home: dir, timeZone: 'Asia/Shanghai' })
  assert.equal(config.sections.profile.maxTokens, 2000)
  assert.equal(config.sections.yesterday.maxTokens, 1000)
  assert.equal(config.sections.recentDays.days, 5)
  assert.equal(config.sections.recentDays.maxTokens, 1200)
  assert.equal(config.sections.historyOverview.maxTokens, 600)

  const store = createMemoryStore(join(dir, 'archive.sqlite'))
  const bufferApi = createBufferApi({ home: dir, config, profileApi, lessonApi, clock })
  const ctx = mockCtx()
  const contextApi = createContextApi({ ctx, config, store, profileApi, journalApi, bufferApi, entityApi, lessonApi, clock })

  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  // Write a very verbose yesterday journal where "发生了什么" is huge and "纠正与教训" sits below
  const filler = Array.from({ length: 80 }, (_, idx) => `- 普通过程流水第 ${idx + 1} 行用于撑爆单一分节预算并测试优先级调度。`).join('\n')
  const yJournal = [
    '# 2026-12-09 日报',
    '## 发生了什么',
    filler,
    '## 做出的决定',
    '- 重要决定：先跑通 P0 自愈闭环再推进卡片沉淀。',
    '## 纠正与教训',
    '- 关键教训：严禁跳过原子写盘先改 done 状态。',
  ].join('\n')
  await journalApi.writeJournalAtomic(dir, '2026-12-09', yJournal)

  const section = contextApi.sectionFor('s-slim')
  assert.match(section, /2026-12-09（昨天）/)
  assert.match(section, /关键教训：严禁跳过原子写盘先改 done 状态/)
  assert.match(section, /重要决定：先跑通 P0 自愈闭环/)
})

test('tail-appended un-digested transcript bridges Turn-1 cross-session gap once without mutating frozen Prefix Cache', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-pending-tail-'))
  const nowMs = Date.parse('2026-12-10T09:30:00+08:00')
  const clock = { now: () => nowMs }
  const config = normalizeConfig({ home: dir, timeZone: 'Asia/Shanghai' })
  const store = createMemoryStore(join(dir, 'archive.sqlite'))
  const bufferApi = createBufferApi({ home: dir, config, profileApi, lessonApi, clock })
  const ctx = mockCtx()
  const contextApi = createContextApi({ ctx, config, store, profileApi, journalApi, bufferApi, entityApi, lessonApi, clock })
  contextApi.install()

  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  // Un-digested conversation from yesterday in session s1
  store.insertMessage({
    sessionId: 's1',
    logicalDate: '2026-12-09',
    seq: 1,
    role: 'user',
    text: '昨天定下方案 A，今天早上直接接着改。',
    timestamp: Date.parse('2026-12-09T20:00:00+08:00'),
    anchor: 'chat://2026-12-09#s1#1',
  })
  store.insertMessage({
    sessionId: 's1',
    logicalDate: '2026-12-09',
    seq: 2,
    role: 'assistant',
    text: '好的，已记下明天直接实施。',
    timestamp: Date.parse('2026-12-09T20:01:00+08:00'),
    anchor: 'chat://2026-12-09#s1#2',
  })

  const preStep = ctx.preStepHandlers[0]
  const s2FrozenBefore = contextApi.sectionFor('s2')

  // 1) Same uncompacted session s1 -> skips redundant injection of its own yesterday turns
  const s1Agent = { id: 's1', session: { surface: { replaceGeneration: 0 } } }
  const s1Res = await preStep({ agent: s1Agent, step: 1 }, async () => ({
    kind: 'enter',
    messages: [{ role: 'user', content: [{ type: 'text', text: '早，继续' }], source: { kind: 'user' } }],
  }))
  assert.equal(s1Res.messages.length, 1)

  // 2) Chat scene on new session s-chat -> suppresses work transcript tail
  store.setSessionScene('s-chat', 'chat', nowMs)
  const chatRes = await preStep({ agent: { id: 's-chat', session: { surface: { replaceGeneration: 0 } } }, step: 1 }, async () => ({
    kind: 'enter',
    messages: [{ role: 'user', content: [{ type: 'text', text: '聊会儿闲天' }], source: { kind: 'user' } }],
  }))
  assert.equal(chatRes.messages.length, 1)

  // 3) New session s2 Turn 1 -> injects tail message once before user message without touching frozen Prefix Cache
  const s2Agent = { id: 's2', session: { surface: { replaceGeneration: 0 } } }
  const s2Step1 = await preStep({ agent: s2Agent, step: 1 }, async () => ({
    kind: 'enter',
    messages: [{ role: 'user', content: [{ type: 'text', text: '接着昨天方案 A 改' }], source: { kind: 'user' } }],
  }))
  assert.equal(s2Step1.messages.length, 2)
  assert.equal(s2Step1.messages[0].source.kind, 'dsh-memory/delta')
  assert.match(s2Step1.messages[0].content[0].text, /尚未日结的近期原始对话暂存（2026-12-09）/)
  assert.match(s2Step1.messages[0].content[0].text, /chat:\/\/2026-12-09#s1#1/)
  assert.equal(contextApi.sectionFor('s2'), s2FrozenBefore)

  // Turn 2 on s2 -> deduplicated
  const s2Step2 = await preStep({ agent: s2Agent, step: 1 }, async () => ({
    kind: 'enter',
    messages: [{ role: 'user', content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } }],
  }))
  assert.equal(s2Step2.messages.length, 1)

  // Compaction (replaceGeneration = 1) while still un-digested -> re-injects tail once
  s2Agent.session.surface.replaceGeneration = 1
  const s2Compacted = await preStep({ agent: s2Agent, step: 1 }, async () => ({
    kind: 'enter',
    messages: [{ role: 'user', content: [{ type: 'text', text: '压缩后继续' }], source: { kind: 'user' } }],
  }))
  assert.equal(s2Compacted.messages.length, 2)

  // Once 2026-12-09 journal exists on disk, a brand-new session s3 does NOT get raw transcript fallback
  await journalApi.writeJournalAtomic(dir, '2026-12-09', '# 2026-12-09 日报\n## 发生了什么\n- 已生成正式日报\n')
  const s3Res = await preStep({ agent: { id: 's3', session: { surface: { replaceGeneration: 0 } } }, step: 1 }, async () => ({
    kind: 'enter',
    messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }],
  }))
  assert.equal(s3Res.messages.length, 1)
})
