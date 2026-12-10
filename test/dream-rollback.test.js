import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createBufferApi } from '../src/buffer.js'
import { normalizeConfig } from '../src/config.js'
import { createContextApi } from '../src/context.js'
import { createDigestApi } from '../src/digest.js'
import { createDreamApi, condenseJournalForDream } from '../src/dream.js'
import * as entityApi from '../src/entities.js'
import * as journalApi from '../src/journal.js'
import * as lessonApi from '../src/lessons.js'
import * as profileApi from '../src/profile.js'
import { createRolloverApi } from '../src/rollover.js'
import { createMemoryStore } from '../src/store.js'
import { createToolsApi } from '../src/tools.js'

function setupDreamEnv(t, { dreamConfig = {}, llmHandler } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-dream-'))
  let nowMs = Date.parse('2026-11-25T10:00:00+08:00')
  const clock = { now: () => nowMs }
  const defaults = normalizeConfig({ home: dir })
  assert.equal(defaults.dream.useLlm, true)
  assert.equal(defaults.dream.intervalDays, 1)
  assert.equal(defaults.dream.minNewJournals, 1)
  assert.equal(defaults.dream.intervalHours, 0)
  assert.equal(defaults.dream.maxJournalChars, 8000)
  assert.equal(defaults.dream.maxJournalsPerRun, 7)
  const config = normalizeConfig({
    home: dir,
    timeZone: 'Asia/Shanghai',
    dayStartHour: 2,
    idleMinutes: 30,
    dream: {
      enabled: true,
      useLlm: true,
      intervalDays: 7,
      minNewJournals: 1,
      maxChangeRatio: 0.2,
      rejectCooldownDays: 30,
      ...dreamConfig,
    },
  })
  const store = createMemoryStore(join(dir, 'archive.sqlite'))
  const registered = new Map()
  const llmRequests = []

  const ctx = {
    effect(fn) { return fn() },
    on() { return () => {} },
    systemPrompt: { section() { return () => {} } },
    tools: {
      register(def) {
        registered.set(def.name, def)
        return () => registered.delete(def.name)
      },
      get(name) { return registered.get(name) },
    },
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'mock', model: 'mock-flash' }) }
      return undefined
    },
    llm: {
      async* stream(req) {
        llmRequests.push(req)
        const text = llmHandler
          ? await llmHandler(req)
          : JSON.stringify({ proposals: [] })
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }

  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  const bufferApi = createBufferApi({ home: dir, profileApi, lessonApi, clock })
  const dreamApi = createDreamApi({ ctx, config, store, profileApi, journalApi, bufferApi, entityApi, lessonApi, clock })
  const digestApi = createDigestApi({ ctx, config, store, bufferApi, profileApi, journalApi, entityApi, clock })
  const contextApi = createContextApi({ ctx, config, store, profileApi, journalApi, bufferApi, entityApi, clock })
  const rolloverApi = createRolloverApi({ ctx, config, store, digestApi, contextApi, journalApi, bufferApi, dreamApi, clock })
  const toolsApi = createToolsApi({ ctx, config, store, bufferApi, journalApi, digestApi, contextApi, entityApi, profileApi, dreamApi, clock })
  toolsApi.install()

  return {
    dir,
    config,
    store,
    bufferApi,
    dreamApi,
    rolloverApi,
    contextApi,
    llmRequests,
    setNow: (ms) => { nowMs = ms },
    advanceDays: (days) => { nowMs += days * 86_400_000 },
    runTool: (name, args) => registered.get(name).execute(args, { agent: { id: 'main' }, signal: new AbortController().signal }),
  }
}

