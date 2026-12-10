import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createBufferApi } from '../src/buffer.js'
import { createBriefingApi } from '../src/briefing.js'
import { normalizeConfig } from '../src/config.js'
import { createContextApi } from '../src/context.js'
import { createDigestApi } from '../src/digest.js'
import * as entityApi from '../src/entities.js'
import { createIngestApi } from '../src/ingest.js'
import * as journalApi from '../src/journal.js'
import * as lessonApi from '../src/lessons.js'
import * as profileApi from '../src/profile.js'
import { classifyRolloverError, createRolloverApi } from '../src/rollover.js'
import { createMemoryStore } from '../src/store.js'
import { createToolsApi } from '../src/tools.js'

function createMockCtx(streamImpl) {
  const registered = new Map()
  return {
    emitted: [],
    registered,
    llm: {
      stream(request) {
        return streamImpl(request)
      },
    },
    emit(name, payload) {
      this.emitted.push({ name, payload })
    },
    effect(fn) { return fn() },
    tools: {
      register(def, opts) {
        registered.set(def.name, { def, opts })
        return () => registered.delete(def.name)
      },
    },
    systemPrompt: { section() { return () => {} } },
    on() { return () => {} },
  }
}

async function* singleTextStream(text) {
  yield { type: 'text-delta', text }
  yield { type: 'finish', finishReason: 'stop' }
}

async function waitUntil(fn, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.ok(fn(), `Timed out waiting after ${timeoutMs}ms`)
}

