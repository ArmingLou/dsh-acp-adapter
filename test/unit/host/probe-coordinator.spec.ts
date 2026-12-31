import { describe, expect, it } from 'vitest'
import {
  ACP_PROBE_PRIORITY_BACKGROUND,
  ACP_PROBE_PRIORITY_FOREGROUND,
  ProbeCoordinator,
} from '../../../src/host/composition/probe-coordinator.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('ProbeCoordinator', () => {
  it('全局并发上限 1，按优先级再按到达顺序出队', async () => {
    const coordinator = new ProbeCoordinator(1)
    const order: string[] = []
    const gates = new Map<string, ReturnType<typeof deferred<void>>>()
    const enqueue = (key: string, priority: number) => {
      const gate = deferred<void>()
      gates.set(key, gate)
      const promise = coordinator.run(key, priority, async () => {
        order.push(key)
        await gate.promise
        return key
      })
      return promise
    }
    const first = enqueue('first', ACP_PROBE_PRIORITY_FOREGROUND)
    const bg = enqueue('background', ACP_PROBE_PRIORITY_BACKGROUND)
    const fg2 = enqueue('foreground-2', ACP_PROBE_PRIORITY_FOREGROUND)
    expect(coordinator.running).toBe(1)
    expect(coordinator.queued).toBe(2)
    expect(coordinator.size).toBe(3)
    expect(order).toEqual(['first'])
    gates.get('first')!.resolve()
    await first
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(order).toEqual(['first', 'foreground-2'])
    expect(coordinator.running).toBe(1)
    gates.get('foreground-2')!.resolve()
    await fg2
    await new Promise<void>((resolve) => setImmediate(resolve))
    gates.get('background')!.resolve()
    await bg
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(order).toEqual(['first', 'foreground-2', 'background'])
    expect(coordinator.size).toBe(0)
  })

  it('同一 key single-flight，失败后释放可重试', async () => {
    const coordinator = new ProbeCoordinator(1)
    const gate = deferred<string>()
    let calls = 0
    const task = () => {
      calls += 1
      return gate.promise
    }
    const a = coordinator.run('same', ACP_PROBE_PRIORITY_FOREGROUND, task)
    const b = coordinator.run('same', ACP_PROBE_PRIORITY_BACKGROUND, task)
    expect(a).toBe(b)
    expect(calls).toBe(1)
    expect(coordinator.size).toBe(1)
    gate.reject(new Error('boom'))
    await expect(a).rejects.toThrow('boom')
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(coordinator.size).toBe(0)
    const retry = coordinator.run('same', ACP_PROBE_PRIORITY_FOREGROUND, async () => 'ok')
    expect(await retry).toBe('ok')
    expect(calls).toBe(1)
  })

  it('force 绕过 single-flight：同 key 已有在飞任务时仍排队新任务，旧任务释放不影响新映射', async () => {
    const coordinator = new ProbeCoordinator(1)
    const firstGate = deferred<string>()
    let calls = 0
    const first = coordinator.run('same', ACP_PROBE_PRIORITY_FOREGROUND, () => {
      calls += 1
      return firstGate.promise
    })
    const forced = coordinator.run(
      'same',
      ACP_PROBE_PRIORITY_FOREGROUND,
      async () => {
        calls += 1
        return 'fresh'
      },
      true,
    )
    expect(first).not.toBe(forced)
    expect(calls).toBe(1)
    expect(coordinator.size).toBe(1)
    // 新任务替换在飞映射：后续普通调用共享 forced 而不是旧 first。
    expect(coordinator.run('same', ACP_PROBE_PRIORITY_BACKGROUND, async () => 'other')).toBe(forced)
    firstGate.resolve('stale')
    await expect(first).resolves.toBe('stale')
    await expect(forced).resolves.toBe('fresh')
    expect(calls).toBe(2)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(coordinator.size).toBe(0)
  })

  it('maxConcurrency 支持大于 1 且非法值抛 TypeError', async () => {
    expect(() => new ProbeCoordinator(0)).toThrow(TypeError)
    expect(() => new ProbeCoordinator(1.5)).toThrow(TypeError)
    const coordinator = new ProbeCoordinator(2)
    const gates = [deferred<void>(), deferred<void>(), deferred<void>()]
    const started: string[] = []
    const promises = ['a', 'b', 'c'].map((key, index) =>
      coordinator.run(key, ACP_PROBE_PRIORITY_FOREGROUND, async () => {
        started.push(key)
        await gates[index]!.promise
        return key
      }),
    )
    expect(coordinator.running).toBe(2)
    expect(coordinator.queued).toBe(1)
    expect(started).toEqual(['a', 'b'])
    gates[0]!.resolve()
    gates[1]!.resolve()
    gates[2]!.resolve()
    expect(await Promise.all(promises)).toEqual(['a', 'b', 'c'])
  })
})
