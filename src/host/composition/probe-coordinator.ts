/**
 * 探测会话全局调度：provider 级 single-flight + 全局并发上限（默认 1）+
 * 优先级队列（显式/首次无缓存优先于后台刷新）。不依赖 cordis，纯模块单测
 * 可直接注入 fake 任务。
 * @module @zaimokuza/dsh-acp-adapter/host/composition/probe-coordinator
 */

/** 后台刷新优先级（低于首次/显式探测）。 */
export const ACP_PROBE_PRIORITY_BACKGROUND = 0
/** 显式刷新 / 无可用快照的首次探测优先级。 */
export const ACP_PROBE_PRIORITY_FOREGROUND = 10

interface QueuedProbe {
  readonly key: string
  readonly priority: number
  readonly seq: number
  readonly run: () => Promise<unknown>
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
}

/**
 * 全局探测协调器：同一 key 的并发请求共享一个在飞 Promise（single-flight）；
 * 不同 key 按优先级串行/限并发执行，避免多个 Agent CLI 同时被唤醒。
 */
export class ProbeCoordinator {
  private readonly maxConcurrency: number
  private readonly inflight = new Map<string, Promise<unknown>>()
  private readonly queue: QueuedProbe[] = []
  private active = 0
  private nextSeq = 0

  constructor(maxConcurrency: number = 1) {
    if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1)
      throw new TypeError('ACP probe concurrency must be a positive integer')
    this.maxConcurrency = maxConcurrency
  }

  /** 当前在飞（排队 + 执行中）的探测数量。 */
  get size(): number {
    return this.inflight.size
  }

  /** 排队中的探测数量（不含正在执行的）。 */
  get queued(): number {
    return this.queue.length
  }

  /** 正在执行的探测数量。 */
  get running(): number {
    return this.active
  }

  /**
   * 调度一个探测任务。默认同一 key 共享在飞 Promise（single-flight）；
   * `force: true` 供显式刷新绕过 single-flight：即使同 key 旧任务仍在飞行，
   * 也排队一个全新任务并让它接管该 key 的在飞映射（旧任务完成不会清掉新映射）。
   */
  run<T>(key: string, priority: number, task: () => Promise<T>, force = false): Promise<T> {
    const existing = this.inflight.get(key)
    if (existing !== undefined && !force) return existing as Promise<T>
    const promise = new Promise<T>((resolve, reject) => {
      this.queue.push({
        key,
        priority,
        seq: this.nextSeq,
        run: task as () => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
      })
      this.nextSeq += 1
      this.drain()
    })
    this.inflight.set(key, promise)
    const release = (): void => {
      if (this.inflight.get(key) === promise) this.inflight.delete(key)
      this.drain()
    }
    void promise.then(release, release)
    return promise
  }

  private drain(): void {
    while (this.active < this.maxConcurrency && this.queue.length > 0) {
      let bestIndex = 0
      for (let index = 1; index < this.queue.length; index += 1) {
        const candidate = this.queue[index]
        const best = this.queue[bestIndex]
        if (
          candidate !== undefined &&
          best !== undefined &&
          (candidate.priority > best.priority ||
            (candidate.priority === best.priority && candidate.seq < best.seq))
        )
          bestIndex = index
      }
      const next = this.queue.splice(bestIndex, 1)[0]
      if (next === undefined) return
      this.active += 1
      void this.execute(next)
    }
  }

  private async execute(entry: QueuedProbe): Promise<void> {
    try {
      const value = await entry.run()
      entry.resolve(value)
    } catch (error: unknown) {
      entry.reject(error)
    } finally {
      this.active -= 1
      this.drain()
    }
  }
}