test('Dream rules handle expires/dups while respecting absence-of-evidence, pinned, ratio cap, cooldown, lock, and failure watermark', async (t) => {
  let failLlm = false
  let nextLlmResponse = JSON.stringify({
    proposals: [
      {
        target: 'profile',
        op: 'retire',
        targetId: 'prof_01',
        content: '尝试误删锁定条目',
        reason: 'should be blocked by pinned',
      },
      {
        target: 'profile',
        op: 'retire',
        targetId: 'prof_02',
        content: '试图无锚点覆盖 manual 条目',
        reason: 'should be blocked by authority check',
      },
      {
        target: 'profile',
        op: 'replace',
        targetId: 'prof_02',
        content: '[CONFLICT] 2026-11-23 日报建议改用 yarn（旧 manual 规则用 pnpm）[chat://2026-11-24#main#1]',
        reason: 'conflicting preference requires human decision',
        evidenceAnchor: 'chat://2026-11-24#main#1',
        conflict: true,
      },
      {
        target: 'profile',
        op: 'retire',
        targetId: 'prof_99',
        content: '不存在的条目',
        reason: 'invalid id',
      },
    ],
  })

  const env = setupDreamEnv(t, {
    dreamConfig: {
      instructions: '重点关注包管理器与发版时间冲突',
      maxChangeRatio: 0.2,
      minNewJournals: 1,
      rejectCooldownDays: 30,
    },
    llmHandler: async () => {
      if (failLlm) throw new Error('LLM outage')
      return nextLlmResponse
    },
  })

  // Seed PROFILE with 1 pinned + 6 non-pinned entries (1 expired, 1 duplicate, 4 stable/quiet)
  await profileApi.applyProfileBatch(env.dir, [
    { op: 'add', section: '长期规矩与边界', content: '绝对不修改桌面配置', added: '2026-10-01', source: 'manual', pinned: true },
    { op: 'add', section: '沟通与工作偏好', content: '包管理器默认使用 pnpm', added: '2026-10-01', source: 'manual' },
    { op: 'add', section: '阶段事项', content: '十一月临时冲刺窗口', added: '2026-11-01', source: 'manual', expires: '2026-11-20' },
    { op: 'add', section: '其他长期事实', content: '旧事实：常用 Windows 11', added: '2026-10-01', source: 'manual' },
    { op: 'add', section: '其他长期事实', content: '旧事实：常用 Windows 11', added: '2026-10-02', source: 'extracted' },
    { op: 'add', section: '其他长期事实', content: '很久未提到的安静事实 A', added: '2026-10-01', source: 'manual' },
    { op: 'add', section: '其他长期事实', content: '很久未提到的安静事实 B', added: '2026-10-01', source: 'manual' },
  ])
  await journalApi.writeJournalAtomic(env.dir, '2026-11-24', '# 2026-11-24 日报\n## 发生了什么\n- 测试推进\n')

  // 1. Dry-run succeeds first, verifies instructions passed & absence-of-evidence leaves quiet entries untouched & ratio cap=1 (6*0.2=1)
  const dryRun = await env.dreamApi.runDream({ scope: 'default', dryRun: true })
  assert.equal(dryRun.llmStatus, 'ok')
  assert.equal(dryRun.maxProfileProposals, 1)
  assert.equal(dryRun.proposals.length, 1)
  assert.equal(dryRun.proposals[0].targetId, 'prof_03') // rule-channel expired entry prioritized
  assert.equal(dryRun.writtenProposals.length, 0)
  assert.equal(env.dreamApi.getWatermark('default'), undefined)
  assert.equal(env.llmRequests.at(-1).messages[0].content[0].text.includes('重点关注包管理器与发版时间冲突'), true)
  assert.equal(env.llmRequests.at(-1).system.includes('Absence of evidence != staleness'), true)

  // 2. LLM failure degrades gracefully and does NOT advance watermark
  failLlm = true
  const failedRun = await env.dreamApi.runDream({ scope: 'default', dryRun: false })
  assert.equal(failedRun.llmStatus, 'failed')
  assert.equal(failedRun.degraded, true)
  assert.equal(env.dreamApi.getWatermark('default'), undefined)
  failLlm = false

  // 3. Re-running sees prof_03 is already open in buffer (ALREADY_OPEN_IN_BUFFER) and falls through to next rule proposal (prof_05 dup), then advances watermark
  const realRun = await env.dreamApi.runDream({ scope: 'default', dryRun: false })
  assert.equal(realRun.skippedReasons.some(s => s.candidate.targetId === 'prof_03' && s.reason === 'ALREADY_OPEN_IN_BUFFER'), true)
  assert.equal(realRun.writtenProposals.length, 1)
  assert.equal(realRun.writtenProposals[0].supersedes_id, 'prof_05')
  const wm1 = env.dreamApi.getWatermark('default')
  assert.equal(wm1.totalRuns, 1)
  assert.equal(wm1.lastProcessedJournalDate, '2026-11-24')

  // 5. Rejecting prof_03 proposal enforces 30-day rejectCooldownDays
  const prof03Item = env.bufferApi.listItems({ statuses: ['pending'] }).find(i => i.supersedes_id === 'prof_03')
  await env.bufferApi.updateStatuses([prof03Item.id], 'rejected', { by: 'user', reason: 'still needed' })

  env.advanceDays(10) // only 10 days (< 30)
  const cooldownRun = await env.dreamApi.runDream({ scope: 'default', dryRun: true })
  assert.equal(cooldownRun.skippedReasons.some(s => s.candidate.targetId === 'prof_03' && s.reason === 'REJECT_COOLDOWN'), true)

  env.advanceDays(25) // 35 days total (>= 30)
  const afterCooldownRun = await env.dreamApi.runDream({ scope: 'default', dryRun: true })
  assert.equal(afterCooldownRun.proposals.some(p => p.targetId === 'prof_03'), true)

  // 6. Active dream.lock blocks concurrent runs; stale lock (>30m) is recovered
  const lockPath = join(env.dir, 'dream.lock')
  writeFileSync(lockPath, JSON.stringify({ pid: 99999 }), 'utf8')
  const lockedRes = await env.dreamApi.runDream({ dryRun: true })
  assert.equal(lockedRes.skipped, true)
  assert.equal(lockedRes.reason, 'DREAM_LOCKED')

  const staleTime = new Date(Date.now() - 45 * 60_000)
  utimesSync(lockPath, staleTime, staleTime)
  const recoveredRes = await env.dreamApi.runDream({ dryRun: true })
  assert.equal(recoveredRes.ok, true)
  assert.equal(recoveredRes.skipped, false)

  // 7. Verified LLM conflict proposal with evidenceAnchor is accepted when cap allows
  env.store.insertMessage({
    sessionId: 'main',
    logicalDate: '2026-11-24',
    seq: 1,
    role: 'user',
    text: '也许改用 yarn？',
    timestamp: Date.parse('2026-11-24T12:00:00+08:00'),
    anchor: 'chat://2026-11-24#main#1',
  })
  env.config.dream.maxChangeRatio = 1
  const conflictDry = await env.dreamApi.runDream({ dryRun: true })
  assert.equal(conflictDry.proposals.some(p => p.conflict === true && p.targetId === 'prof_02'), true)
  assert.equal(conflictDry.skippedReasons.some(s => s.reason === 'PINNED_PROTECTED'), true)
  assert.equal(conflictDry.skippedReasons.some(s => s.reason === 'AUTHORITY_PROTECTED'), true)
})

