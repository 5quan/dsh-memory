import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createVolatile, isVolatile, updateVolatile } from '@deepseek-ai/cosmokit'
import * as dshMemoryPlugin from '../index.js'
import { Config, normalizeConfig, snapshotLiveConfig } from '../src/config.js'
import { resolveModelSelection } from '../src/digest.js'
import * as profileApi from '../src/profile.js'

test('Schemastery Config defines volatile live switches with safe daily Dream defaults and opt-in subagent injection', () => {
  const parsed = Config({})
  assert.equal(isVolatile(parsed.defaultMode), true)
  assert.equal(isVolatile(parsed.ingest.injectSubagentContext), true)
  assert.equal(isVolatile(parsed.digest.llm.provider), true)
  assert.equal(isVolatile(parsed.digest.llm.model), true)
  assert.equal(isVolatile(parsed.dream.enabled), true)
  assert.equal(isVolatile(parsed.dream.useLlm), true)
  assert.equal(isVolatile(parsed.dream.intervalHours), true)
  assert.equal(isVolatile(parsed.dream.intervalDays), true)
  assert.equal(isVolatile(parsed.dream.minNewJournals), true)
  assert.equal(isVolatile(parsed.dream.maxJournalChars), true)
  assert.equal(isVolatile(parsed.dream.maxJournalsPerRun), true)
  assert.equal(isVolatile(parsed.dream.llm.provider), true)
  assert.equal(isVolatile(parsed.dream.llm.model), true)
  assert.equal(isVolatile(parsed.briefing.commitmentLookaheadDays), true)
  assert.equal(isVolatile(parsed.briefing.commitmentStaleDays), true)
  assert.equal(isVolatile(parsed.correction.semanticObserver), true)
  assert.equal(isVolatile(parsed.dream.trackCommitments), true)
  assert.equal(isVolatile(parsed.dream.goalDriftAuditDays), true)
  assert.equal(isVolatile(parsed.dream.autoCommitCards), true)
  assert.equal(isVolatile(parsed.dream.micro.enabled), true)
  assert.equal(isVolatile(parsed.dream.micro.intervalHours), true)
  assert.equal(isVolatile(parsed.dream.micro.minNewMessages), true)
  assert.equal(isVolatile(parsed.dream.micro.maxMessagesPerRun), true)
  assert.equal(isVolatile(parsed.sections.profile.enabled), true)
  assert.equal(isVolatile(parsed.sections.lessons.enabled), true)

  assert.equal(parsed.defaultMode.get(), 'full')
  assert.equal(parsed.ingest.injectSubagentContext.get(), false)
  assert.equal(parsed.dream.enabled.get(), true)
  assert.equal(parsed.dream.useLlm.get(), true)
  assert.equal(parsed.dream.intervalHours.get(), 0)
  assert.equal(parsed.dream.intervalDays.get(), 1)
  assert.equal(parsed.dream.minNewJournals.get(), 1)
  assert.equal(parsed.dream.maxJournalChars.get(), 8000)
  assert.equal(parsed.dream.maxJournalsPerRun.get(), 7)
  assert.equal(parsed.correction.semanticObserver.get(), true)
  assert.equal(parsed.briefing.commitmentLookaheadDays.get(), 3)
  assert.equal(parsed.briefing.commitmentStaleDays.get(), 7)
  assert.equal(parsed.dream.trackCommitments.get(), true)
  assert.equal(parsed.dream.goalDriftAuditDays.get(), 7)
  assert.equal(parsed.dream.autoCommitCards.get(), true)
  assert.equal(parsed.sections.profile.maxTokens.get(), 2000)
  assert.equal(parsed.sections.yesterday.maxTokens.get(), 1000)
  assert.equal(parsed.sections.recentDays.days.get(), 5)
  assert.equal(parsed.sections.recentDays.maxTokens.get(), 1200)
  assert.equal(parsed.sections.historyOverview.maxTokens.get(), 600)
  assert.equal(parsed.dream.micro.enabled.get(), false)
  assert.equal(parsed.dream.micro.intervalHours.get(), 1)
  assert.equal(parsed.dream.micro.minNewMessages.get(), 4)
  assert.equal(parsed.dream.micro.maxMessagesPerRun.get(), 40)

  const normalized = normalizeConfig(parsed)
  assert.equal(normalized.defaultMode, 'full')
  assert.equal(normalized.ingest.injectSubagentContext, false)
  assert.equal(normalized.digest.llm.provider, undefined)
  assert.equal(normalized.digest.llm.model, undefined)
  assert.equal(normalized.dream.enabled, true)
  assert.equal(normalized.dream.useLlm, true)
  assert.equal(normalized.dream.intervalHours, 0)
  assert.equal(normalized.dream.intervalDays, 1)
  assert.equal(normalized.dream.minNewJournals, 1)
  assert.equal(normalized.dream.maxJournalChars, 8000)
  assert.equal(normalized.dream.maxJournalsPerRun, 7)
  assert.equal(normalized.correction.semanticObserver, true)
  assert.equal(normalized.briefing.commitmentLookaheadDays, 3)
  assert.equal(normalized.briefing.commitmentStaleDays, 7)
  assert.equal(normalized.dream.trackCommitments, true)
  assert.equal(normalized.dream.goalDriftAuditDays, 7)
  assert.equal(normalized.dream.autoCommitCards, true)
  assert.equal(normalized.sections.profile.maxTokens, 2000)
  assert.equal(normalized.sections.yesterday.maxTokens, 1000)
  assert.equal(normalized.sections.recentDays.days, 5)
  assert.equal(normalized.sections.recentDays.maxTokens, 1200)
  assert.equal(normalized.sections.historyOverview.maxTokens, 600)
  assert.equal(normalized.dream.micro.enabled, false)
  assert.equal(normalized.dream.micro.intervalHours, 1)
  assert.equal(normalized.dream.micro.minNewMessages, 4)
  assert.equal(normalized.dream.micro.maxMessagesPerRun, 40)
  assert.equal(normalized.dream.llm.provider, undefined)
  assert.equal(normalized.dream.llm.model, undefined)
  assert.equal(normalized.llm.provider, undefined)

  const json = Config.toJSON()
  const refs = Object.values(json.refs ?? {})
  assert.equal(refs.some(node => node?.meta?.volatile === true), true)
})