test('startup auth failure classifies recoverable and auto-catches up after first live assistant reply without 30m idle', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-resilience-auth-'))
  let nowMs = Date.parse('2026-12-10T09:00:00+08:00')
  const clock = { now: () => nowMs }
  const config = normalizeConfig({
    home: dir,
    timeZone: 'Asia/Shanghai',
    idleMinutes: 30,
    llm: { provider: 'deepseek', model: 'deepseek-chat' },
  })
  const store = createMemoryStore(join(dir, 'archive.sqlite'))

  let signedIn = false
  let llmCalls = 0
  const ctx = createMockCtx(async function* (request) {
    llmCalls += 1
    if (!signedIn) {
      throw Object.assign(new Error('Sign in required'), { code: 'ACCOUNT_SIGN_IN_REQUIRED' })
    }
    const match = /目标逻辑日期：(\d{4}-\d{2}-\d{2})/.exec(request.messages[0].content[0].text)
    const date = match?.[1] ?? '2026-12-09'
    yield* singleTextStream(`# ${date} 日报\n## 发生了什么\n- [chat://${date}#s1#1] 完成登录恢复测试。\n## 做出的决定\n- （无）\n## 新建/变更的事项\n- （无）\n## 纠正与教训\n- （无）\n## 悬而未决的问题\n- （无）\n## 提到的实体\n- （无）`)
  })

  const bufferApi = createBufferApi({ home: dir, config, profileApi, lessonApi, clock })
  const digestApi = createDigestApi({ ctx, config, store, bufferApi, profileApi, journalApi, entityApi, lessonApi, clock })
  const rolloverApi = createRolloverApi({
    ctx,
    config,
    store,
    digestApi,
    journalApi,
    bufferApi,
    clock,
    readyCatchupDelayMs: 20,
  })
  const ingestApi = createIngestApi({ ctx, config, store, rolloverApi, bufferApi, clock })
  const briefingApi = createBriefingApi({ ctx, config, store, journalApi, bufferApi, profileApi, entityApi, lessonApi, clock })

  t.after(() => {
    rolloverApi.stopReadyTimer()
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  // Seed yesterday's chat so 2026-12-09 needs rollover
  store.insertMessage({
    sessionId: 's1',
    logicalDate: '2026-12-09',
    seq: 1,
    role: 'user',
    text: '昨天讨论 Bot 界面布局',
    timestamp: Date.parse('2026-12-09T18:00:00+08:00'),
    anchor: 'chat://2026-12-09#s1#1',
  })

  // Startup catch-up hits ACCOUNT_SIGN_IN_REQUIRED
  const startupRes = await rolloverApi.checkAndRollover({ isStartup: true })
  assert.equal(startupRes.failed.length, 1)
  assert.equal(startupRes.failed[0].errorKind, 'recoverable')
  const stateAfterFail = store.getRolloverState('2026-12-09')
  assert.equal(stateAfterFail.status, 'failed')
  assert.equal(stateAfterFail.error_kind, 'recoverable')
  assert.ok(stateAfterFail.next_retry_at > nowMs)

  // Briefing before recovery must alert about failed 2026-12-09 rollover
  const preBriefing = briefingApi.getMorningBriefing({ date: '2026-12-10' })
  assert.equal(preBriefing.hasContent, true)
  assert.equal(preBriefing.rolloverAlerts.length, 1)
  assert.equal(preBriefing.rolloverAlerts[0].logicalDate, '2026-12-09')
  assert.match(preBriefing.markdown, /待补跑 \/ 异常日结提醒/)

  // Now user logs in and chats on 2026-12-10 (idle=0 minutes, NOT 30m!)
  signedIn = true
  nowMs = Date.parse('2026-12-10T09:05:00+08:00')
  const session = { id: 's1', header: { id: 's1', origin: 'main' } }
  ingestApi.handleSessionEvent(session, {
    type: 'user/message',
    seq: 2,
    time: nowMs,
    surfaceOp: 'append',
    data: { content: [{ type: 'text', text: '早啊，今天继续' }], source: { kind: 'user' } },
  })
  ingestApi.handleSessionEvent(session, {
    type: 'assistant/message',
    seq: 3,
    time: nowMs + 1000,
    surfaceOp: 'append',
    data: { message: { content: [{ type: 'text', text: '早上好！已就绪。' }] } },
  })

  // Readiness hook schedules background catch-up automatically without waiting 30m idle
  await waitUntil(() => store.getRolloverState('2026-12-09')?.status === 'done', 3000)
  assert.match(journalApi.readJournal(dir, '2026-12-09'), /2026-12-09 日报/)
  assert.equal(llmCalls, 2)
  assert.equal(briefingApi.getMorningBriefing({ date: '2026-12-10' }).rolloverAlerts.length, 0)
})

test('multi-day backlog stops cleanly on recoverable error, shows honest diffDays, and clears alert on memory_digest_now', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-resilience-backlog-'))
  const nowMs = Date.parse('2026-12-10T10:00:00+08:00')
  const clock = { now: () => nowMs }
  const config = normalizeConfig({
    home: dir,
    timeZone: 'Asia/Shanghai',
    llm: { provider: 'deepseek', model: 'deepseek-chat' },
  })
  const store = createMemoryStore(join(dir, 'archive.sqlite'))

  let failDate = '2026-12-07'
  const calledDates = []
  const ctx = createMockCtx(async function* (request) {
    const match = /目标逻辑日期：(\d{4}-\d{2}-\d{2})/.exec(request.messages[0].content[0].text)
    const date = match?.[1]
    calledDates.push(date)
    if (date === failDate) {
      throw Object.assign(new Error('429 Too Many Requests'), { code: 'RATE_LIMIT' })
    }
    yield* singleTextStream(`# ${date} 日报\n## 发生了什么\n- [chat://${date}#s1#1] 工作日志。\n## 做出的决定\n- （无）\n## 新建/变更的事项\n- （无）\n## 纠正与教训\n- （无）\n## 悬而未决的问题\n- （无）\n## 提到的实体\n- （无）`)
  })

  const bufferApi = createBufferApi({ home: dir, config, profileApi, lessonApi, clock })
  const digestApi = createDigestApi({ ctx, config, store, bufferApi, profileApi, journalApi, entityApi, lessonApi, clock })
  const contextApi = createContextApi({ ctx, config, store, profileApi, journalApi, bufferApi, entityApi, lessonApi, clock })
  const rolloverApi = createRolloverApi({ ctx, config, store, digestApi, contextApi, journalApi, bufferApi, clock })
  const briefingApi = createBriefingApi({ ctx, config, store, journalApi, bufferApi, profileApi, entityApi, lessonApi, contextApi, clock })
  const toolsApi = createToolsApi({
    ctx,
    config,
    store,
    bufferApi,
    journalApi,
    digestApi,
    contextApi,
    entityApi,
    lessonApi,
    briefingApi,
    profileApi,
    clock,
  })
  toolsApi.install()

  t.after(() => {
    rolloverApi.stopReadyTimer()
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  for (const [idx, d] of ['2026-12-06', '2026-12-07', '2026-12-08'].entries()) {
    store.insertMessage({
      sessionId: 's1',
      logicalDate: d,
      seq: idx + 1,
      role: 'user',
      text: `消息 ${d}`,
      timestamp: Date.parse(`${d}T12:00:00+08:00`),
      anchor: `chat://${d}#s1#${idx + 1}`,
    })
  }

  const res = await rolloverApi.checkAndRollover({ isStartup: true })
  assert.deepEqual(calledDates, ['2026-12-06', '2026-12-07'])
  assert.equal(res.rolledOver.map(r => r.date).join(','), '2026-12-06')
  assert.equal(res.failed[0].date, '2026-12-07')
  assert.equal(store.getRolloverState('2026-12-06').status, 'done')
  assert.equal(store.getRolloverState('2026-12-07').status, 'failed')
  assert.equal(store.getRolloverState('2026-12-08'), undefined)

  // Honest diffDays heading + rollover alerts in morning briefing
  const briefing = briefingApi.getMorningBriefing({ date: '2026-12-10' })
  assert.match(briefing.markdown, /最近日报亮点（2026-12-06 · 4 天前）/)
  assert.equal(briefing.rolloverAlerts.map(a => a.logicalDate).join(','), '2026-12-07,2026-12-08')

  // Manual memory_digest_now clears failed rollover_state
  failDate = null
  const out = await ctx.registered.get('memory_digest_now').def.execute({ date: '2026-12-07' }, { agent: { id: 's1' } })
  assert.match(out, /Generated journal for 2026-12-07/)
  assert.equal(store.getRolloverState('2026-12-07').status, 'done')
  assert.equal(store.getRolloverState('2026-12-07').error, null)
})

test('lease recovery reclaims crashed running rows, skips active leases, and caps permanent retries', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-resilience-lease-'))
  let nowMs = Date.parse('2026-12-10T11:00:00+08:00')
  const clock = { now: () => nowMs }
  const config = normalizeConfig({
    home: dir,
    timeZone: 'Asia/Shanghai',
    llm: { provider: 'deepseek', model: 'deepseek-chat' },
  })
  const store = createMemoryStore(join(dir, 'archive.sqlite'))

  assert.equal(classifyRolloverError(new Error('ACCOUNT_SIGN_IN_REQUIRED')), 'recoverable')
  assert.equal(classifyRolloverError(new Error('HTTP 429 rate limit')), 'recoverable')
  assert.equal(classifyRolloverError(new Error('malformed prompt schema bug')), 'permanent')

  const calledDates = []
  const ctx = createMockCtx(async function* (request) {
    const match = /目标逻辑日期：(\d{4}-\d{2}-\d{2})/.exec(request.messages[0].content[0].text)
    const date = match?.[1]
    calledDates.push(date)
    if (date === '2026-12-06') {
      throw new Error('malformed prompt schema bug')
    }
    yield* singleTextStream(`# ${date} 日报\n## 发生了什么\n- [chat://${date}#s1#1] 恢复成功。\n## 做出的决定\n- （无）\n## 新建/变更的事项\n- （无）\n## 纠正与教训\n- （无）\n## 悬而未决的问题\n- （无）\n## 提到的实体\n- （无）`)
  })

  const bufferApi = createBufferApi({ home: dir, config, profileApi, lessonApi, clock })
  const digestApi = createDigestApi({ ctx, config, store, bufferApi, profileApi, journalApi, entityApi, lessonApi, clock })
  const rolloverApi = createRolloverApi({
    ctx,
    config,
    store,
    digestApi,
    journalApi,
    bufferApi,
    clock,
    maxPermanentAttempts: 3,
    backoffBaseMs: 10_000,
  })

  t.after(() => {
    rolloverApi.stopReadyTimer()
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  for (const [idx, d] of ['2026-12-04', '2026-12-05', '2026-12-06'].entries()) {
    store.insertMessage({
      sessionId: 's1',
      logicalDate: d,
      seq: idx + 1,
      role: 'user',
      text: `msg ${d}`,
      timestamp: Date.parse(`${d}T12:00:00+08:00`),
      anchor: `chat://${d}#s1#${idx + 1}`,
    })
  }

  // Expired running lease -> should be reclaimed; active running lease -> should be skipped
  store.setRolloverState('2026-12-04', 'default', {
    status: 'running',
    attempts: 1,
    updatedAt: nowMs - 900_000,
    leaseExpiresAt: nowMs - 1000,
  })
  store.setRolloverState('2026-12-05', 'default', {
    status: 'running',
    attempts: 1,
    updatedAt: nowMs - 1000,
    leaseExpiresAt: nowMs + 300_000,
  })

  await rolloverApi.checkAndRollover({ isStartup: true })
  assert.equal(store.getRolloverState('2026-12-04').status, 'done')
  assert.equal(store.getRolloverState('2026-12-04').attempts, 2)
  assert.equal(store.getRolloverState('2026-12-05').status, 'running')
  assert.equal(calledDates.includes('2026-12-05'), false)

  // Permanent error stops retrying after 3 attempts
  await rolloverApi.checkAndRollover({ isStartup: true }) // attempt 2
  await rolloverApi.checkAndRollover({ isStartup: true }) // attempt 3 (exhausted)
  assert.equal(store.getRolloverState('2026-12-06').attempts, 3)
  assert.equal(store.getRolloverState('2026-12-06').next_retry_at, null)

  const beforeSkipCount = calledDates.length
  await rolloverApi.checkAndRollover({ isStartup: true })
  assert.equal(calledDates.length, beforeSkipCount)
})

test('approval settles immediately by default across restarts and only defers when settleNow is false', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-resilience-settle-'))
  const nowMs = Date.parse('2026-12-10T12:00:00+08:00')
  const clock = { now: () => nowMs }
  const config = normalizeConfig({ home: dir, timeZone: 'Asia/Shanghai' })
  const dbPath = join(dir, 'archive.sqlite')
  let store = createMemoryStore(dbPath)
  const ctx = createMockCtx(async function* () {})

  const bufferApi = createBufferApi({ home: dir, config, profileApi, lessonApi, clock })
  const contextApi = createContextApi({ ctx, config, store, profileApi, journalApi, bufferApi, entityApi, lessonApi, clock })
  const briefingApi = createBriefingApi({ ctx, config, store, journalApi, bufferApi, profileApi, entityApi, lessonApi, contextApi, clock })
  const toolsApi = createToolsApi({
    ctx,
    config,
    store,
    bufferApi,
    journalApi,
    contextApi,
    entityApi,
    lessonApi,
    briefingApi,
    profileApi,
    clock,
  })
  toolsApi.install()

  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  const itemA = await bufferApi.appendCreate({
    logicalDate: '2026-12-09',
    sourceType: 'correction',
    target: 'profile',
    section: '长期规矩与边界',
    content: '默认批准立刻落盘，不留僵尸状态',
  })
  const itemB = await bufferApi.appendCreate({
    logicalDate: '2026-12-09',
    sourceType: 'extracted',
    target: 'entity:BotGateway',
    content: '网关监听端口 3085',
  })
  const itemC = await bufferApi.appendCreate({
    logicalDate: '2026-12-09',
    sourceType: 'extracted',
    target: 'profile',
    content: '显式传入 settleNow=false 才延后落盘',
  })

  // 1) memory_briefing confirm without settleNow -> settles immediately
  const briefingOut = await ctx.registered.get('memory_briefing').def.execute(
    { action: 'confirm', approveIds: [itemA.id] },
    { agent: { id: 'chief' } },
  )
  assert.match(briefingOut, /Immediate settlement committed 1 item/)
  assert.match(profileApi.readProfile(dir), /默认批准立刻落盘/)

  // 2) memory_buffer_manage approve without settleNow -> settles entity immediately
  const bufOut = await ctx.registered.get('memory_buffer_manage').def.execute(
    { action: 'approve', ids: [itemB.id] },
    { agent: { id: 'chief' } },
  )
  assert.match(bufOut, /Immediate settlement committed 1 item/)
  assert.equal(entityApi.readEntity(dir, 'BotGateway').facts[0].content, '网关监听端口 3085')

  // 3) Explicit settleNow: false defers
  const defOut = await ctx.registered.get('memory_buffer_manage').def.execute(
    { action: 'approve', ids: [itemC.id], settleNow: false },
    { agent: { id: 'chief' } },
  )
  assert.match(defOut, /daily rollover/)

  // Verify no zombie approved rows for itemA/itemB across buffer reload
  const reloadedBuffer = createBufferApi({ home: dir, config, profileApi, lessonApi, clock })
  assert.deepEqual(reloadedBuffer.listItems({ statuses: ['approved'] }).map(i => i.id), [itemC.id])
  assert.equal(reloadedBuffer.listItems({ statuses: ['committed'] }).length, 2)
})