test('retired.jsonl archives every replace/retire and memory_rollback restores with append-only audit and snapshot invalidation', async (t) => {
  const env = setupDreamEnv(t)

  await profileApi.applyProfileMutation(env.dir, {
    op: 'add',
    section: '沟通与工作偏好',
    content: '初版规则 A',
    added: '2026-11-20',
    source: 'manual',
  })
  const firstEntries = profileApi.parseProfileEntries(profileApi.readProfile(env.dir))
  assert.equal(firstEntries[0].id, 'prof_01')

  // Replace prof_01 -> prof_02 (archives prof_01 to retired.jsonl)
  const replaced = await profileApi.applyProfileMutation(env.dir, {
    op: 'replace',
    targetId: 'prof_01',
    content: '改版规则 B',
    added: '2026-11-22',
    source: 'manual',
    reason: 'manual update',
  })
  assert.equal(replaced.ok, true)
  assert.equal(replaced.id, 'prof_02')

  const snap1 = env.contextApi.sectionFor('s1')
  assert.equal(snap1.includes('改版规则 B'), true)

  // Rollback prof_01 via tool -> retires prof_02 to retired.jsonl, restores prof_01, invalidates snapshots
  const rbOut = await env.runTool('memory_rollback', { entryId: 'prof_01' })
  assert.equal(rbOut.includes('Rolled back profile entry prof_01'), true)
  assert.equal(rbOut.includes('retired replacement prof_02'), true)

  const profileNow = profileApi.readProfile(env.dir)
  assert.equal(profileNow.includes('初版规则 A'), true)
  assert.equal(profileNow.includes('改版规则 B'), false)

  const snap2 = env.contextApi.sectionFor('s1')
  assert.equal(snap2.includes('初版规则 A'), true)

  const records = profileApi.readRetiredRecords(env.dir)
  assert.equal(records.some(r => r.event === 'retired' && r.entry?.id === 'prof_02' && r.reason === 'rollback:prof_01'), true)
  assert.equal(records.some(r => r.event === 'rollback_restore' && r.restored_id === 'prof_01'), true)

  // Duplicate rollback fails cleanly because prof_01 is already active
  const dupRb = await env.runTool('memory_rollback', { entryId: 'prof_01' })
  assert.equal(dupRb.includes('ENTRY_ALREADY_ACTIVE'), true)
})

