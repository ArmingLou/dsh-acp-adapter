import { describe, expect, it } from 'vitest'
import { AcpActivityJournalHub } from '../../../src/client/data/activity-journal.ts'

function activityStreamFactory() {
  return {
    $stream<Item>(options: { readonly open: (signal: AbortSignal) => AsyncIterable<Item> }) {
      const controller = new AbortController()
      const stream = (async function* () {
        for await (const value of options.open(controller.signal)) {
          yield {
            generation: 1,
            value,
            signal: controller.signal,
            accept: () => undefined,
          }
        }
      })()
      return {
        signal: controller.signal,
        restart: () => controller.abort(),
        [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
        dispose: async () => {
          controller.abort()
        },
      }
    },
  }
}

function row(revisionSeq: number, activityId: string, activitySeq: number) {
  return {
    dshSessionId: 'dsh-1',
    ownerDshSessionId: 'dsh-1',
    promptAnchorMessageId: 'anchor',
    activityId,
    activitySeq,
    revisionSeq,
    time: revisionSeq,
    kind: 'tool' as const,
    status: 'completed' as const,
    presentation: `A${String(revisionSeq)}`,
  }
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !predicate(); attempt += 1)
    await new Promise((resolve) => setTimeout(resolve, 10))
}

describe('ACP activity remote journal repair', () => {
  it('repairs retained revisions with a hole and then accepts the next live revision', async () => {
    let releaseLive: (() => void) | undefined
    const pages: number[] = []
    const remote = {
      activityFollow: async function* (_sessionId: string, _request: unknown, signal: AbortSignal) {
        yield { type: 'opened' as const, cursor: 2, head: 2, activities: [row(1, 'old-a', 1), row(2, 'old-a', 1)] }
        yield { type: 'entry' as const, activity: row(10, 'old-b', 2) }
        await new Promise<void>((resolve) => {
          releaseLive = resolve
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
        if (signal.aborted) return
        yield { type: 'entry' as const, activity: row(11, 'old-b', 2) }
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
      activityPage: async (_sessionId: string, request: { readonly afterRevision?: number }) => {
        pages.push(request.afterRevision ?? 0)
        return {
          ok: true as const,
          value: {
            sessionId: 'dsh-1',
            cursor: 0,
            head: 10,
            activities: [row(5, 'old-a', 1), row(7, 'old-a', 1), row(10, 'old-b', 2)],
            nextCursor: null,
            hasMore: false,
          },
        }
      },
    }
    const hub = new AcpActivityJournalHub(remote as never, activityStreamFactory() as never)
    const handle = hub.acquire('dsh-1', 'dsh-1', 'anchor', () => undefined)
    try {
      await waitUntil(() => handle.snapshot().map((activity) => activity.revisionSeq).join(',') === '7,10')
      expect(handle.error()).toBeUndefined()
      expect(pages).toEqual([0])
      expect(handle.snapshot().map((activity) => [activity.activityId, activity.revisionSeq])).toEqual([
        ['old-a', 7],
        ['old-b', 10],
      ])
      releaseLive?.()
      await waitUntil(() => handle.snapshot().map((activity) => activity.revisionSeq).join(',') === '7,11')
      expect(handle.snapshot().map((activity) => [activity.activityId, activity.revisionSeq])).toEqual([
        ['old-a', 7],
        ['old-b', 11],
      ])
    } finally {
      handle.release()
    }
  })

  it('repairs a multi-page revision hole and keeps the latest row per activity', async () => {
    const pages: number[] = []
    const remote = {
      activityFollow: async function* (_sessionId: string, _request: unknown, signal: AbortSignal) {
        yield { type: 'opened' as const, cursor: 2, head: 2, activities: [row(1, 'old-a', 1)] }
        yield { type: 'entry' as const, activity: row(20, 'old-b', 2) }
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
      activityPage: async (_sessionId: string, request: { readonly afterRevision?: number }) => {
        const after = request.afterRevision ?? 0
        pages.push(after)
        const activities =
          after === 0
            ? [row(5, 'old-a', 1), row(7, 'old-b', 2)]
            : after === 7
              ? [row(10, 'old-a', 1), row(15, 'old-c', 3)]
              : [row(20, 'old-b', 2)]
        return {
          ok: true as const,
          value: { sessionId: 'dsh-1', cursor: 0, head: 20, activities, nextCursor: null, hasMore: false },
        }
      },
    }
    const hub = new AcpActivityJournalHub(remote as never, activityStreamFactory() as never)
    const handle = hub.acquire('dsh-1', 'dsh-1', 'anchor', () => undefined)
    try {
      await waitUntil(() => handle.snapshot().length === 3)
      expect(handle.error()).toBeUndefined()
      expect(pages).toEqual([0, 7, 15])
      expect(handle.snapshot().map((activity) => [activity.activityId, activity.revisionSeq])).toEqual([
        ['old-a', 10],
        ['old-b', 20],
        ['old-c', 15],
      ])
    } finally {
      handle.release()
    }
  })

  it('rebuilds the follow opening snapshot when retained revisions have holes', async () => {
    let pageCalls = 0
    const remote = {
      activityFollow: async function* (_sessionId: string, _request: unknown, signal: AbortSignal) {
        yield {
          type: 'opened' as const,
          cursor: 10,
          head: 10,
          activities: [row(5, 'a-5', 5), row(7, 'a-7', 7), row(10, 'a-10', 10)],
        }
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
      activityPage: async () => {
        pageCalls += 1
        return { ok: false as const, error: new Error('unexpected activity page read') }
      },
    }
    const hub = new AcpActivityJournalHub(remote as never, activityStreamFactory() as never)
    const handle = hub.acquire('dsh-1', 'dsh-1', 'anchor', () => undefined)
    try {
      await waitUntil(() => handle.ready())
      expect(handle.error()).toBeUndefined()
      expect(handle.snapshot().map((activity) => [activity.activityId, activity.revisionSeq])).toEqual([
        ['a-5', 5],
        ['a-7', 7],
        ['a-10', 10],
      ])
      expect(pageCalls).toBe(0)
    } finally {
      handle.release()
    }
  })

  it.each([
    {
      name: 'empty repair page',
      activities: [] as ReturnType<typeof row>[],
      message: 'ACP activity repair ended before revision 4',
    },
    {
      name: 'repair page with only revisions past through',
      activities: [row(5, 'a-5', 5)],
      message: 'ACP activity repair ended before revision 4',
    },
    {
      name: 'non-ascending repair page',
      activities: [row(4, 'a-4', 4), row(3, 'a-3', 3)],
      message: 'ACP activity repair page returned out-of-range revision 3 after 4',
    },
  ])('keeps the mounted snapshot when $name cannot cover its cursor', async ({ activities, message }) => {
    let starts = 0
    let pageCalls = 0
    const remote = {
      activityFollow: async function* (_sessionId: string, _request: unknown, signal: AbortSignal) {
        starts += 1
        yield { type: 'opened' as const, cursor: 2, head: 2, activities: [row(1, 'a-1', 1), row(2, 'a-2', 2)] }
        yield { type: 'entry' as const, activity: row(4, 'a-4', 4) }
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
      activityPage: async () => {
        pageCalls += 1
        return {
          ok: true as const,
          value: {
            sessionId: 'dsh-1',
            cursor: 0,
            head: 10,
            activities,
            nextCursor: null,
            hasMore: false,
          },
        }
      },
    }
    const hub = new AcpActivityJournalHub(remote as never, activityStreamFactory() as never)
    const handle = hub.acquire('dsh-1', 'dsh-1', 'anchor', () => undefined)
    try {
      await waitUntil(() => handle.canRetry())
      expect(starts).toBe(1)
      expect(pageCalls).toBe(1)
      expect(handle.error()).toBeInstanceOf(Error)
      expect((handle.error() as Error).message).toBe(message)
      expect(handle.ready()).toBe(true)
      expect(handle.loading()).toBe(false)
      expect(handle.snapshot().map((activity) => activity.revisionSeq)).toEqual([1, 2])
    } finally {
      handle.release()
    }
  })
})
