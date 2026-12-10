import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as dshMemoryPlugin from '../index.js'
import * as profileApi from '../src/profile.js'

function setupCommitmentsRuntime(t, { llmHandler } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-commitments-'))
  let nowMs = Date.parse('2026-12-10T10:00:00+08:00')
  const clock = { now: () => nowMs }
  const root = new Context()
  const tools = new Map()
  const requests = []

  root.provide('llm', {
    async* stream(req) {
      requests.push(req)
      const text = llmHandler ? await llmHandler(req) : JSON.stringify({ proposals: [] })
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
    apply(ctx, cfg) {
      rt = dshMemoryPlugin.createMemoryRuntime(ctx, cfg, {
        clock,
        startTimer: false,
        autoCatchUp: false,
      })
    },
  }, {
    home: dir,
    timeZone: 'Asia/Shanghai',
    briefing: { commitmentLookaheadDays: 3, commitmentStaleDays: 7 },
    dream: {
      intervalDays: 1,
      minNewJournals: 1,
      goalDriftAuditDays: 7,
      micro: { enabled: true, intervalHours: 1, minNewMessages: 2 },
    },
  })

  t.after(async () => {
    try { await root.fiber.dispose() } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  return {
    dir,
    root,
    fork,
    requests,
    setNow: ms => { nowMs = ms },
    getRt: () => rt,
    getSvc: () => root.get(dshMemoryPlugin.SERVICE_NAME),
    runTool: (name, args) => tools.get(name).execute(args, { agent: { id: 'main' }, signal: new AbortController().signal }),
  }
}

test('commitment radar tracks open loops, deduplicates, guards secrets, computes urgency, integrates with Dream/Briefing/service, and cleans on forget', async (t) => {
  let mode = 'daily'
  const env = setupCommitmentsRuntime(t, {
    llmHandler: async () => {
      if (mode === 'micro') {
        return JSON.stringify({
          proposals: [],
          commitments: [
            {
              op: 'open',
              owner: 'user',
              counterparty: 'Alice',
              summary: '周五前补充 workflow-ui 集成测试',
              dueDate: '2026-12-12',
              evidenceAnchor: 'chat://2026-12-10#main#1',
            },
          ],
        })
      }
      return JSON.stringify({
        proposals: [],
        commitments: [
          {
            op: 'open',
            owner: 'assistant',
            counterparty: 'Router',
            summary: '周末排查 Mail IMAP 重连延迟',
            dueDate: '2026-12-09',
            evidenceAnchor: 'chat://2026-12-08#main#2',
          },
          {
            op: 'open',
            owner: 'user',
            summary: '无截止日的老旧待办',
            evidenceAnchor: 'chat://2026-12-01#main#1',
          },
        ],
        goalDrift: {
          driftDetected: true,
          coreGoals: ['推进求职后端与 AI Agent 主线'],
          actualFocus: ['连续调试本地前端样式与辅助脚本'],
          summary: '近 7 天约 70% 时间停留在边缘基础设施打磨，主线求职项目推进偏慢',
          recommendation: '建议暂停非关键样式优化，本周切回核心作品收口',
        },
      })
    },
  })
  await env.fork
  const rt = env.getRt()
  const svc = env.getSvc()

  await profileApi.applyProfileMutation(env.dir, {
    op: 'add',
    section: '长期目标',
    content: '2027 届后端 + AI Agent 求职主线准备',
    added: '2026-11-20',
    source: 'manual',
    pinned: true,
  })
  await rt.journalApi.writeJournalAtomic(env.dir, '2026-12-08', '# 2026-12-08 日报\n## 发生了什么\n- 调样式\n')
  await rt.journalApi.writeJournalAtomic(env.dir, '2026-12-09', '# 2026-12-09 日报\n## 发生了什么\n- 继续调脚本\n')

  // Guard rejects secret-bearing commitments cleanly
  const badSecret = svc.upsertCommitment({ summary: '记住 token sk-1234567890abcdefghijklmnop' })
  assert.equal(badSecret.ok, false)

  // Dedup enriches dueDate/anchor in place without duplicating
  const c1 = svc.upsertCommitment({ summary: '补写单测', sourceDate: '2026-12-01', anchor: 'chat://2026-12-01#main#5' })
  assert.equal(c1.ok, true)
  const c2 = svc.upsertCommitment({ summary: '补写单测', dueDate: '2026-12-11', sourceDate: '2026-12-01' })
  assert.equal(c2.duplicate, true)
  assert.equal(c2.item.dueDate, '2026-12-11')

  // Daily Dream extracts commitments + Goal Drift Audit
  const dreamRes = await rt.dreamApi.runDream({ scope: 'default', dryRun: false, force: true })
  assert.equal(dreamRes.llmStatus, 'ok')
  assert.equal(dreamRes.commitments.opened.length, 2)
  assert.equal(dreamRes.goalDrift.driftDetected, true)

  // Verify Dream prompt included Goal Drift audit block (requests[0] is Dream before optional Stage 4 history rebuild)
  const dreamPrompt = env.requests.find(r => r.system?.includes('Dream Consolidator')).messages[0].content[0].text
  assert.equal(dreamPrompt.includes('目标偏航审计'), true)

  // Verify Morning Briefing renders overdue/due_soon commitments AND Goal Drift Audit
  const briefing = svc.getMorningBriefing({ date: '2026-12-10' })
  assert.equal(briefing.hasContent, true)
  assert.equal(briefing.commitments.totalOpen, 3)
  assert.equal(briefing.commitments.attention.some(c => c.urgency === 'overdue'), true)
  assert.equal(briefing.commitments.attention.some(c => c.urgency === 'due_soon'), true)
  assert.equal(briefing.goalDrift.driftDetected, true)
  assert.match(briefing.markdown, /承诺雷达/)
  assert.match(briefing.markdown, /目标偏航审计/)
  assert.match(briefing.markdown, /\[已逾期\]/)
  assert.match(briefing.markdown, /\[临近截止 2026-12-11\]/)

  // Micro-Dream captures intraday commitment without touching snapshots
  mode = 'micro'
  rt.store.insertMessage({ sessionId: 'main', logicalDate: '2026-12-10', seq: 1, role: 'user', text: '我周五前补上 workflow-ui 测试', timestamp: Date.now(), anchor: 'chat://2026-12-10#main#1' })
  rt.store.insertMessage({ sessionId: 'main', logicalDate: '2026-12-10', seq: 2, role: 'assistant', text: '好的，周五前提醒你。', timestamp: Date.now() + 1000, anchor: 'chat://2026-12-10#main#2' })
  const microRes = await rt.dreamApi.runMicroDream({ scope: 'default', dryRun: false })
  assert.equal(microRes.commitments.opened.length, 1)

  // memory_briefing tool exposes commitment list & close/dismiss actions while preserving 15-tool budget
  assert.equal(rt.toolsApi.tools.length, 15)
  const listOut = await env.runTool('memory_briefing', { action: 'commitments' })
  assert.match(listOut, /周五前补充 workflow-ui 集成测试/)

  const addedToolOut = await env.runTool('memory_briefing', {
    action: 'add_commitment',
    commitmentSummary: '给导师发周报邮件',
    dueDate: '2026-12-13',
  })
  assert.match(addedToolOut, /Added commitment cmt_/)
  const addedId = /Added commitment (cmt_[a-z0-9_]+)/i.exec(addedToolOut)[1]

  const closedOut = await env.runTool('memory_briefing', {
    action: 'close_commitment',
    commitmentIds: [addedId],
    reason: 'already sent',
  })
  assert.match(closedOut, /Updated 1 commitment/)
  assert.equal(svc.listCommitments({ statuses: ['open'] }).some(c => c.id === addedId), false)

  // memory_forget clears matching commitments cleanly
  const forgetOut = await env.runTool('memory_forget', { keyword: 'IMAP' })
  assert.match(forgetOut, /Cleared 1 commitment/)
  assert.equal(svc.listCommitments({ statuses: ['open'] }).some(c => c.summary.includes('IMAP')), false)
})