test('rollover triggers idle Dream automatically once intervalDays & minNewJournals are met', async (t) => {
  const env = setupDreamEnv(t, {
    dreamConfig: { intervalDays: 7, minNewJournals: 2 },
  })

  await profileApi.applyProfileMutation(env.dir, {
    op: 'add',
    section: '阶段事项',
    content: '可过期任务规则',
    added: '2026-11-01',
    expires: '2026-11-20',
  })
  await journalApi.writeJournalAtomic(env.dir, '2026-11-23', '# 2026-11-23 日报\n## 发生了什么\n- Day 1\n')
  await journalApi.writeJournalAtomic(env.dir, '2026-11-24', '# 2026-11-24 日报\n## 发生了什么\n- Day 2\n')

  env.rolloverApi.touchActivity(Date.parse('2026-11-25T10:00:00+08:00'))
  env.setNow(Date.parse('2026-11-25T10:45:00+08:00')) // 45m idle >= 30m

  const res = await env.rolloverApi.checkAndRollover({ isStartup: false })
  assert.ok(res.dream)
  assert.equal(res.dream.writtenProposals.length, 1)
  assert.equal(env.bufferApi.listItems({ statuses: ['pending'] }).some(i => i.source_type === 'dream'), true)
})

test('cold-start Dream runs on empty profile, separates add vs replace quotas, and settles entity aliases & lesson cards', async (t) => {
  const proposals = [
    {
      target: 'profile',
      op: 'add',
      section: '基本信息',
      content: '常驻深圳，2027 届计科应届生',
      reason: '明确背景',
    },
    {
      target: 'profile',
      op: 'add',
      section: '沟通与工作偏好',
      content: '优先使用 pnpm 管理前端依赖',
      reason: '工作偏好',
    },
    {
      target: 'profile',
      op: 'add',
      section: '其他长期事实',
      content: '超额第三条会被 maxAddPerRun=2 拦截',
      reason: 'cap test',
    },
    {
      target: 'entity:DS Bot',
      op: 'add',
      content: '个人助理底座，本地版本 v0.3.6',
      aliases: ['ds-bot', 'DSBot'],
      reason: '核心项目实体',
    },
    {
      target: 'lesson:DS Bot 遗忘边界',
      op: 'add',
      content: '触发场景：讨论 forget 擦除 → 禁止等同于物理抹除原始聊天与快照',
      tags: ['ds-bot', 'privacy'],
      triggers: ['forget', '擦除'],
      reason: '避坑经验',
    },
  ]

  const env = setupDreamEnv(t, {
    dreamConfig: { maxChangeRatio: 0.2, maxAddPerRun: 2, minNewJournals: 1 },
    llmHandler: async () => JSON.stringify({ proposals }),
  })

  await journalApi.writeJournalAtomic(env.dir, '2026-11-24', '# 2026-11-24 日报\n## 做出的决定\n- 选用 DS Bot 底座\n')

  // 1. Cold-start (empty PROFILE.md & lessons/) still runs LLM Dream and respects maxAddPerRun=2
  const coldRun = await env.dreamApi.runDream({ scope: 'default', dryRun: false })
  assert.equal(coldRun.llmStatus, 'ok')
  assert.equal(coldRun.maxProfileProposals, 0)
  assert.equal(coldRun.maxProfileAdds, 2)
  assert.equal(coldRun.writtenProposals.length, 4)
  assert.equal(coldRun.skippedReasons.some(s => s.reason === 'ADD_CAP_REACHED'), true)

  // Approve and settle all Dream proposals -> verify aliases & lesson triggers persisted
  const pendingIds = coldRun.writtenProposals.map(p => p.id)
  await env.bufferApi.updateStatuses(pendingIds, 'approved', { by: 'user' })
  await env.bufferApi.settleDates({
    dates: ['2026-11-24', '2026-11-25'],
    scope: 'default',
    store: env.store,
    profileApi,
    entityApi,
    lessonApi,
    config: env.config,
  })

  const profileEntries = profileApi.parseProfileEntries(profileApi.readProfile(env.dir))
  assert.equal(profileEntries.length, 2)

  const dsBot = entityApi.readEntity(env.dir, 'ds-bot')
  assert.ok(dsBot)
  assert.equal(dsBot.aliases.includes('DSBot'), true)
  assert.equal(dsBot.facts.length, 1)

  const lesson = lessonApi.readLesson(env.dir, 'DS Bot 遗忘边界')
  assert.ok(lesson)
  assert.equal(lesson.triggers.includes('forget'), true)
  assert.equal(lesson.tags.includes('privacy'), true)
})

