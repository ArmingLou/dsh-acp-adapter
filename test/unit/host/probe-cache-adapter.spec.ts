import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AcpStubAdapter } from '../../../src/host/composition/llm-stub.ts'
import { ProbeCacheStore } from '../../../src/host/composition/probe-cache-store.ts'
import { acpProbeConfigKey } from '../../../src/domain/session/agent-config.ts'
import type * as acp from '@agentclientprotocol/sdk'

function tempFile(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-probe-adapter-'))
  dirs.push(dir)
  return path.join(dir, 'probe-cache.json')
}
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const ROUTE = 'acp-test'
const config = { name: 'Test', command: 'no-such-command', args: [] as string[], env: {} }

function adapterFor(file: string, now = 100): AcpStubAdapter {
  return new AcpStubAdapter({
    agents: () => new Map([[ROUTE, config]]),
    probeCacheFile: file,
    probeCacheTtlMs: 1000,
    now: () => now,
    subprocess: { ok: false, message: 'no subprocess service' },
    onWarn: () => undefined,
  })
}

describe('AcpStubAdapter 磁盘探测缓存', () => {
  it('命中新鲜磁盘缓存直接返回模型，不触发探测；损坏缓存静默回退', async () => {
    const file = tempFile()
    const store = new ProbeCacheStore(file)
    store.save({
      [ROUTE]: {
        key: acpProbeConfigKey(config),
        at: 100,
        result: {
          kind: 'ok',
          models: [{ provider: ROUTE, id: 'disk-model', name: 'Disk Model' }],
          authMethods: [],
          agentInfo: null,
          agentCapabilities: undefined,
          cleanup: { close: 'done', delete: 'done' },
          capabilityHash: 'hash',
          protocolVersion: 1,
          hasModelConfigOption: false,
          configOptions: undefined,
        },
      },
    })
    const adapter = adapterFor(file, 100)
    expect(await adapter.listModels(ROUTE)).toEqual([{ provider: ROUTE, id: 'disk-model', name: 'Disk Model' }])
    expect(adapter.probeSnapshot(ROUTE)?.fromDisk).toBe(true)

    writeFileSync(file, '{broken json')
    const broken = adapterFor(file, 100)
    await expect(broken.listModels(ROUTE)).rejects.toMatchObject({ code: 'ACP_PROBE_FAILED' })
    expect(broken.probeSnapshot(ROUTE)?.result.kind).toBe('error')
  })

  it('invalidateProbe 清理磁盘条目', async () => {
    const file = tempFile()
    const store = new ProbeCacheStore(file)
    store.save({
      [ROUTE]: {
        key: acpProbeConfigKey(config),
        at: 100,
        result: {
          kind: 'ok',
          models: [],
          authMethods: [],
          agentInfo: null,
          agentCapabilities: undefined,
          cleanup: { close: 'done', delete: 'done' },
          capabilityHash: 'hash',
          protocolVersion: 1,
          hasModelConfigOption: false,
          configOptions: undefined,
        },
      },
    })
    const adapter = adapterFor(file, 100)
    await adapter.listModels(ROUTE)
    expect(Object.keys(store.load())).toEqual([ROUTE])
    adapter.invalidateProbe(ROUTE)
    expect(store.load()).toEqual({})
  })

  it('构造时同步恢复磁盘缓存，重启后 probeSnapshot/configOptions 无需 listModels', () => {
    const file = tempFile()
    const store = new ProbeCacheStore(file)
    const configOptions: readonly acp.SessionConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        currentValue: 'm1',
        options: [{ value: 'm1', name: 'Model 1' }],
      },
    ]
    const modelOptions: readonly acp.SessionConfigOption[] = [
      {
        id: 'thought_level',
        name: 'Thought',
        type: 'select',
        currentValue: 'high',
        options: [{ value: 'high', name: 'High' }],
      },
    ]
    const modelConfigOptions: Readonly<Record<string, readonly acp.SessionConfigOption[]>> = { m1: modelOptions }
    store.save({
      [ROUTE]: {
        key: acpProbeConfigKey(config),
        at: 100,
        result: {
          kind: 'ok',
          models: [{ provider: ROUTE, id: 'm1', name: 'Model 1' }],
          authMethods: [],
          agentInfo: { name: 'agent', version: '1' },
          agentCapabilities: { loadSession: true },
          cleanup: { close: 'done', delete: 'done' },
          capabilityHash: 'hash',
          protocolVersion: 1,
          hasModelConfigOption: true,
          configOptions,
          modelConfigOptions,
        },
      },
    })
    const adapter = adapterFor(file, 100)
    expect(adapter.probeSnapshot(ROUTE)?.fromDisk).toBe(true)
    expect(adapter.probeSnapshot(ROUTE)?.result.kind).toBe('ok')
    expect(adapter.configOptions(ROUTE)).toEqual(configOptions)
    expect(adapter.configOptionsForModel(ROUTE, 'm1')).toEqual(modelConfigOptions.m1)
  })

  it('默认配置 TTL 过期触发旧目录立即返回 + 后台串行重探，失败按指数退避', async () => {
    const file = tempFile()
    const store = new ProbeCacheStore(file)
    store.save({
      [ROUTE]: {
        key: acpProbeConfigKey(config),
        at: 100,
        result: {
          kind: 'ok',
          models: [{ provider: ROUTE, id: 'm1', name: 'Model 1' }],
          authMethods: [],
          agentInfo: null,
          agentCapabilities: undefined,
          cleanup: { close: 'done', delete: 'done' },
          capabilityHash: 'hash',
          protocolVersion: 1,
          hasModelConfigOption: false,
          configOptions: undefined,
        },
      },
    })
    let now = 100 + 1001 // 启动时缓存已过期：首次 listModels 触发一次后台探测
    const adapter = new AcpStubAdapter({
      agents: () => new Map([[ROUTE, config]]),
      probeCacheFile: file,
      probeCacheTtlMs: 1000,
      now: () => now,
      subprocess: { ok: false, message: 'no subprocess service' },
      onWarn: () => undefined,
    })
    await expect(adapter.listModels(ROUTE)).resolves.toMatchObject([{ id: 'm1' }])
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    const firstFailure = adapter.probeSnapshot(ROUTE)
    expect(firstFailure?.result.kind).toBe('error')
    expect(firstFailure?.attempts).toBe(1)
    expect(firstFailure?.at).toBe(now)
    // 退避期内不重复后台探测，继续返回旧目录。
    await expect(adapter.listModels(ROUTE)).resolves.toMatchObject([{ id: 'm1' }])
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    expect(adapter.probeSnapshot(ROUTE)?.at).toBe(firstFailure?.at)
    now += 30_000
    await expect(adapter.listModels(ROUTE)).resolves.toMatchObject([{ id: 'm1' }])
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    expect(adapter.probeSnapshot(ROUTE)?.attempts).toBe(2)
    expect(adapter.probeSnapshot(ROUTE)?.at).toBeGreaterThan(firstFailure?.at ?? 0)
  })

  it('refreshProbe 失败保留磁盘已验证目录；成功后才替换缓存', async () => {
    const file = tempFile()
    const store = new ProbeCacheStore(file)
    const entry = {
      key: acpProbeConfigKey(config),
      at: 100,
      result: {
        kind: 'ok' as const,
        models: [{ provider: ROUTE, id: 'm1', name: 'Model 1' }],
        authMethods: [],
        agentInfo: null,
        agentCapabilities: undefined,
        cleanup: { close: 'done' as const, delete: 'done' as const },
        capabilityHash: 'hash',
        protocolVersion: 1,
        hasModelConfigOption: false,
        configOptions: undefined,
      },
    }
    store.save({ [ROUTE]: entry })
    const adapter = adapterFor(file, 200)
    await expect(adapter.refreshProbe(ROUTE)).resolves.toMatchObject([{ id: 'm1' }])
    expect(store.load()[ROUTE]?.result.models).toMatchObject([{ id: 'm1' }])
    expect(adapter.probeSnapshot(ROUTE)?.result.kind).toBe('error')
  })

  it('动态 probeSettings 生效：TTL 与自动刷新由插件配置控制', async () => {
    const file = tempFile()
    const store = new ProbeCacheStore(file)
    store.save({
      [ROUTE]: {
        key: acpProbeConfigKey(config),
        at: 100,
        result: {
          kind: 'ok',
          models: [{ provider: ROUTE, id: 'm1', name: 'Model 1' }],
          authMethods: [],
          agentInfo: null,
          agentCapabilities: undefined,
          cleanup: { close: 'done', delete: 'done' },
          capabilityHash: 'hash',
          protocolVersion: 1,
          hasModelConfigOption: false,
          configOptions: undefined,
        },
      },
    })
    let now = 100
    let ttl = 1000
    const adapter = new AcpStubAdapter({
      agents: () => new Map([[ROUTE, config]]),
      probeCacheFile: file,
      probeSettings: () => ({ probeCacheTtlMs: ttl, probeAutoRefresh: true, probeEofGraceMs: 50 }),
      now: () => now,
      subprocess: { ok: false, message: 'no subprocess service' },
      onWarn: () => undefined,
    })
    now = 200
    await expect(adapter.listModels(ROUTE)).resolves.toMatchObject([{ id: 'm1' }])
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    expect(adapter.probeSnapshot(ROUTE)?.result.kind).toBe('ok')
    now = 100 + 1001
    ttl = 1000
    await expect(adapter.listModels(ROUTE)).resolves.toMatchObject([{ id: 'm1' }])
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    expect(adapter.probeSnapshot(ROUTE)?.result.kind).toBe('error')
    // 刷新失败仍保留 lastGoodCatalog，模型选择器即时可用。
    expect(adapter.configOptions(ROUTE)).toBeUndefined()
    await expect(adapter.listModels(ROUTE)).resolves.toMatchObject([{ id: 'm1' }])
  })
})