test('live volatile updates hot-reload switches in real Cordis without breaking frozen prefix unless frozen sections change', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-settings-'))
  let nowMs = Date.parse('2026-11-23T14:00:00+08:00')
  const clock = { now: () => nowMs }

  const rawSchemaConfig = Config({
    home: dir,
    timeZone: 'Asia/Shanghai',
    dream: { intervalDays: 1, minNewJournals: 1 },
  })

  await profileApi.applyProfileMutation(dir, {
    op: 'add',
    section: '基本身份与环境',
    content: '测试实时开关画像条目',
    added: '2026-11-22',
    source: 'manual',
  })
  const root = new Context()
  const tools = new Map()
  let llmDreamCalls = 0

  root.provide('llm', {
    async* stream() {
      llmDreamCalls += 1
      const text = JSON.stringify({ proposals: [] })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  root.provide('tools', {
    register: (def) => {
      tools.set(def.name, def)
      return () => tools.delete(def.name)
    },
    get: name => tools.get(name),
  })
  root.provide('systemPrompt', { section: () => () => {} })
  root.provide('sessions', { list: () => [], get: () => undefined })
  root.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'mock', model: 'mock-flash' }) })

  let rt
  const fork = root.plugin({
    name: 'dsh-memory',
    inject: dshMemoryPlugin.inject,
    Config,
    apply(ctx) {
      // Pass volatile-backed Config directly to createMemoryRuntime
      rt = dshMemoryPlugin.createMemoryRuntime(ctx, rawSchemaConfig, {
        clock,
        startTimer: false,
        autoCatchUp: false,
      })
    },
  }, {})
  await fork

  t.after(async () => {
    try { await root.fiber.dispose() } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  const svc = root.get(dshMemoryPlugin.SERVICE_NAME)
  assert.ok(svc)
  assert.equal(svc.getSettingsSnapshot().dream.useLlm, true)
  assert.equal(svc.getSettingsSnapshot().dream.intervalHours, 0)
  assert.equal(svc.getSettingsSnapshot().dream.intervalDays, 1)

  // Seed journal & lesson card
  await rt.journalApi.writeJournalAtomic(dir, '2026-11-22', '# 2026-11-22 日报\n## 发生了什么\n- 联调测试\n')
  await rt.lessonApi.upsertLesson(dir, {
    name: '设置热开关避坑',
    triggers: ['nginx'],
    content: '先跑 nginx -t 再 reload',
    added: '2026-11-22',
    source: 'manual',
  })

  // 1. Dream default useLlm=true -> invokes LLM; flipping dream.useLlm -> false skips LLM; flipping back to true restores it
  const dreamWithDefaultLlm = await rt.dreamApi.runDream({ dryRun: true, force: true })
  assert.equal(dreamWithDefaultLlm.llmStatus, 'ok')
  assert.equal(llmDreamCalls, 1)

  updateVolatile(rawSchemaConfig.dream.useLlm, createVolatile(false))
  assert.equal(svc.getSettingsSnapshot().dream.useLlm, false)

  const dreamSkipped = await rt.dreamApi.runDream({ dryRun: true, force: true })
  assert.equal(dreamSkipped.llmStatus, 'skipped')
  assert.equal(llmDreamCalls, 1)

  updateVolatile(rawSchemaConfig.dream.useLlm, createVolatile(true))
  assert.equal(svc.getSettingsSnapshot().dream.useLlm, true)

  const dreamReenabled = await rt.dreamApi.runDream({ dryRun: true, force: true })
  assert.equal(dreamReenabled.llmStatus, 'ok')
  assert.equal(llmDreamCalls, 2)

  // Live frequency updates reflect immediately in snapshot and shouldRunDream
  updateVolatile(rawSchemaConfig.dream.intervalHours, createVolatile(6))
  assert.equal(svc.getSettingsSnapshot().dream.intervalHours, 6)
  assert.equal(rt.dreamApi.shouldRunDream({ isIdle: true }), true)
  updateVolatile(rawSchemaConfig.dream.intervalHours, createVolatile(0))
  updateVolatile(rawSchemaConfig.dream.intervalDays, createVolatile(2))
  assert.equal(svc.getSettingsSnapshot().dream.intervalDays, 2)

  updateVolatile(rawSchemaConfig.dream.micro.enabled, createVolatile(true))
  updateVolatile(rawSchemaConfig.dream.micro.intervalHours, createVolatile(2))
  updateVolatile(rawSchemaConfig.correction.semanticObserver, createVolatile(false))
  assert.equal(svc.getSettingsSnapshot().dream.micro.enabled, true)
  assert.equal(svc.getSettingsSnapshot().dream.micro.intervalHours, 2)
  assert.equal(svc.getSettingsSnapshot().correction.semanticObserver, false)

  // 2. Toggling dream.enabled, briefing.enabled, correction.autoCapture, sections.lessons.enabled live
  // preserves frozen snapshot without invalidation!
  const snap1 = rt.contextApi.sectionFor('sess-live')
  assert.equal(snap1.includes('测试实时开关画像条目'), true)
  assert.equal(rt.dreamApi.shouldRunDream({ isIdle: true }), true)

  updateVolatile(rawSchemaConfig.dream.enabled, createVolatile(false))
  assert.equal(rt.dreamApi.shouldRunDream({ isIdle: true }), false)

  updateVolatile(rawSchemaConfig.sections.lessons.enabled, createVolatile(false))
  updateVolatile(rawSchemaConfig.briefing.enabled, createVolatile(false))
  updateVolatile(rawSchemaConfig.correction.autoCapture, createVolatile(false))

  // Frozen snapshot must still exist and match byte-for-byte
  assert.equal(rt.contextApi.hasSnapshot('sess-live', '2026-11-23'), true)
  assert.equal(rt.contextApi.sectionFor('sess-live'), snap1)

  // Lessons delta suppressed while sections.lessons.enabled=false
  const suppressedDelta = rt.contextApi.buildDeltaForSession('sess-live', 'default', 0, '准备运行 nginx', { isSubagent: false })
  assert.equal(suppressedDelta, undefined)

  // Re-enable lessons -> injects immediately
  updateVolatile(rawSchemaConfig.sections.lessons.enabled, createVolatile(true))
  const activeDelta = rt.contextApi.buildDeltaForSession('sess-live', 'default', 0, '准备运行 nginx', { isSubagent: false })
  assert.ok(activeDelta)
  assert.equal(activeDelta.content[0].text.includes('先跑 nginx -t 再 reload'), true)

  // 3. Toggling a frozen-prefix section (sections.profile.enabled) refreshes snapshot on next read
  updateVolatile(rawSchemaConfig.sections.profile.enabled, createVolatile(false))
  const snapAfterDisableProfile = rt.contextApi.sectionFor('sess-live')
  assert.equal(snapAfterDisableProfile.includes('测试实时开关画像条目'), false)

  updateVolatile(rawSchemaConfig.sections.profile.enabled, createVolatile(true))
  const snapAfterEnableProfile = rt.contextApi.sectionFor('sess-live')
  assert.equal(snapAfterEnableProfile.includes('测试实时开关画像条目'), true)

  // 4. Programmatic global defaultMode override vs external volatile edit precedence
  await tools.get('memory_mode_set').execute(
    { mode: 'read-only', scope: 'global' },
    { agent: { id: 'sess-live' }, signal: new AbortController().signal },
  )
  assert.equal(rt.config.defaultMode, 'read-only')
  assert.equal(snapshotLiveConfig(rt.config).defaultMode, 'read-only')

  // External volatile setting change overrides earlier programmatic global override
  updateVolatile(rawSchemaConfig.defaultMode, createVolatile('off'))
  assert.equal(rt.config.defaultMode, 'off')
  assert.equal(rt.contextApi.sectionFor('brand-new-sess'), '')

  updateVolatile(rawSchemaConfig.defaultMode, createVolatile('full'))
  assert.equal(rt.config.defaultMode, 'full')

  // 5. Live volatile toggle of ingest.injectSubagentContext controls subagent injection without breaking main snapshot
  const snapBeforeSubagentToggle = rt.contextApi.sectionFor('sess-live')
  assert.equal(svc.getSettingsSnapshot().ingest.injectSubagentContext, false)
  const subAgent = {
    id: 'sub-live',
    session: {
      header: { id: 'sub-live', origin: 'subagent', parentSession: 'sess-live' },
      surface: { replaceGeneration: 0 },
    },
  }
  assert.equal(rt.contextApi.sectionFor('sub-live', { agent: subAgent }), '')
  assert.equal(rt.contextApi.buildDeltaForSession('sub-live', 'default', 0, '准备运行 nginx', { agent: subAgent }), undefined)

  updateVolatile(rawSchemaConfig.ingest.injectSubagentContext, createVolatile(true))
  assert.equal(svc.getSettingsSnapshot().ingest.injectSubagentContext, true)
  assert.equal(rt.contextApi.sectionFor('sub-live', { agent: subAgent }).includes('测试实时开关画像条目'), true)
  assert.ok(rt.contextApi.buildDeltaForSession('sub-live', 'default', 0, '准备运行 nginx', { agent: subAgent }))
  assert.equal(rt.contextApi.hasSnapshot('sess-live', '2026-11-23'), true)
  assert.equal(rt.contextApi.sectionFor('sess-live'), snapBeforeSubagentToggle)

  updateVolatile(rawSchemaConfig.ingest.injectSubagentContext, createVolatile(false))
  assert.equal(svc.getSettingsSnapshot().ingest.injectSubagentContext, false)
  assert.equal(rt.contextApi.sectionFor('sub-live', { agent: subAgent }), '')
  assert.equal(rt.contextApi.buildDeltaForSession('sub-live', 'default', 0, '准备运行 nginx', { agent: subAgent }), undefined)
})