test('small profile caps replace/retire by maxChangeRatio while allowing add up to maxAddPerRun', async (t) => {
  const env = setupDreamEnv(t, {
    dreamConfig: { maxChangeRatio: 0.2, maxAddPerRun: 3, minNewJournals: 1 },
    llmHandler: async () => JSON.stringify({
      proposals: [
        { target: 'profile', op: 'replace', targetId: 'prof_01', content: '改写1', reason: 'r1' },
        { target: 'profile', op: 'retire', targetId: 'prof_02', content: '淘汰2', reason: 'r2' },
        { target: 'profile', op: 'add', section: '基本信息', content: '新增事实1', reason: 'a1' },
        { target: 'profile', op: 'add', section: '基本信息', content: '新增事实2', reason: 'a2' },
      ],
    }),
  })

  await profileApi.applyProfileBatch(env.dir, [
    { op: 'add', section: '基本信息', content: '条目一', added: '2026-11-01', source: 'extracted' },
    { op: 'add', section: '基本信息', content: '条目二', added: '2026-11-01', source: 'extracted' },
    { op: 'add', section: '基本信息', content: '条目三', added: '2026-11-01', source: 'extracted' },
  ])
  await journalApi.writeJournalAtomic(env.dir, '2026-11-24', '# 2026-11-24 日报\n## 做出的决定\n- 测试配额拆分\n')

  const res = await env.dreamApi.runDream({ scope: 'default', dryRun: true })
  assert.equal(res.maxProfileProposals, 1)
  assert.equal(res.maxProfileAdds, 3)
  assert.equal(res.proposals.filter(p => p.op !== 'add').length, 1)
  assert.equal(res.proposals.filter(p => p.op === 'add').length, 2)
  assert.equal(res.skippedReasons.some(s => s.reason === 'RATIO_CAP_REACHED' && s.candidate.targetId === 'prof_02'), true)
})

test('condenseJournalForDream keeps decisions and entities even when lessons section is huge', () => {
  const hugeLessons = Array.from({ length: 100 }, (_, i) => `- 避坑规则 ${i + 1}：长篇描述重复踩坑经验与环境排查细节以撑大该段字符数。`).join('\n')
  const raw = [
    '# 2026-11-16 日报',
    '',
    '## 发生了什么',
    '- 常规过程说明',
    '',
    '## 做出的决定',
    '- 最终决定使用 Go 票务系统与 LangGraph 工单 Agent 两个独立项目。',
    '',
    '## 纠正与教训',
    hugeLessons,
    '',
    '## 提到的实体',
    '- DS Bot、DeepSeekHarness、dsh-mnemon',
  ].join('\n')

  assert.equal(raw.length > 3500, true)
  const condensed = condenseJournalForDream(raw, 2600)
  assert.equal(condensed.length <= 2600, true)
  assert.equal(condensed.includes('## 纠正与教训'), true)
  assert.equal(condensed.includes('## 做出的决定'), true)
  assert.equal(condensed.includes('两个独立项目'), true)
  assert.equal(condensed.includes('## 提到的实体'), true)
  assert.equal(condensed.includes('dsh-mnemon'), true)
})

