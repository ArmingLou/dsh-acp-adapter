import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  ACP_ACTIVITY_RETENTION_DEFAULT_BATCH_SIZE,
  ACP_ACTIVITY_RETENTION_DEFAULT_DAYS,
  ACP_ACTIVITY_RETENTION_DEFAULT_INTERVAL_MS,
  ACP_ACTIVITY_RETENTION_DEFAULT_KEEP_REVISIONS,
  ACP_EXTERNAL_SUBAGENT_ANCHOR,
  ACP_SIDECAR_DB_FILENAME,
  createAcpSidecar,
  type AcpActivityInput,
  type AcpSidecar,
} from '../../../src/persistence/sidecar.ts'
import { acpSettingsSchema } from '../../../src/host/composition/config.ts'

const DAY = 86_400_000
const roots: string[] = []
const sidecars: AcpSidecar[] = []
function makeSidecar(options: Partial<Parameters<typeof createAcpSidecar>[0]> = {}): AcpSidecar {
  const root = mkdtempSync(path.join(os.tmpdir(), 'acp-sidecar-retention-'))
  roots.push(root)
  const sidecar = createAcpSidecar({ root, activityJournalMaintenanceIntervalMs: 0, ...options })
  sidecars.push(sidecar)
  return sidecar
}
afterEach(async () => {
  for (const sidecar of sidecars.splice(0)) await sidecar.dispose().catch(() => undefined)
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function activity(overrides: Partial<AcpActivityInput> & Pick<AcpActivityInput, 'activityId' | 'time'>): AcpActivityInput {
  return {
    dshSessionId: SessionId('session-1'),
    ownerDshSessionId: SessionId('session-1'),
    promptAnchorMessageId: ACP_EXTERNAL_SUBAGENT_ANCHOR,
    kind: 'delegated',
    status: 'running',
    presentation: 'child activity',
    ...overrides,
  }
}

describe('external_subagent_repair_queue', () => {
  it('默认保留常量符合策划', () => {
    expect(ACP_ACTIVITY_RETENTION_DEFAULT_DAYS).toBe(30)
    expect(ACP_ACTIVITY_RETENTION_DEFAULT_KEEP_REVISIONS).toBe(20)
    expect(ACP_ACTIVITY_RETENTION_DEFAULT_INTERVAL_MS).toBe(6 * 60 * 60_000)
    expect(ACP_ACTIVITY_RETENTION_DEFAULT_BATCH_SIZE).toBe(500)
  })

  it('running 入队，completed/failed 出队，非外部记录不入队，只读队列', async () => {
    const sidecar = makeSidecar()
    const running = await sidecar.upsertActivity(activity({ activityId: 'a1', time: 100 }))
    expect(running.status).toBe('running')
    expect((await sidecar.listRepairQueueActivities()).map((row) => row.activityId)).toEqual(['a1'])

    await sidecar.upsertActivity(activity({ activityId: 'a1', time: 200, status: 'completed' }))
    expect(await sidecar.listRepairQueueActivities()).toEqual([])

    await sidecar.upsertActivity(activity({ activityId: 'a2', time: 300 }))
    await sidecar.upsertActivity(activity({ activityId: 'a2', time: 400, status: 'failed' }))
    expect(await sidecar.listRepairQueueActivities()).toEqual([])

    await sidecar.upsertActivity(activity({ activityId: 'a3', time: 500, promptAnchorMessageId: 'turn-1' }))
    expect(await sidecar.listRepairQueueActivities()).toEqual([])
    const db = new DatabaseSync(path.join(sidecar.root, ACP_SIDECAR_DB_FILENAME))
    try {
      const schema = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'external_subagent_repair_queue'")
        .get() as { sql?: string } | undefined
      expect(schema?.sql).toContain('STRICT')
      expect((db.prepare('SELECT COUNT(*) AS count FROM external_subagent_repair_queue').get() as { count: number }).count).toBe(0)
    } finally {
      db.close()
    }
  })

  it('backfill 仅重建历史 running 外部记录队列', async () => {
    const sidecar = makeSidecar({ externalRepairQueueBackfill: false })
    await sidecar.upsertActivity(activity({ activityId: 'a1', time: 100 }))
    await sidecar.upsertActivity(activity({ activityId: 'a2', time: 200, status: 'completed' }))
    await sidecar.upsertActivity(activity({ activityId: 'a3', time: 300, promptAnchorMessageId: 'turn-2' }))
    const db = new DatabaseSync(path.join(sidecar.root, ACP_SIDECAR_DB_FILENAME))
    try {
      db.prepare('DELETE FROM external_subagent_repair_queue').run()
    } finally {
      db.close()
    }
    expect(await sidecar.listRepairQueueActivities()).toEqual([])
    expect(await sidecar.backfillExternalSubagentRepairQueue()).toBe(1)
    expect((await sidecar.listRepairQueueActivities()).map((row) => row.activityId)).toEqual(['a1'])
  })

  it('队列读取不依赖全表窗口扫描（保留 listProjected 兼容但 repair 只走队列）', async () => {
    const sidecar = makeSidecar()
    await sidecar.upsertActivity(activity({ activityId: 'a1', time: 100 }))
    expect((await sidecar.listProjectedSubagentActivities()).map((row) => row.activityId)).toEqual(['a1'])
    expect((await sidecar.listRepairQueueActivities()).map((row) => row.activityId)).toEqual(['a1'])
  })
})

describe('pruneActivityJournal', () => {
  it('只删非最新 + 超出窗口 + rank>K 的行，保留最新 revision 与窗口内行', async () => {
    const now = 1_800_000_000_000
    const sidecar = makeSidecar({ now: () => now, activityJournalRetentionDays: 30, activityJournalKeepRevisionsPerActivity: 3 })
    for (let revision = 1; revision <= 25; revision += 1) {
      await sidecar.upsertActivity(
        activity({
          activityId: 'a1',
          time: revision === 25 ? now : now - 40 * DAY,
          status: revision === 1 ? 'running' : 'running',
          presentation: `rev-${revision}`,
        }),
      )
    }
    const stats = await sidecar.pruneActivityJournal({ batchSize: 4 })
    expect(stats).toEqual({
      scanned: 25,
      deleted: 22,
      batches: 6,
      expiredActivities: 0,
      expiredSessions: 0,
      trimmedRevisions: 22,
    })
    const remaining = await sidecar.activityPage(SessionId('session-1'), 0, 100)
    expect(remaining.map((row) => row.presentation)).toEqual(['rev-23', 'rev-24', 'rev-25'])
    expect(remaining.map((row) => row.revisionSeq)).toEqual([23, 24, 25])
    // 分页游标语义仍以 revision_seq 为准
    const page = await sidecar.activityPage(SessionId('session-1'), 23, 10)
    expect(page.map((row) => row.revisionSeq)).toEqual([24, 25])
  })

  it('keep=0 仅保留每条活动的最新 revision', async () => {
    const now = 1_800_000_000_000
    const sidecar = makeSidecar({ now: () => now, activityJournalExpireOldActivities: false })
    for (let revision = 1; revision <= 5; revision += 1) {
      await sidecar.upsertActivity(
        activity({ activityId: 'a1', time: revision === 5 ? now - 60 * DAY : now - 40 * DAY, presentation: `rev-${revision}` }),
      )
    }
    const stats = await sidecar.pruneActivityJournal({ keepRevisions: 0 })
    expect(stats.deleted).toBe(4)
    const remaining = await sidecar.activityPage(SessionId('session-1'), 0, 10)
    expect(remaining.map((row) => row.revisionSeq)).toEqual([5])
  })

  it('窗口内 revision 不删，即使 rank 超过 K；retentionDays=0 禁用', async () => {
    const now = 1_800_000_000_000
    const sidecar = makeSidecar({ now: () => now, activityJournalExpireOldActivities: false })
    for (let revision = 1; revision <= 5; revision += 1) {
      await sidecar.upsertActivity(activity({ activityId: 'a1', time: now, presentation: `rev-${revision}` }))
    }
    expect(await sidecar.pruneActivityJournal({ keepRevisions: 2 })).toEqual({
      scanned: 5,
      deleted: 0,
      batches: 0,
      expiredActivities: 0,
      expiredSessions: 0,
      trimmedRevisions: 0,
    })
    expect(await sidecar.pruneActivityJournal({ retentionDays: 0, keepRevisions: 0 })).toEqual({
      scanned: 0,
      deleted: 0,
      batches: 0,
      expiredActivities: 0,
      expiredSessions: 0,
      trimmedRevisions: 0,
    })
    expect((await sidecar.activityPage(SessionId('session-1'), 0, 10)).length).toBe(5)
  })

  it('batchSize 非法抛 TypeError，空库返回零统计', async () => {
    const sidecar = makeSidecar()
    await expect(sidecar.pruneActivityJournal({ batchSize: 0 })).rejects.toThrow(TypeError)
    await expect(sidecar.pruneActivityJournal({ batchSize: 1.5 })).rejects.toThrow(TypeError)
    expect(await sidecar.pruneActivityJournal()).toEqual({
      scanned: 0,
      deleted: 0,
      batches: 0,
      expiredActivities: 0,
      expiredSessions: 0,
      trimmedRevisions: 0,
    })
  })
})

describe('保留配置 schema', () => {
  it('接受非负整数并仅在显式提供时保留字段，非法值拒绝', () => {
    expect(acpSettingsSchema({})).toEqual({ agents: {}, toolApprovalDefault: 'auto' })
    expect(
      acpSettingsSchema({
        activityJournalRetentionDays: 0,
        activityJournalKeepRevisionsPerActivity: 20,
        activityJournalMaintenanceIntervalMs: 0,
        activityJournalPruneBatchSize: 500,
        activityJournalExpireOldActivities: false,
        activityJournalInitialDelayMs: 300000,
      }),
    ).toEqual({
      agents: {},
      toolApprovalDefault: 'auto',
      activityJournalRetentionDays: 0,
      activityJournalKeepRevisionsPerActivity: 20,
      activityJournalMaintenanceIntervalMs: 0,
      activityJournalPruneBatchSize: 500,
      activityJournalExpireOldActivities: false,
      activityJournalInitialDelayMs: 300000,
    })
    expect(() => acpSettingsSchema({ activityJournalRetentionDays: -1 })).toThrow(TypeError)
    expect(() => acpSettingsSchema({ activityJournalKeepRevisionsPerActivity: 1.5 })).toThrow(TypeError)
    expect(() => acpSettingsSchema({ activityJournalPruneBatchSize: '500' })).toThrow(TypeError)
    expect(() => acpSettingsSchema({ activityJournalInitialDelayMs: -1 })).toThrow(TypeError)
    expect(() => acpSettingsSchema({ activityJournalInitialDelayMs: 1.5 })).toThrow(TypeError)
    expect(() => acpSettingsSchema({ activityJournalMaintenanceIntervalMs: 2 ** 53 })).toThrow(TypeError)
    expect(() => acpSettingsSchema({ activityJournalPruneBatchSize: Number.NaN })).toThrow(TypeError)
    expect(() => acpSettingsSchema({ probeCacheTtlMs: 2 ** 53 })).toThrow(TypeError)
    expect(() => acpSettingsSchema({ activityJournalExpireOldActivities: 'yes' })).toThrow(TypeError)
  })
})

describe('sidecar 维护任务与关闭竞态', () => {
  function dbOf(sidecar: AcpSidecar): DatabaseSync | undefined {
    return (sidecar as unknown as { db?: DatabaseSync }).db
  }

  it('prune 并发调用共享一次 in-flight 维护且不重复删除', async () => {
    let now = 10 * DAY
    const sidecar = makeSidecar({
      now: () => now,
      activityJournalRetentionDays: 1,
      activityJournalKeepRevisionsPerActivity: 0,
      activityJournalExpireOldActivities: false,
    })
    for (let revision = 1; revision <= 30; revision += 1) {
      await sidecar.upsertActivity(activity({ activityId: 'same', time: 1, revisionSeq: revision }))
    }
    const [first, second] = await Promise.all([
      sidecar.pruneActivityJournal({ batchSize: 2 }),
      sidecar.pruneActivityJournal({ batchSize: 2 }),
    ])
    expect(first).toEqual({
      scanned: 30,
      deleted: 29,
      batches: 15,
      expiredActivities: 0,
      expiredSessions: 0,
      trimmedRevisions: 29,
    })
    expect(second).toEqual(first)
    const remaining = await sidecar.activitySnapshot(SessionId('session-1'))
    expect(remaining).toHaveLength(1)
    expect(remaining[0]?.revisionSeq).toBe(30)
  })

  it('dispose 先取消并等待当前 prune 再关闭数据库，不阻塞后续读取', async () => {
    const sidecar = makeSidecar({
      activityJournalRetentionDays: 1,
      activityJournalKeepRevisionsPerActivity: 0,
      activityJournalExpireOldActivities: false,
    })
    for (let revision = 1; revision <= 40; revision += 1) {
      await sidecar.upsertActivity(activity({ activityId: 'same', time: 1, revisionSeq: revision }))
    }
    const prune = sidecar.pruneActivityJournal({ batchSize: 1 })
    const dispose = sidecar.dispose()
    const [result] = await Promise.all([prune, dispose])
    expect(result.scanned).toBeGreaterThan(0)
    expect(dbOf(sidecar)).toBeUndefined()
    await expect(sidecar.listRepairQueueActivities()).resolves.toEqual([])
    expect(dbOf(sidecar)).toBeUndefined()
  })

  it('backfill 队列维护在关闭时取消，重开后从游标继续收敛', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'acp-sidecar-backfill-close-'))
    roots.push(root)
    const seed = createAcpSidecar({ root, activityJournalMaintenanceIntervalMs: 0, externalRepairQueueBackfill: false })
    sidecars.push(seed)
    for (let index = 0; index < 6; index += 1) {
      await seed.upsertActivity(activity({ activityId: `a${String(index)}`, time: 100 + index }))
    }
    await seed.dispose()

    const cancelling = createAcpSidecar({
      root,
      activityJournalMaintenanceIntervalMs: 0,
      externalRepairQueueBackfillBatchSize: 2,
    })
    sidecars.push(cancelling)
    const pendingRead = cancelling.listRepairQueueActivities()
    const dispose = cancelling.dispose()
    await expect(Promise.all([pendingRead, dispose])).resolves.toBeDefined()
    expect(dbOf(cancelling)).toBeUndefined()

    const resumed = createAcpSidecar({
      root,
      activityJournalMaintenanceIntervalMs: 0,
      externalRepairQueueBackfillBatchSize: 2,
    })
    sidecars.push(resumed)
    const queued = await resumed.listRepairQueueActivities()
    expect(queued.map((row) => row.activityId).sort()).toEqual(['a0', 'a1', 'a2', 'a3', 'a4', 'a5'])
  })

  it('旧库升级有界回填遵守 maxRows 上限并以游标分批收敛', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'acp-sidecar-backfill-cursor-'))
    roots.push(root)
    const seed = createAcpSidecar({ root, activityJournalMaintenanceIntervalMs: 0, externalRepairQueueBackfill: false })
    sidecars.push(seed)
    await seed.upsertActivity(activity({ activityId: 'a1', time: 100 }))
    await seed.upsertActivity(activity({ activityId: 'a2', time: 200 }))
    await seed.dispose()
    const raw = new DatabaseSync(path.join(root, ACP_SIDECAR_DB_FILENAME))
    try {
      raw.exec('DELETE FROM external_subagent_repair_queue; DELETE FROM sidecar_meta')
    } finally {
      raw.close()
    }

    const first = createAcpSidecar({
      root,
      activityJournalMaintenanceIntervalMs: 0,
      externalRepairQueueBackfillBatchSize: 1,
      externalRepairQueueBackfillMaxRows: 1,
    })
    sidecars.push(first)
    const firstQueued = await first.listRepairQueueActivities()
    expect(firstQueued.map((row) => row.activityId)).toEqual(['a1'])
    await first.dispose()

    const second = createAcpSidecar({
      root,
      activityJournalMaintenanceIntervalMs: 0,
      externalRepairQueueBackfillBatchSize: 1,
      externalRepairQueueBackfillMaxRows: 1,
    })
    sidecars.push(second)
    const secondQueued = await second.listRepairQueueActivities()
    expect(secondQueued.map((row) => row.activityId)).toEqual(['a1', 'a2'])
  })

  it('拒绝 0 作为回填 maxRows（避免 cursor 恒 0 永不收敛）', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'acp-sidecar-backfill-zero-'))
    roots.push(root)
    expect(() => createAcpSidecar({ root, externalRepairQueueBackfillMaxRows: 0 })).toThrow(/positive integer/)
    expect(() => createAcpSidecar({ root, externalRepairQueueBackfillMaxRows: -1 })).toThrow(/positive integer/)
  })

  it('定时维护与 dispose 竞态不产生未捕获错误且数据库关闭', async () => {
    const warnings: string[] = []
    for (let round = 0; round < 3; round += 1) {
      const sidecar = makeSidecar({
        activityJournalRetentionDays: 1,
        activityJournalPruneBatchSize: 2,
        activityJournalMaintenanceIntervalMs: 5,
        now: () => 10 * DAY,
        warn: (message: string) => warnings.push(message),
      })
      for (let index = 0; index < 8; index += 1) {
        await sidecar.upsertActivity(activity({ activityId: `t${String(index)}`, time: 1 }))
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 12))
      await sidecar.dispose()
      expect(dbOf(sidecar)).toBeUndefined()
    }
    expect(warnings.filter((message) => message.includes('maintenance failed'))).toEqual([])
  })
})


