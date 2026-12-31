import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  EXTERNAL_SUBAGENT_ACTIVITY_ANCHOR,
  ExternalSubagentProjector,
} from '../../../src/host/subagent/external-projector.ts'
import { SessionAlreadyExistsError, SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import type { SessionHandle, SessionHandleReadResult } from '@deepseek-ai/dsh-session-persistence'
import { SessionId, SessionLogOffset, snapshotSessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionHeader, SessionEvent, SessionSeedEventState } from '@deepseek-ai/dsh-session'
import { DatabaseSync } from 'node:sqlite'
import { ACP_SIDECAR_DB_FILENAME, createAcpSidecar } from '../../../src/persistence/sidecar.ts'
import { detachedSessionData } from '../../support/memory-session-data.ts'
import { BlockAssembler, expandAssistantStream } from '@deepseek-ai/dsh-llm'
import { foldSubagentDescriptor, SUBAGENT_DESCRIPTOR_VERSION } from '@deepseek-ai/dsh-subagent'

function handleStorage(
  records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>(),
  order: string[] = [],
  eventState: SessionSeedEventState = 'detached',
) {
  const handle = (id: string, access: 'read' | 'write'): SessionHandle => ({
    id: SessionId(id),
    header: records.get(id)!.meta,
    access,
    inheritedEventCount: SessionLogOffset(0),
    read: async (): Promise<SessionHandleReadResult> => ({
      eventState,
      events: eventState === 'detached' ? structuredClone(records.get(id)!.events) : [...records.get(id)!.events],
    }),
    append: async (events: readonly SessionEvent[]) => {
      order.push('append')
      records.get(id)!.events.push(...events.map((event) => snapshotSessionEvent(event)))
    },
    flush: async () => {
      order.push('child-flush')
    },
    close: async () => {
      order.push(`${access}-close`)
    },
    [Symbol.asyncDispose]: async () => {
      order.push(`${access}-close`)
    },
  })
  return {
    open: vi.fn(async (id: string, access: 'read' | 'write') => {
      if (!records.has(id)) throw new SessionPersistenceNotFoundError(SessionId(id))
      return handle(id, access)
    }),
    create: vi.fn(async (meta: SessionHeader) => {
      const id = (meta as { id: string }).id
      if (records.has(id)) throw new SessionAlreadyExistsError(SessionId(id))
      order.push('create')
      records.set(id, { meta, events: [] })
      return handle(id, 'write')
    }),
  }
}

const observation = {
  profileKind: 'claude',
  vendorDelegationKey: 'child-1',
  vendorChildId: 'child-1',
  label: 'Code inspection',
  task: { text: 'Inspect code', source: 'structured-tool-input' as const },
  result: { text: 'Done', source: 'verbatim-child-final' as const, completeness: 'final-output' as const },
  status: 'completed' as const,
  timing: { observedStartedAt: 100, observedCompletedAt: 250, source: 'client-observed' as const },
  projectionEligible: true,
}

describe('external subagent projector', () => {
  it('ignores failed or evidence-incomplete delegations even when projection is automatic', async () => {
    const persistence = handleStorage()
    const sidecar = { upsertActivity: vi.fn() }
    const projector = new ExternalSubagentProjector(persistence, sidecar as never, detachedSessionData())
    const context = {
      profileId: 'claude',
      bindingGeneration: 1,
      rootAcpSessionId: 'root',
      parentDshSessionId: 'parent',
      parentCwd: '/tmp',
      flushParent: vi.fn(async () => true),
    }

    await expect(projector.project({ ...observation, projectionEligible: false }, context)).resolves.toBeUndefined()
    await expect(projector.project({ ...observation, status: 'failed' }, context)).resolves.toBeUndefined()
    expect(context.flushParent).not.toHaveBeenCalled()
    expect(persistence.create).not.toHaveBeenCalled()
    expect(sidecar.upsertActivity).not.toHaveBeenCalled()
  })

  it.each(['detached', 'shared-frozen'] as const)(
    'publishes a native transcript after the parent barrier with %s events',
    async (eventState) => {
      const records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
      const order: string[] = []
      const persistence = handleStorage(records, order, eventState)
      const activities: Array<{ status: string; rawDetail?: string }> = []
      const projector = new ExternalSubagentProjector(
        persistence,
        {
          upsertActivity: vi.fn(async (row) => {
            activities.push(row)
            return row as never
          }),
        },
        detachedSessionData(),
      )
      const result = await projector.project(observation, {
        profileId: 'claude',
        bindingGeneration: 1,
        rootAcpSessionId: 'root',
        parentDshSessionId: 'session-parent',
        parentCwd: '/tmp',
        flushParent: async () => {
          order.push('flush')
          return true
        },
      })
      expect(order).toEqual(['flush', 'create', 'append', 'child-flush', 'write-close'])
      expect(result?.childSessionId).toMatch(/^session-dsh-acp-/)
      const stored = records.get(result!.childSessionId)!
      expect(foldSubagentDescriptor(stored.events)).toEqual({
        version: SUBAGENT_DESCRIPTOR_VERSION,
        mode: 'one-shot',
        provider: 'dsh-acp-adapter',
        label: 'Code inspection',
      })
      expect(stored.events.map((event) => (event as { type: string }).type)).toEqual([
        'subagent/descriptor',
        'turn/start',
        'step/start',
        'user/message',
        'assistant/message',
        'step/end',
        'turn/end',
      ])
      expect(JSON.stringify(stored.events)).toContain('Inspect code')
      expect(JSON.stringify(stored.events)).toContain('Done')
      expect(activities.map((row) => row.status)).toEqual(['running', 'completed'])
    },
  )

  it('is idempotent for the same evidence and rejects when the parent has no durability seam', async () => {
    const records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
    const persistence = handleStorage(records)
    const projector = new ExternalSubagentProjector(
      persistence,
      { upsertActivity: async (row) => row as never },
      detachedSessionData(),
    )
    const context = {
      profileId: 'claude',
      bindingGeneration: 1,
      rootAcpSessionId: 'root',
      parentDshSessionId: 'parent',
      parentCwd: '/tmp',
      flushParent: async () => true,
    }
    const first = await projector.project(observation, context)
    const second = await projector.project(observation, context)
    expect(second).toEqual({ childSessionId: first?.childSessionId, created: false })
    await expect(
      projector.project(observation, { ...context, rootAcpSessionId: 'other', flushParent: async () => false }),
    ).rejects.toThrow('PARENT_NOT_DURABLE')
  })

  it('persists a stream whose content and usage reproduce the reported result', async () => {
    const records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
    const projector = new ExternalSubagentProjector(
      handleStorage(records),
      {
        upsertActivity: async (row) => row as never,
      },
      detachedSessionData(),
    )
    const result = await projector.project(
      { ...observation, usage: { inputTokens: 10, outputTokens: 3, source: 'agent-structured-live' } },
      {
        profileId: 'claude',
        bindingGeneration: 1,
        rootAcpSessionId: 'root',
        parentDshSessionId: 'parent',
        parentCwd: '/tmp',
        flushParent: async () => true,
      },
    )
    const events = records.get(result!.childSessionId)!.events as import('@deepseek-ai/dsh-session').SessionEvent[]
    const event = events.find((event) => event.type === 'assistant/message')!
    if (event.type !== 'assistant/message') throw new Error('missing assistant settlement')
    const assembler = new BlockAssembler()
    for (const { chunk, time } of expandAssistantStream(event.data.stream)) {
      expect(time).toBe(250)
      assembler.push(chunk)
    }
    expect(assembler.blocks()).toEqual(event.data.message.content)
    expect(assembler.usage).toEqual(event.data.usage)
  })

  it.each(['missing stream', 'mismatched stream', 'mismatched usage'])(
    'rejects a stored current projection with %s',
    async (corruption) => {
      const records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
      const projector = new ExternalSubagentProjector(
        handleStorage(records),
        {
          upsertActivity: async (row) => row as never,
        },
        detachedSessionData(),
      )
      const context = {
        profileId: 'claude',
        bindingGeneration: 1,
        rootAcpSessionId: 'root',
        parentDshSessionId: 'parent',
        parentCwd: '/tmp',
        flushParent: async () => true,
      }
      const result = await projector.project(observation, context)
      const record = records.get(result!.childSessionId)!
      const corrupted = structuredClone(record.events)
      const event = corrupted.find((event) => event.type === 'assistant/message')!
      if (event.type !== 'assistant/message') throw new Error('missing settlement')
      if (corruption === 'missing stream') event.data.stream = []
      else if (corruption === 'mismatched stream')
        event.data.stream = [
          { type: 'chunk', time: 250, chunk: { type: 'text-delta', index: 0, text: 'foreign content' } },
        ]
      else event.data.usage = { inputTokens: 100, outputTokens: 200 }
      record.events = corrupted
      await expect(projector.project(observation, context)).rejects.toThrow('PROJECTION_CONFLICT')
      expect(record.events).toEqual(corrupted)
    },
  )

  it.each(['flush', 'dispose'])('does not publish completion when %s fails', async (stage) => {
    const order: string[] = []
    const storage = handleStorage(undefined, order)
    const create = storage.create.getMockImplementation()!
    storage.create.mockImplementation(async (header) => {
      const handle = await create(header)
      return {
        ...handle,
        ...(stage === 'flush'
          ? {
              flush: async () => {
                throw new Error('disk unavailable')
              },
            }
          : {
              [Symbol.asyncDispose]: async () => {
                await handle[Symbol.asyncDispose]()
                throw new Error('disk unavailable')
              },
            }),
      }
    })
    const statuses: string[] = []
    const projector = new ExternalSubagentProjector(
      storage,
      {
        upsertActivity: async (row) => {
          statuses.push(row.status)
          return row as never
        },
      },
      detachedSessionData(),
    )
    await expect(
      projector.project(observation, {
        profileId: 'claude',
        bindingGeneration: 1,
        rootAcpSessionId: 'root',
        parentDshSessionId: 'parent',
        parentCwd: '/tmp',
        flushParent: async () => true,
      }),
    ).rejects.toThrow('disk unavailable')
    // 瞬时失败不再落 failed 终态（会被 repair queue 出队）；保留 running 供修复重试。
    expect(statuses).toEqual(['running'])
    expect(order.at(-1)).toBe('write-close')
  })

  it.each(['external-subagent-v1.json', 'external-subagent-v2.json'])(
    'leaves unsupported historical evidence untouched: %s',
    async (filename) => {
      const fixture = JSON.parse(fs.readFileSync(new URL(`../../fixtures/${filename}`, import.meta.url), 'utf8'))
      const row = { dshSessionId: fixture.detail.childSessionId, rawDetail: JSON.stringify(fixture.detail) }
      const original = structuredClone(row)
      const storage = handleStorage()
      const update = vi.fn(async (row) => row)
      const projector = new ExternalSubagentProjector(
        storage,
        {
          upsertActivity: update,
          listProjectedSubagentActivities: async () => [row] as never,
        },
        detachedSessionData(),
      )
      await expect(projector.repairInterrupted()).resolves.toEqual({ committed: 0, repaired: 0, conflicted: 0 })
      expect(row).toEqual(original)
      expect(storage.create).not.toHaveBeenCalled()
      expect(storage.open).not.toHaveBeenCalled()
      expect(update).not.toHaveBeenCalled()
    },
  )

  it.each(['metadata', 'descriptor'] as const)(
    'repairs a staged transaction and rejects conflicting child %s',
    async (conflict) => {
      const records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
      records.set('parent', { meta: { id: 'parent', cwd: '/tmp' } as never, events: [] })
      const activities = new Map<string, Record<string, unknown>>()
      const sidecar = {
        upsertActivity: vi.fn(async (row: Record<string, unknown>) => {
          const previous = activities.get(row.dshSessionId as string)
          const committed = {
            activitySeq: previous?.activitySeq ?? 1,
            revisionSeq: Number(previous?.revisionSeq ?? 0) + 1,
            ...previous,
            ...row,
          }
          activities.set(row.dshSessionId as string, committed)
          return committed as never
        }),
        listProjectedSubagentActivities: vi.fn(async () => [...activities.values()] as never),
      }
      const persistence = handleStorage(records)
      const projector = new ExternalSubagentProjector(persistence, sidecar as never, detachedSessionData())
      const context = {
        profileId: 'claude',
        bindingGeneration: 1,
        rootAcpSessionId: 'root',
        parentDshSessionId: 'parent',
        parentCwd: '/tmp',
        flushParent: async () => false,
      }

      await expect(projector.project(observation, context)).rejects.toThrow('PARENT_NOT_DURABLE')
      const [staged] = [...activities.values()]
      expect(staged?.status).toBe('failed')
      const stagedDetail = JSON.parse(staged?.rawDetail as string) as {
        version: number
        projectionHeader: { parentSession: string }
        projectionLabel: string
        projectionDigest: string
      }
      expect(stagedDetail.version).toBe(5)
      expect(stagedDetail.projectionHeader.parentSession).toBe('parent')
      expect(stagedDetail.projectionLabel).toBe('Code inspection')
      expect(stagedDetail.projectionDigest).toMatch(/^[a-f0-9]{64}$/)

      await expect(projector.repairInterrupted()).resolves.toEqual({ committed: 1, repaired: 1, conflicted: 0 })
      expect(activities.get(staged!.dshSessionId as string)?.status).toBe('completed')

      const id = staged!.dshSessionId as string
      const original = records.get(id)!
      const conflicting =
        conflict === 'metadata'
          ? { meta: { id, cwd: '/different' } as never, events: [] }
          : {
              ...original,
              events: original.events.map((event) =>
                event.type === 'subagent/descriptor'
                  ? { ...event, data: { ...event.data, mode: 'continuable' as const, label: 'Changed lifecycle' } }
                  : event,
              ),
            }
      records.set(id, conflicting)
      await expect(projector.repairInterrupted()).resolves.toEqual({ committed: 0, repaired: 0, conflicted: 1 })
      expect(activities.get(staged!.dshSessionId as string)?.status).toBe('failed')
      expect(records.get(id)).toEqual(conflicting)
    },
  )

  it('retries a transient publishChild failure from the repair queue instead of dropping the failed row', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-projection-retry-'))
    const sidecar = createAcpSidecar({ root })
    const records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
    records.set('parent', { meta: { id: 'parent', cwd: '/tmp' } as never, events: [] })
    const persistence = handleStorage(records)
    persistence.create.mockRejectedValueOnce(new Error('simulated projection commit failure'))
    const context = {
      profileId: 'claude',
      bindingGeneration: 1,
      rootAcpSessionId: 'root',
      parentDshSessionId: 'parent',
      parentCwd: '/tmp',
      flushParent: async () => true,
    }
    try {
      const first = new ExternalSubagentProjector(persistence, sidecar, detachedSessionData())
      await expect(first.project(observation, context)).rejects.toThrow('simulated projection commit failure')
      expect((await sidecar.listRepairQueueActivities())).toHaveLength(1)

      const publish = vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(new Error('transient publish failure'))
        .mockResolvedValueOnce(undefined)
      const repair = new ExternalSubagentProjector(persistence, sidecar, detachedSessionData(), publish)
      await expect(repair.repairInterrupted()).resolves.toEqual({ committed: 0, repaired: 0, conflicted: 1 })
      expect(publish).toHaveBeenCalledOnce()
      // 瞬时失败保留队列条目与 running 状态，后续 repair 继续重试。
      const queued = await sidecar.listRepairQueueActivities()
      expect(queued).toHaveLength(1)
      expect(queued[0]?.status).toBe('running')

      await expect(repair.repairInterrupted()).resolves.toEqual({ committed: 1, repaired: 0, conflicted: 0 })
      expect(publish).toHaveBeenCalledTimes(2)
      expect(await sidecar.listRepairQueueActivities()).toEqual([])
      const restored = (await sidecar.activitySnapshot(SessionId(queued[0]!.dshSessionId))).at(-1)
      expect(restored?.status).toBe('completed')
    } finally {
      await sidecar.dispose().catch(() => undefined)
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('migrates authenticated V3 sidecar transactions through the released catalog and publishes discovery after commit', async () => {
    const records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
    records.set('parent', { meta: { id: 'parent', cwd: '/tmp' } as never, events: [] })
    let row: Record<string, unknown> | undefined
    const sidecar = {
      upsertActivity: async (value: Record<string, unknown>) => {
        row = value
        return value as never
      },
      listProjectedSubagentActivities: async () => (row === undefined ? [] : ([row] as never)),
    }
    const projector = new ExternalSubagentProjector(handleStorage(records), sidecar, detachedSessionData())
    const result = await projector.project(observation, {
      profileId: 'claude',
      bindingGeneration: 1,
      rootAcpSessionId: 'root',
      parentDshSessionId: 'parent',
      parentCwd: '/tmp',
      flushParent: async () => true,
    })
    const detail = JSON.parse(row!.rawDetail as string)
    detail.projectionHeader.version = 3
    const original = { header: detail.projectionHeader, events: records.get(result!.childSessionId)!.events }
    const canonical = (value: unknown): string =>
      Array.isArray(value)
        ? `[${value.map(canonical).join(',')}]`
        : value !== null && typeof value === 'object'
          ? `{${Object.entries(value)
              .filter(([, item]) => item !== undefined)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
              .join(',')}}`
          : JSON.stringify(value)
    detail.projectionDigest = createHash('sha256').update(canonical(original)).digest('hex')
    row = { ...row, rawDetail: JSON.stringify(detail) }
    records.delete(result!.childSessionId)
    const publish = vi.fn(async (header: SessionHeader, label: string) => {
      expect(records.get(header.id)?.events).toHaveLength(7)
      expect(header.version).toBe(4)
      expect(label).toBe('Code inspection')
    })
    const repair = new ExternalSubagentProjector(handleStorage(records), sidecar, detachedSessionData(), publish)
    expect(await repair.repairInterrupted()).toEqual({ committed: 1, repaired: 1, conflicted: 0 })
    expect(publish).toHaveBeenCalledOnce()
    expect(await repair.repairInterrupted()).toEqual({ committed: 1, repaired: 0, conflicted: 0 })
    detail.projectionDigest = 'tampered'
    row = { ...row, rawDetail: JSON.stringify(detail) }
    expect(await repair.repairInterrupted()).toEqual({ committed: 0, repaired: 0, conflicted: 0 })
  })

  it('keeps the repair payload valid after real Activity redaction and long Agent text', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-projection-'))
    const sidecar = createAcpSidecar({ root })
    const records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
    records.set('parent', { meta: { id: 'parent', cwd: '/tmp' } as never, events: [] })
    const persistence = handleStorage(records)
    try {
      const projector = new ExternalSubagentProjector(persistence, sidecar, detachedSessionData())
      const result = await projector.project(
        {
          ...observation,
          label: 'Inspect token=sk-1234567890abcdefghijklmnop',
          task: { ...observation.task, text: 'T'.repeat(20_000) },
          result: { ...observation.result, text: 'R'.repeat(20_000) },
        },
        {
          profileId: 'claude',
          bindingGeneration: 1,
          rootAcpSessionId: 'root',
          parentDshSessionId: 'parent',
          parentCwd: '/tmp',
          flushParent: async () => true,
        },
      )
      const storedRows = await sidecar.activitySnapshot(SessionId(result!.childSessionId))
      const stored = storedRows.at(-1)
      expect(stored?.rawDetail?.length).toBeLessThan(16_384)
      expect(() => JSON.parse(stored!.rawDetail!)).not.toThrow()
      expect(JSON.parse(stored!.rawDetail!)).toMatchObject({ projectionLabel: 'Inspect token=<redacted>' })
      expect(records.get(result!.childSessionId)?.events[0]).toMatchObject({
        data: { label: 'Inspect token=<redacted>' },
      })
      await expect(projector.repairInterrupted()).resolves.toEqual({ committed: 0, repaired: 0, conflicted: 0 })
    } finally {
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('redacts text before digesting and restores numeric usage after a real sidecar close/reopen', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-projection-reopen-'))
    let sidecar = createAcpSidecar({ root })
    const records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
    records.set('parent', { meta: { id: 'parent', cwd: '/tmp' } as never, events: [] })
    const persistence = handleStorage(records)
    persistence.create.mockRejectedValueOnce(new Error('simulated projection commit failure'))
    const context = {
      profileId: 'claude',
      bindingGeneration: 1,
      rootAcpSessionId: 'root',
      parentDshSessionId: 'parent',
      parentCwd: '/tmp',
      flushParent: async () => true,
    }
    const input = {
      ...observation,
      label: 'Inspect token=label-secret',
      task: { ...observation.task, text: 'Read apiKey=task-secret' },
      result: { ...observation.result, text: 'Bearer result-secret-value' },
      model: { id: 'provider/apiKey=model-secret', source: 'agent-structured-live' as const },
      usage: {
        inputTokens: 17,
        outputTokens: 4,
        cacheReadTokens: 8,
        totalTokens: 21,
        source: 'agent-structured-live' as const,
      },
    }
    try {
      // 模拟进程在 commit 失败后、失败状态落盘前崩溃：running 行应保留在队列。
      const crashSidecar = new Proxy(sidecar, {
        get(target, property) {
          if (property === 'upsertActivity') {
            return async (input: Parameters<typeof target.upsertActivity>[0]) => {
              if (input.status === 'failed') throw new Error('simulated process crash')
              return target.upsertActivity(input)
            }
          }
          const value = Reflect.get(target, property, target) as unknown
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
      const first = new ExternalSubagentProjector(persistence, crashSidecar, detachedSessionData())
      await expect(first.project(input, context)).rejects.toThrow('simulated projection commit failure')
      const [staged] = await sidecar.listProjectedSubagentActivities()
      expect(staged?.status).toBe('running')
      const stagedDetail = JSON.parse(staged!.rawDetail!) as {
        task: { text: string }
        result: { text: string }
        model: { id: string }
        usage: Record<string, unknown>
        projectionLabel: string
      }
      expect(stagedDetail.task.text).toBe('Read apiKey=<redacted>')
      expect(stagedDetail.result.text).toBe('Bearer <redacted>')
      expect(stagedDetail.projectionLabel).toBe('Inspect token=<redacted>')
      expect(stagedDetail.model.id).toBe('provider/apiKey=<redacted>')
      expect(stagedDetail.usage).toMatchObject({
        inputTokens: 17,
        outputTokens: 4,
        cacheReadTokens: 8,
        totalTokens: 21,
      })

      // 重开同一 DB 后应直接修复已入队的 running 外部记录，无需手工重新 upsert。
      await sidecar.dispose()
      sidecar = createAcpSidecar({ root })
      {
        const reopened = new ExternalSubagentProjector(persistence, sidecar, detachedSessionData())
        await expect(reopened.repairInterrupted()).resolves.toEqual({ committed: 1, repaired: 1, conflicted: 0 })
        expect(await sidecar.listRepairQueueActivities()).toEqual([])
        const restored = (await sidecar.activitySnapshot(SessionId(staged!.dshSessionId))).at(-1)
        expect(restored?.status).toBe('completed')
        const child = records.get(restored!.dshSessionId)!
        const assistant = child.events.find((event) => event.type === 'assistant/message')
        expect(assistant?.type === 'assistant/message' ? assistant.data.usage : undefined).toMatchObject({
          inputTokens: 17,
          outputTokens: 4,
        })
        expect(assistant?.type === 'assistant/message' ? assistant.data.message.source : undefined).toMatchObject({
          model: 'provider/apiKey=<redacted>',
        })
        expect(JSON.stringify(child.events)).not.toContain('task-secret')
        expect(JSON.stringify(child.events)).not.toContain('result-secret-value')

        const brokenChildId = 'session-dsh-acp-broken-v5'
        const broken = {
          ...stagedDetail,
          childSessionId: brokenChildId,
          projectionHeader: { ...JSON.parse(staged!.rawDetail!).projectionHeader, id: brokenChildId },
          usage: { ...stagedDetail.usage, inputTokens: '[redacted]' },
        }
        const unsupportedChildId = 'session-dsh-acp-unsupported-header'
        const unsupported = {
          ...broken,
          childSessionId: unsupportedChildId,
          projectionHeader: { ...broken.projectionHeader, id: unsupportedChildId, version: 999 },
        }
        const activity = (dshSessionId: string, detail: unknown) => ({
          dshSessionId,
          ownerDshSessionId: dshSessionId,
          promptAnchorMessageId: EXTERNAL_SUBAGENT_ACTIVITY_ANCHOR,
          activityId: 'external-subagent-record',
          time: 300,
          kind: 'delegated' as const,
          status: 'running' as const,
          presentation: 'test',
          rawDetail: JSON.stringify(detail),
        })
        await sidecar.upsertActivity(activity(brokenChildId, broken))
        await sidecar.upsertActivity(activity(unsupportedChildId, unsupported))
        await expect(reopened.repairInterrupted()).resolves.toEqual({ committed: 0, repaired: 0, conflicted: 1 })
        const afterRepair = await sidecar.listRepairQueueActivities()
        expect(afterRepair.map((row) => row.dshSessionId)).toEqual([unsupportedChildId])
        const brokenAfter = (await sidecar.activitySnapshot(SessionId(brokenChildId))).at(-1)
        expect(brokenAfter?.status).toBe('failed')
        expect(JSON.parse(brokenAfter!.rawDetail!)).toMatchObject({
          childSessionId: brokenChildId,
        })
        await expect(reopened.repairInterrupted()).resolves.toEqual({ committed: 0, repaired: 0, conflicted: 0 })
      }
    } finally {
      await sidecar.dispose().catch(() => undefined)
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('upgrades an old database with a running external row and no queue rows by bounded backfill on startup', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-projection-upgrade-'))
    let sidecar = createAcpSidecar({ root })
    const records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
    records.set('parent', { meta: { id: 'parent', cwd: '/tmp' } as never, events: [] })
    const persistence = handleStorage(records)
    persistence.create.mockRejectedValueOnce(new Error('simulated projection commit failure'))
    const context = {
      profileId: 'claude',
      bindingGeneration: 1,
      rootAcpSessionId: 'root',
      parentDshSessionId: 'parent',
      parentCwd: '/tmp',
      flushParent: async () => true,
    }
    try {
      const crashSidecar = new Proxy(sidecar, {
        get(target, property) {
          if (property === 'upsertActivity') {
            return async (input: Parameters<typeof target.upsertActivity>[0]) => {
              if (input.status === 'failed') throw new Error('simulated process crash')
              return target.upsertActivity(input)
            }
          }
          const value = Reflect.get(target, property, target) as unknown
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
      const first = new ExternalSubagentProjector(persistence, crashSidecar, detachedSessionData())
      await expect(first.project(observation, context)).rejects.toThrow('simulated projection commit failure')
      const [staged] = await sidecar.listProjectedSubagentActivities()
      expect(staged?.status).toBe('running')
      await sidecar.dispose()

      // 模拟旧版本数据库：历史 running 外部行已存在，但没有队列表/队列表为空。
      const db = new DatabaseSync(path.join(root, ACP_SIDECAR_DB_FILENAME))
      try {
        db.exec('DROP TABLE external_subagent_repair_queue; DROP TABLE sidecar_meta')
        const queueTable = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'external_subagent_repair_queue'")
          .get()
        expect(queueTable).toBeUndefined()
      } finally {
        db.close()
      }

      sidecar = createAcpSidecar({ root, externalRepairQueueBackfillMaxRows: 1 })
      expect((await sidecar.listRepairQueueActivities()).map((row) => row.dshSessionId)).toEqual([staged!.dshSessionId])
      const reopened = new ExternalSubagentProjector(persistence, sidecar, detachedSessionData())
      await expect(reopened.repairInterrupted()).resolves.toEqual({ committed: 1, repaired: 1, conflicted: 0 })
      expect(await sidecar.listRepairQueueActivities()).toEqual([])
      const restored = (await sidecar.activitySnapshot(SessionId(staged!.dshSessionId))).at(-1)
      expect(restored?.status).toBe('completed')
    } finally {
      await sidecar.dispose().catch(() => undefined)
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