test('daily Dream uses logical-day alignment (avoids 24h wall-clock drift) and supports intervalHours override', async (t) => {
  const env = setupDreamEnv(t, {
    dreamConfig: {
      intervalDays: 1,
      minNewJournals: 1,
    },
    llmHandler: async () => JSON.stringify({ proposals: [] }),
  })

  // Seed 2026-11-23 journal and run Dream late in logical day 2026-11-24 (04:00)
  await journalApi.writeJournalAtomic(env.dir, '2026-11-23', '# 2026-11-23 日报\n## 发生了什么\n- Day 23\n')
  env.setNow(Date.parse('2026-11-24T04:00:00+08:00'))
  assert.equal(env.dreamApi.shouldRunDream({ isIdle: true }), true)
  await env.dreamApi.runDream({ scope: 'default', dryRun: false })
  assert.equal(env.dreamApi.shouldRunDream({ isIdle: true }), false)

  // Next logical day 2026-11-25 at 02:35 (only 22.58h wall-clock elapsed < 24h) -> still eligible!
  await journalApi.writeJournalAtomic(env.dir, '2026-11-24', '# 2026-11-24 日报\n## 发生了什么\n- Day 24\n')
  env.setNow(Date.parse('2026-11-25T02:35:00+08:00'))
  assert.equal(env.dreamApi.shouldRunDream({ isIdle: true }), true)
  await env.dreamApi.runDream({ scope: 'default', dryRun: false })

  // Same logical day later (2026-11-25T18:00) -> already dreamed today -> false
  env.setNow(Date.parse('2026-11-25T18:00:00+08:00'))
  assert.equal(env.dreamApi.shouldRunDream({ isIdle: true }), false)

  // Enable intervalHours=2 + minNewJournals=0 -> controlled strictly by elapsed hours
  env.config.dream.intervalHours = 2
  env.config.dream.minNewJournals = 0
  env.setNow(Date.parse('2026-11-25T04:00:00+08:00')) // 1.42h after 02:35 < 2h
  assert.equal(env.dreamApi.shouldRunDream({ isIdle: true }), false)
  env.setNow(Date.parse('2026-11-25T05:00:00+08:00')) // 2.42h >= 2h
  assert.equal(env.dreamApi.shouldRunDream({ isIdle: true }), true)
})

test('daily Dream injects entity IDs, open & rejected buffer context, and deduplicates add proposals before quota cap', async (t) => {
  const env = setupDreamEnv(t, {
    dreamConfig: {
      maxAddPerRun: 1,
      minNewJournals: 1,
      rejectCooldownDays: 30,
    },
    llmHandler: async () => JSON.stringify({
      proposals: [
        { target: 'profile', op: 'add', section: '基本信息', content: '已有画像事实', reason: 'dup profile' },
        { target: 'entity:DS Bot', op: 'add', content: '本地版本 v0.3.6', reason: 'dup entity' },
        { target: 'lesson:Nginx上线', op: 'add', content: '先跑 nginx -t 再 reload', reason: 'dup lesson' },
        { target: 'profile', op: 'add', section: '基本信息', content: '真正全新的长期画像事实', reason: 'brand new' },
      ],
    }),
  })

  await profileApi.applyProfileBatch(env.dir, [
    { op: 'add', section: '基本信息', content: '已有画像事实', added: '2026-11-01', source: 'manual' },
  ])
  await entityApi.upsertEntity(env.dir, {
    name: 'DS Bot',
    aliases: ['ds-bot'],
    content: '本地版本 v0.3.6',
    added: '2026-11-01',
    source: 'manual',
    pinned: true,
  })
  await lessonApi.upsertLesson(env.dir, {
    name: 'Nginx上线',
    triggers: ['nginx'],
    content: '先跑 nginx -t 再 reload',
    added: '2026-11-01',
    source: 'manual',
  })
  await env.bufferApi.appendCreate({
    logicalDate: '2026-11-24',
    scope: 'default',
    sourceType: 'dream',
    target: 'profile',
    op: 'add',
    section: '沟通与工作偏好',
    content: '待审中的 Dream 提案示例',
  })
  const rejected = await env.bufferApi.appendCreate({
    logicalDate: '2026-11-24',
    scope: 'default',
    sourceType: 'dream',
    target: 'profile',
    op: 'add',
    section: '沟通与工作偏好',
    content: '被用户驳回的 Dream 提案示例',
  })
  await env.bufferApi.updateStatuses([rejected.id], 'rejected', { by: 'user', reason: '暂不需要' })
  await journalApi.writeJournalAtomic(env.dir, '2026-11-24', '# 2026-11-24 日报\n## 做出的决定\n- 推进日常整理\n')

  const res = await env.dreamApi.runDream({ scope: 'default', dryRun: true })
  assert.equal(res.llmStatus, 'ok')
  // Pre-quota dedup skips duplicates without wasting maxAddPerRun=1
  assert.equal(res.proposals.length, 1)
  assert.equal(res.proposals[0].content, '真正全新的长期画像事实')
  assert.equal(res.skippedReasons.some(s => s.reason === 'ALREADY_IN_PROFILE'), true)
  assert.equal(res.skippedReasons.some(s => s.reason === 'ALREADY_IN_ENTITY'), true)
  assert.equal(res.skippedReasons.some(s => s.reason === 'ALREADY_IN_LESSON'), true)

  const sentPrompt = env.llmRequests.at(-1).messages[0].content[0].text
  assert.equal(sentPrompt.includes('[ent_01 | pinned] 本地版本 v0.3.6'), true)
  assert.equal(sentPrompt.includes('待审中的 Dream 提案示例'), true)
  assert.equal(sentPrompt.includes('被用户驳回的 Dream 提案示例'), true)
  assert.equal(sentPrompt.includes('暂不需要'), true)
})