test('resolveModelSelection honors digest.llm / dream.llm > llm > agentDefaultModel > active agent fallback and supports volatile live updates', async (t) => {
  const ctxWithDefault = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'default-p', model: 'default-m', reasoningEffort: 'medium' }) },
    agents: { list: () => [{ model: { current: () => ({ provider: 'agent-p', model: 'agent-m' }) } }] },
  }
  const ctxAgentOnly = {
    agents: { list: () => [{ model: { current: () => ({ provider: 'agent-p', model: 'agent-m', reasoningEffort: 'low' }) } }] },
  }

  // 1. Default fallback: agentDefaultModel -> latest active agent
  const emptyCfg = normalizeConfig({})
  assert.deepEqual(resolveModelSelection(ctxWithDefault, emptyCfg, 'digest'), {
    provider: 'default-p',
    model: 'default-m',
    reasoningEffort: 'medium',
  })
  assert.deepEqual(resolveModelSelection(ctxAgentOnly, emptyCfg, 'dream'), {
    provider: 'agent-p',
    model: 'agent-m',
    reasoningEffort: 'low',
  })

  // 2. Legacy shared llm fallback + partial role override
  const sharedCfg = normalizeConfig({
    llm: { provider: 'shared-p', model: 'shared-flash' },
    dream: { llm: { model: 'dream-strong' } },
  })
  assert.deepEqual(resolveModelSelection(ctxWithDefault, sharedCfg, 'digest'), {
    provider: 'shared-p',
    model: 'shared-flash',
  })
  assert.deepEqual(resolveModelSelection(ctxWithDefault, sharedCfg, 'dream'), {
    provider: 'shared-p',
    model: 'dream-strong',
  })

  // 3. Independent digest.llm and dream.llm overrides + volatile hot reload in runtime
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-split-llm-'))
  const rawSchemaConfig = Config({
    home: dir,
    timeZone: 'Asia/Shanghai',
    digest: { llm: { provider: 'digest-p', model: 'digest-flash' } },
    dream: { useLlm: true, intervalDays: 1, minNewJournals: 1, llm: { provider: 'dream-p', model: 'dream-pro' } },
    llm: { provider: 'shared-p', model: 'shared-m' },
  })

  await profileApi.applyProfileMutation(dir, {
    op: 'add',
    section: '基本身份与环境',
    content: '拆分日结与做梦模型测试画像',
    added: '2026-11-22',
    source: 'manual',
  })

  const root = new Context()
  const requests = []
  root.provide('llm', {
    async* stream(req) {
      requests.push({ provider: req.provider, model: req.model, system: req.system })
      const text = req.system.includes('每日日报')
        ? '# 2026-11-22 日报\n## 发生了什么\n- 测试记录 [chat://2026-11-22#s1#1]\n## 做出的决定\n- （无）\n## 新建/变更的事项\n- （无）\n## 纠正与教训\n- （无）\n## 悬而未决的问题\n- （无）\n## 提到的实体\n- （无）'
        : JSON.stringify({ proposals: [] })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  root.provide('tools', { register: () => () => {}, get: () => undefined })
  root.provide('systemPrompt', { section: () => () => {} })
  root.provide('sessions', { list: () => [], get: () => undefined })
  root.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'default-p', model: 'default-m' }) })

  let rt
  const fork = root.plugin({
    name: 'dsh-memory',
    inject: dshMemoryPlugin.inject,
    Config,
    apply(ctx) {
      rt = dshMemoryPlugin.createMemoryRuntime(ctx, rawSchemaConfig, {
        clock: { now: () => Date.parse('2026-11-23T14:00:00+08:00') },
        startTimer: false,
        autoCatchUp: false,
      })
    },
  }, {})
  await fork

  t.after(async () => {
    try { await root.fiber.dispose() } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  const svc = root.get(dshMemoryPlugin.SERVICE_NAME)
  assert.deepEqual(svc.getSettingsSnapshot().digest.llm, { provider: 'digest-p', model: 'digest-flash' })
  assert.deepEqual(svc.getSettingsSnapshot().dream.llm, { provider: 'dream-p', model: 'dream-pro' })
  assert.deepEqual(svc.getSettingsSnapshot().llm, { provider: 'shared-p', model: 'shared-m' })

  rt.store.insertMessage({
    sessionId: 's1',
    seq: 1,
    scope: 'default',
    role: 'user',
    text: '今天测试拆分日结与做梦模型。',
    timestamp: Date.parse('2026-11-22T15:00:00+08:00'),
    logicalDate: '2026-11-22',
    anchor: 'chat://2026-11-22#s1#1',
  })

  const digestRes = await rt.digestApi.generateDailyDigest('2026-11-22', { force: true })
  assert.equal(digestRes.ok, true)
  assert.equal(requests.at(-1).provider, 'digest-p')
  assert.equal(requests.at(-1).model, 'digest-flash')

  const dreamRes = await rt.dreamApi.runDream({ dryRun: true, force: true })
  assert.equal(dreamRes.llmStatus, 'ok')
  assert.equal(requests.at(-1).provider, 'dream-p')
  assert.equal(requests.at(-1).model, 'dream-pro')

  // Clear dream.llm live -> falls back to shared config.llm without restart
  updateVolatile(rawSchemaConfig.dream.llm.provider, createVolatile(''))
  updateVolatile(rawSchemaConfig.dream.llm.model, createVolatile(''))
  assert.deepEqual(svc.getSettingsSnapshot().dream.llm, { provider: null, model: null })

  const dreamFallbackRes = await rt.dreamApi.runDream({ dryRun: true, force: true })
  assert.equal(dreamFallbackRes.llmStatus, 'ok')
  assert.equal(requests.at(-1).provider, 'shared-p')
  assert.equal(requests.at(-1).model, 'shared-m')
})