describe('整段 activity 过期', () => {
  async function markBackfillComplete(sidecar: AcpSidecar): Promise<void> {
    await sidecar.backfillExternalSubagentRepairQueue()
  }
  function journalActivity(overrides: Partial<AcpActivityInput> & Pick<AcpActivityInput, 'activityId' | 'time'>): AcpActivityInput {
    return activity({
      promptAnchorMessageId: 'turn-1',
      status: 'completed',
      kind: 'tool',
      ...overrides,
    })
  }

  it('删除整段过期 activity（即使 revision 数少于 K），保留近期与混合 session 活动', async () => {
    const now = 1_800_000_000_000
    const cutoff = now - 30 * DAY
    const sidecar = makeSidecar({
      now: () => now,
      activityJournalRetentionDays: 30,
      activityJournalKeepRevisionsPerActivity: 20,
      externalRepairQueueBackfill: false,
    })
    for (let revision = 1; revision <= 3; revision += 1) {
      await sidecar.upsertActivity(
        journalActivity({ dshSessionId: SessionId('old-session'), ownerDshSessionId: SessionId('old-session'), activityId: 'old-a', time: now - 40 * DAY, presentation: `old-${revision}` }),
      )
    }
    await sidecar.upsertActivity(
      journalActivity({ dshSessionId: SessionId('old-session'), ownerDshSessionId: SessionId('old-session'), activityId: 'old-b', time: now - 31 * DAY }),
    )
    await sidecar.upsertActivity(journalActivity({ activityId: 'alive-a', time: now - DAY }))
    await sidecar.upsertActivity(journalActivity({ activityId: 'alive-mixed', time: now - 45 * DAY }))
    await sidecar.upsertActivity(journalActivity({ activityId: 'alive-mixed', time: now - 2 * DAY }))
    await sidecar.upsertActivity(journalActivity({ activityId: 'boundary', time: cutoff }))
    await sidecar.upsertActivity(journalActivity({ activityId: 'boundary', time: now - 50 * DAY }))
    await markBackfillComplete(sidecar)
    const stats = await sidecar.pruneActivityJournal({ batchSize: 1 })
    expect(stats.expiredActivities).toBe(2)
    expect(stats.expiredSessions).toBe(1)
    expect(stats.deleted).toBe(4)
    expect(stats.batches).toBeGreaterThanOrEqual(2)
    expect(stats.trimmedRevisions).toBe(0)
    const oldRows = await sidecar.activityPage(SessionId('old-session'), 0, 100)
    expect(oldRows).toEqual([])
    const alive = await sidecar.activitySnapshot(SessionId('session-1'))
    expect(alive.map((row) => row.activityId).sort()).toEqual(['alive-a', 'alive-mixed', 'boundary'])
  })

  it('开关=false 回退旧 revision 裁剪行为，不删除整段 activity', async () => {
    const now = 1_800_000_000_000
    const sidecar = makeSidecar({
      now: () => now,
      activityJournalRetentionDays: 30,
      activityJournalKeepRevisionsPerActivity: 2,
      activityJournalExpireOldActivities: false,
      externalRepairQueueBackfill: false,
    })
    for (let revision = 1; revision <= 3; revision += 1) {
      await sidecar.upsertActivity(journalActivity({ activityId: 'old', time: now - 40 * DAY, presentation: `r${revision}` }))
    }
    const stats = await sidecar.pruneActivityJournal()
    expect(stats).toMatchObject({ deleted: 1, expiredActivities: 0, expiredSessions: 0, trimmedRevisions: 1 })
    expect((await sidecar.activityPage(SessionId('session-1'), 0, 10)).map((row) => row.revisionSeq)).toEqual([2, 3])
  })

  it('同事务二次校验防止候选收集后追加新 revision 的 activity 被误删', async () => {
    const now = 1_800_000_000_000
    const sidecar = makeSidecar({
      now: () => now,
      activityJournalRetentionDays: 30,
      activityJournalKeepRevisionsPerActivity: 20,
      externalRepairQueueBackfill: false,
    })
    for (let index = 0; index < 4; index += 1) {
      await sidecar.upsertActivity(journalActivity({ activityId: `old-${String(index)}`, time: now - 40 * DAY }))
    }
    await markBackfillComplete(sidecar)
    // batchSize=1 yields to setImmediate after the first batch commits. Inject a live
    // revision into a still-surviving candidate at that exact gap, after candidates were
    // collected and before its delete transaction runs.
    let injectedActivityId: string | undefined
    const realSetImmediate = globalThis.setImmediate
    const globalWithSetImmediate = globalThis as unknown as { setImmediate: typeof setImmediate }
    globalWithSetImmediate.setImmediate = ((callback: (...args: unknown[]) => void, ...args: unknown[]) => {
      if (injectedActivityId === undefined) {
        const db = new DatabaseSync(path.join(sidecar.root, ACP_SIDECAR_DB_FILENAME))
        try {
          const remaining = db
            .prepare("SELECT DISTINCT activity_id FROM activity_journal WHERE activity_id LIKE 'old-%' ORDER BY activity_id")
            .all() as Array<{ activity_id?: unknown }>
          const candidate = remaining
            .map((row) => row.activity_id)
            .find((activityId): activityId is string => typeof activityId === 'string')
          if (candidate === undefined) throw new Error('no surviving old activity to inject into')
          injectedActivityId = candidate
          void sidecar.upsertActivity(journalActivity({ activityId: candidate, time: now - DAY }))
        } finally {
          db.close()
        }
      }
      return realSetImmediate(callback, ...args)
    }) as typeof setImmediate
    let stats
    try {
      stats = await sidecar.pruneActivityJournal({ batchSize: 1 })
    } finally {
      globalWithSetImmediate.setImmediate = realSetImmediate
    }
    expect(injectedActivityId).toBeDefined()
    expect(stats.expiredActivities).toBe(3)
    expect(stats.expiredSessions).toBe(1)
    expect(stats.deleted).toBe(3)
    const survivor = await sidecar.activitySnapshot(SessionId('session-1'))
    expect(survivor.map((row) => row.activityId)).toEqual([injectedActivityId!])
    expect(survivor.map((row) => row.revisionSeq)).toEqual([5])
  })

  it('repair queue 豁免整段过期；backfill 未完成时跳过整段过期保护 running 外部投影', async () => {
    const now = 1_800_000_000_000
    const sidecar = makeSidecar({
      now: () => now,
      activityJournalRetentionDays: 30,
      activityJournalKeepRevisionsPerActivity: 20,
      externalRepairQueueBackfill: false,
    })
    await sidecar.upsertActivity(activity({ activityId: 'external-running', time: now - 40 * DAY }))
    await sidecar.upsertActivity(journalActivity({ activityId: 'ordinary-old', time: now - 40 * DAY }))
    const skipped = await sidecar.pruneActivityJournal()
    expect(skipped.expiredActivities).toBe(0)
    expect((await sidecar.activitySnapshot(SessionId('session-1'))).map((row) => row.activityId).sort()).toEqual([
      'external-running',
      'ordinary-old',
    ])

    await markBackfillComplete(sidecar)
    expect((await sidecar.listRepairQueueActivities()).map((row) => row.activityId)).toEqual(['external-running'])
    const applied = await sidecar.pruneActivityJournal()
    expect(applied.expiredActivities).toBe(1)
    const remaining = await sidecar.activitySnapshot(SessionId('session-1'))
    expect(remaining.map((row) => row.activityId)).toEqual(['external-running'])
  })

  it('非法 initialDelay 拒绝', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'acp-sidecar-delay-invalid-'))
    roots.push(root)
    expect(() => createAcpSidecar({ root, activityJournalInitialDelayMs: -1 })).toThrow(TypeError)
    expect(() => createAcpSidecar({ root, activityJournalInitialDelayMs: 1.5 })).toThrow(TypeError)
  })

  it('启动后按 initialDelay 提前触发一次，initialDelay=0 则等待完整 interval', async () => {
    const now = 10 * DAY
    const early = makeSidecar({
      now: () => now,
      activityJournalRetentionDays: 1,
      activityJournalKeepRevisionsPerActivity: 20,
      activityJournalMaintenanceIntervalMs: 60_000,
      activityJournalInitialDelayMs: 10,
      externalRepairQueueBackfill: false,
    })
    await early.upsertActivity(journalActivity({ activityId: 'old', time: 1 }))
    await early.backfillExternalSubagentRepairQueue()
    await new Promise<void>((resolve) => setTimeout(resolve, 60))
    expect(await early.activitySnapshot(SessionId('session-1'))).toEqual([])
    await early.dispose()

    const waiting = makeSidecar({
      now: () => now,
      activityJournalRetentionDays: 1,
      activityJournalKeepRevisionsPerActivity: 20,
      activityJournalMaintenanceIntervalMs: 60_000,
      activityJournalInitialDelayMs: 0,
      externalRepairQueueBackfill: false,
    })
    await waiting.upsertActivity(journalActivity({ activityId: 'old', time: 1 }))
    await waiting.backfillExternalSubagentRepairQueue()
    await new Promise<void>((resolve) => setTimeout(resolve, 60))
    expect((await waiting.activitySnapshot(SessionId('session-1'))).length).toBe(1)
    await waiting.dispose()
  })

  it('initialDelay=0 满 interval 后首跑，settle 后按 interval 递归调度', async () => {
    const now = 10 * DAY
    const sidecar = makeSidecar({
      now: () => now,
      activityJournalRetentionDays: 1,
      activityJournalKeepRevisionsPerActivity: 20,
      activityJournalMaintenanceIntervalMs: 40,
      activityJournalInitialDelayMs: 0,
      externalRepairQueueBackfill: false,
    })
    await sidecar.upsertActivity(journalActivity({ activityId: 'old-1', time: 1 }))
    await sidecar.backfillExternalSubagentRepairQueue()
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
    expect((await sidecar.activitySnapshot(SessionId('session-1'))).map((row) => row.activityId)).toEqual(['old-1'])
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if ((await sidecar.activitySnapshot(SessionId('session-1'))).length === 0) break
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
    }
    expect(await sidecar.activitySnapshot(SessionId('session-1'))).toEqual([])
    await sidecar.upsertActivity(journalActivity({ activityId: 'old-2', time: 1 }))
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if ((await sidecar.activitySnapshot(SessionId('session-1'))).length === 0) break
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
    }
    expect(await sidecar.activitySnapshot(SessionId('session-1'))).toEqual([])
    await sidecar.dispose()
  })

  it('dispose 取消尚在首轮延迟前的 timer，不执行清理', async () => {
    const now = 10 * DAY
    const sidecar = makeSidecar({
      now: () => now,
      activityJournalRetentionDays: 1,
      activityJournalKeepRevisionsPerActivity: 20,
      activityJournalMaintenanceIntervalMs: 60_000,
      activityJournalInitialDelayMs: 60_000,
      externalRepairQueueBackfill: false,
    })
    await sidecar.upsertActivity(journalActivity({ activityId: 'old', time: 1 }))
    await sidecar.backfillExternalSubagentRepairQueue()
    await sidecar.dispose()
    await new Promise<void>((resolve) => setTimeout(resolve, 30))
    const reopened = createAcpSidecar({
      root: sidecar.root,
      activityJournalMaintenanceIntervalMs: 0,
      externalRepairQueueBackfill: false,
    })
    sidecars.push(reopened)
    expect((await reopened.activitySnapshot(SessionId('session-1'))).length).toBe(1)
  })
})