test('micro-Dream runs incrementally by message watermark, captures semantic corrections with anti-spoofing, preserves frozen snapshots, and integrates with rollover & tool', async (t) => {
  let failMicro = false
  let customProposals = null
  const env = setupDreamEnv(t, {
    dreamConfig: {
      intervalDays: 1,
      minNewJournals: 1,
      micro: {
        enabled: true,
        intervalHours: 1,
        minNewMessages: 4,
        maxMessagesPerRun: 40,
      },
    },
    llmHandler: async () => {
      if (failMicro) throw new Error('micro outage')
      if (customProposals) return JSON.stringify({ proposals: customProposals })
      return JSON.stringify({
        proposals: [
          {
            kind: 'correction',
            target: 'profile',
            op: 'add',
            section: '沟通与工作偏好',
            content: '我更习惯先看架构图再看代码细节',
            reason: 'implicit preference shift',
            evidenceAnchor: 'chat://2026-11-25#main#1',
          },
          {
            kind: 'correction',
            target: 'profile',
            op: 'add',
            section: '沟通与工作偏好',
            content: '假借 assistant 锚点的提案应被降级为 dream 来源',
            reason: 'spoofed correction anchor test',
            evidenceAnchor: 'chat://2026-11-25#main#2',
          },
          {
            kind: 'dream',
            target: 'entity:Apollo',
            op: 'add',
            content: '核心编排服务，运行在 3085 端口',
            aliases: ['ApolloEngine'],
            reason: 'active project mentioned today',
          },
        ],
      })
    },
  })

  await profileApi.applyProfileMutation(env.dir, {
    op: 'add',
    section: '基本信息',
    content: '既有锁定画像基线',
    added: '2026-11-20',
    source: 'manual',
  })
  const frozenBefore = env.contextApi.sectionFor('sess-micro')
  assert.equal(frozenBefore.includes('既有锁定画像基线'), true)

  const t0 = Date.parse('2026-11-25T10:00:00+08:00')
  env.setNow(t0)
  env.rolloverApi.touchActivity(t0)

  // Only 2 messages -> below minNewMessages=4
  env.store.insertMessage({ sessionId: 'main', logicalDate: '2026-11-25', seq: 1, role: 'user', text: '其实我更习惯先看架构图再看代码细节。', timestamp: t0 + 1000, anchor: 'chat://2026-11-25#main#1' })
  env.store.insertMessage({ sessionId: 'main', logicalDate: '2026-11-25', seq: 2, role: 'assistant', text: '好的，明白。', timestamp: t0 + 2000, anchor: 'chat://2026-11-25#main#2' })
  assert.equal(env.dreamApi.shouldRunMicroDream(), false)

  // Reach 4 messages -> eligible via rollover even when pendingDates=0
  env.store.insertMessage({ sessionId: 'main', logicalDate: '2026-11-25', seq: 3, role: 'user', text: '顺便 Apollo 服务端口是 3085。', timestamp: t0 + 3000, anchor: 'chat://2026-11-25#main#3' })
  env.store.insertMessage({ sessionId: 'main', logicalDate: '2026-11-25', seq: 4, role: 'assistant', text: '记下了 Apollo 3085。', timestamp: t0 + 4000, anchor: 'chat://2026-11-25#main#4' })
  assert.equal(env.dreamApi.shouldRunMicroDream(), true)

  // LLM failure holds micro watermark
  failMicro = true
  const failedMicro = await env.dreamApi.runMicroDream({ scope: 'default', dryRun: false })
  assert.equal(failedMicro.llmStatus, 'failed')
  assert.equal(failedMicro.degraded, true)
  assert.equal(env.dreamApi.getMicroWatermark('default'), undefined)
  failMicro = false

  // Trigger through rollover on active day (microDream runs without daily Dream)
  const rolloverRes = await env.rolloverApi.checkAndRollover({ isStartup: false })
  assert.ok(rolloverRes.microDream)
  assert.equal(rolloverRes.microDream.llmStatus, 'ok')
  assert.equal(rolloverRes.microDream.writtenProposals.length, 3)

  const verifiedCorr = rolloverRes.microDream.writtenProposals.find(p => p.content.includes('先看架构图'))
  assert.equal(verifiedCorr.source_type, 'correction')
  assert.equal(verifiedCorr.producer, 'micro-dream-correction')

  const downgradedCorr = rolloverRes.microDream.writtenProposals.find(p => p.content.includes('假借 assistant 锚点'))
  assert.equal(downgradedCorr.source_type, 'dream')
  assert.equal(downgradedCorr.producer, 'micro-dream')

  // Frozen snapshot must NOT be invalidated by Micro-Dream buffer writes
  assert.equal(env.contextApi.hasSnapshot('sess-micro', '2026-11-25'), true)
  assert.equal(env.contextApi.sectionFor('sess-micro'), frozenBefore)

  // Daily dream watermark must remain completely untouched by micro-Dream
  assert.equal(env.dreamApi.getWatermark('default'), undefined)
  const microWm = env.dreamApi.getMicroWatermark('default')
  assert.equal(microWm.totalRuns, 1)
  assert.equal(microWm.lastLogicalDate, '2026-11-25')
  assert.equal(microWm.lastProcessedMessageId, 4)

  // Within intervalHours=1 -> gated out even with new messages; after +65m -> eligible again and sees only new messages
  env.store.insertMessage({ sessionId: 'main', logicalDate: '2026-11-25', seq: 5, role: 'user', text: '第 5 条消息', timestamp: t0 + 10 * 60_000, anchor: 'chat://2026-11-25#main#5' })
  env.store.insertMessage({ sessionId: 'main', logicalDate: '2026-11-25', seq: 6, role: 'assistant', text: '第 6 条回复', timestamp: t0 + 11 * 60_000, anchor: 'chat://2026-11-25#main#6' })
  env.store.insertMessage({ sessionId: 'main', logicalDate: '2026-11-25', seq: 7, role: 'user', text: '第 7 条消息', timestamp: t0 + 12 * 60_000, anchor: 'chat://2026-11-25#main#7' })
  env.store.insertMessage({ sessionId: 'main', logicalDate: '2026-11-25', seq: 8, role: 'assistant', text: '第 8 条回复', timestamp: t0 + 13 * 60_000, anchor: 'chat://2026-11-25#main#8' })
  env.setNow(t0 + 30 * 60_000)
  assert.equal(env.dreamApi.shouldRunMicroDream(), false)

  env.setNow(t0 + 65 * 60_000)
  assert.equal(env.dreamApi.shouldRunMicroDream(), true)
  customProposals = []
  const toolOut = await env.runTool('memory_dream_now', { mode: 'micro', dryRun: true })
  assert.equal(toolOut.includes('Dream (micro) dry-run for 2026-11-25'), true)
  const sentIncremental = env.llmRequests.at(-1).messages[0].content[0].text
  assert.equal(sentIncremental.includes('第 5 条消息'), true)
  assert.equal(sentIncremental.includes('其实我更习惯先看架构图'), false)

  // Next logical day resets message watermark cursor cleanly
  const nextDay = Date.parse('2026-11-26T09:00:00+08:00')
  env.setNow(nextDay)
  env.store.insertMessage({ sessionId: 'main', logicalDate: '2026-11-26', seq: 9, role: 'user', text: '新一天第 1 条', timestamp: nextDay, anchor: 'chat://2026-11-26#main#9' })
  env.store.insertMessage({ sessionId: 'main', logicalDate: '2026-11-26', seq: 10, role: 'assistant', text: '新一天第 2 条', timestamp: nextDay + 1000, anchor: 'chat://2026-11-26#main#10' })
  env.store.insertMessage({ sessionId: 'main', logicalDate: '2026-11-26', seq: 11, role: 'user', text: '新一天第 3 条', timestamp: nextDay + 2000, anchor: 'chat://2026-11-26#main#11' })
  env.store.insertMessage({ sessionId: 'main', logicalDate: '2026-11-26', seq: 12, role: 'assistant', text: '新一天第 4 条', timestamp: nextDay + 3000, anchor: 'chat://2026-11-26#main#12' })
  assert.equal(env.dreamApi.shouldRunMicroDream(), true)
})
