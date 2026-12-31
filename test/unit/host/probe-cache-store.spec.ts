import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ACP_PROBE_CACHE_FILE_VERSION,
  ProbeCacheStore,
  defaultProbeCachePath,
  whitelistProbeResult,
} from '../../../src/host/composition/probe-cache-store.ts'
import type { AcpProbeDiskEntry } from '../../../src/host/composition/probe-cache-store.ts'

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-probe-cache-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function okEntry(provider = 'acp-test'): AcpProbeDiskEntry {
  return {
    key: 'k1',
    at: 100,
    result: {
      kind: 'ok',
      models: [{ provider, id: 'm1', name: 'Model 1' }],
      authMethods: [],
      agentInfo: { name: 'agent', version: '1' },
      agentCapabilities: { loadSession: true },
      cleanup: { close: 'done', delete: 'done' },
      capabilityHash: 'abc',
      protocolVersion: 1,
      hasModelConfigOption: false,
      configOptions: [],
    },
  }
}

describe('ProbeCacheStore', () => {
  it('默认路径为 $DSH_HOME/cache/dsh-acp-adapter/probe-cache.json', () => {
    expect(defaultProbeCachePath({ DSH_HOME: '/tmp/home' })).toBe('/tmp/home/cache/dsh-acp-adapter/probe-cache.json')
    expect(defaultProbeCachePath({})).toContain(path.join('.dsh', 'cache', 'dsh-acp-adapter', 'probe-cache.json'))
  })

  it('原子写、0600 权限、只落盘白名单字段', () => {
    const dir = tempDir()
    const file = path.join(dir, 'nested', 'probe-cache.json')
    const store = new ProbeCacheStore(file)
    const entry = okEntry()
    const tainted = {
      ...entry,
      token: 'secret-token',
      cookie: 'secret-cookie',
      env: { API_KEY: 'secret-key' },
      prompt: 'secret-prompt',
      stderrTail: 'secret-stderr',
      result: { ...entry.result, stderrTail: 'secret-stderr', token: 'secret-token' },
    } as unknown as AcpProbeDiskEntry
    store.save({ 'acp-test': tainted })
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const raw = readFileSync(file, 'utf8')
    expect(raw).not.toContain('secret-')
    expect(JSON.parse(raw)).toMatchObject({ version: ACP_PROBE_CACHE_FILE_VERSION })
    const loaded = store.load()
    expect(loaded['acp-test']?.key).toBe('k1')
    expect(loaded['acp-test']?.result.models).toEqual(entry.result.models)
    expect(Object.keys(loaded['acp-test']!.result)).not.toContain('stderrTail')
  })

  it('whitelistProbeResult 丢弃额外字段', () => {
    const entry = okEntry()
    const whitelisted = whitelistProbeResult({
      ...entry.result,
      stderrTail: 'x',
      token: 'y',
    } as unknown as Extract<AcpProbeDiskEntry['result'], { kind: 'ok' }>)
    expect(Object.keys(whitelisted).sort()).toEqual(
      [
        'agentCapabilities',
        'agentInfo',
        'authMethods',
        'capabilityHash',
        'cleanup',
        'configOptions',
        'hasModelConfigOption',
        'kind',
        'models',
        'protocolVersion',
      ].sort(),
    )
  })

  it('损坏/缺文件/坏版本回退空缓存并 warn，写失败不抛错并 warn', () => {
    const dir = tempDir()
    const file = path.join(dir, 'probe-cache.json')
    const warnings: string[] = []
    const store = new ProbeCacheStore(file, (message) => warnings.push(message))
    expect(store.load()).toEqual({})
    expect(warnings).toEqual([])
    writeFileSync(file, '{not json')
    expect(store.load()).toEqual({})
    expect(warnings.some((message) => message.includes('malformed JSON'))).toBe(true)
    writeFileSync(file, JSON.stringify({ version: 99, entries: { 'acp-test': okEntry() } }))
    expect(store.load()).toEqual({})
    expect(warnings.some((message) => message.includes('unsupported file version'))).toBe(true)
    writeFileSync(file, JSON.stringify({ version: ACP_PROBE_CACHE_FILE_VERSION, entries: { 'acp-test': { key: 'k', at: -1, result: {} } } }))
    expect(store.load()).toEqual({})
    expect(warnings.some((message) => message.includes('invalid entry'))).toBe(true)

    const broken = new ProbeCacheStore(dir, (message) => warnings.push(message))
    expect(() => broken.save({ 'acp-test': okEntry() })).not.toThrow()
    expect(warnings.length).toBeGreaterThan(0)
  })

  it('拒绝 __proto__/constructor 等危险 provider 键，不污染 Object.prototype 且坏条 warn', () => {
    const file = path.join(tempDir(), 'probe-cache.json')
    const warnings: string[] = []
    const store = new ProbeCacheStore(file, (message) => warnings.push(message))
    writeFileSync(
      file,
      JSON.stringify({
        version: ACP_PROBE_CACHE_FILE_VERSION,
        entries: {
          ['__proto__']: { ...okEntry(), key: 'polluted' },
          constructor: okEntry('constructor'),
          'acp-good': okEntry('acp-good'),
        },
      }),
    )
    const loaded = store.load()
    expect(Object.getPrototypeOf(loaded)).toBeNull()
    expect(Object.keys(loaded)).toEqual(['acp-good'])
    expect(({} as Record<string, unknown>)['key']).toBeUndefined()
    expect(warnings.some((message) => message.includes('unsafe provider key'))).toBe(true)

    const saved = store.load()
    store.save({ ...saved, ['__proto__']: okEntry('__proto__') } as Record<string, AcpProbeDiskEntry>)
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { entries: Record<string, unknown> }
    expect(Object.keys(raw.entries)).toEqual(['acp-good'])
    expect(warnings.some((message) => message.includes('unsafe provider key') && message.includes('save'))).toBe(true)
  })

  it('remove 与 clear 只移除目标/清空文件', () => {
    const file = path.join(tempDir(), 'probe-cache.json')
    const store = new ProbeCacheStore(file)
    store.save({ a: okEntry('a'), b: okEntry('b') })
    store.remove('a')
    expect(Object.keys(store.load())).toEqual(['b'])
    store.remove('b')
    expect(store.load()).toEqual({})
    store.save({ c: okEntry('c') })
    store.clear()
    expect(store.load()).toEqual({})
  })

  it('既有目录收紧到 0700，写失败清理临时文件', () => {
    const dir = tempDir()
    const nested = path.join(dir, 'nested')
    mkdirSync(nested, { mode: 0o755 })
    chmodSync(nested, 0o755)
    const file = path.join(nested, 'probe-cache.json')
    const store = new ProbeCacheStore(file)
    store.save({ a: okEntry('a') })
    expect(statSync(nested).mode & 0o777).toBe(0o700)

    const targetDir = path.join(dir, 'target-as-file')
    mkdirSync(targetDir)
    const broken = new ProbeCacheStore(targetDir, () => undefined)
    expect(() => broken.save({ a: okEntry('a') })).not.toThrow()
    expect(readdirSync(dir).filter((name) => name.includes('.tmp'))).toEqual([])
  })

  it('upsert 合并写入多个 provider，不覆盖已有条目', () => {
    const file = path.join(tempDir(), 'probe-cache.json')
    const store = new ProbeCacheStore(file)
    store.upsert('a', okEntry('a'))
    store.upsert('b', okEntry('b'))
    expect(Object.keys(store.load()).sort()).toEqual(['a', 'b'])
  })

  it('parseDiskEntry 严格拒绝非白名单/畸形字段', () => {
    const file = path.join(tempDir(), 'probe-cache.json')
    const store = new ProbeCacheStore(file)
    const valid = okEntry()
    const cases: unknown[] = [
      { ...valid, extra: 1 },
      { ...valid, result: { ...valid.result, stderrTail: 'secret' } },
      { ...valid, result: { ...valid.result, agentCapabilities: { loadSession: 'yes' } } },
      { ...valid, result: { ...valid.result, authMethods: [{ id: 'a' }] } },
      { ...valid, result: { ...valid.result, models: [{ provider: 'p', id: 'm', name: 'n', token: 'x' }] } },
      {
        ...valid,
        result: {
          ...valid.result,
          cleanup: { close: 'done', delete: 'done', extra: true },
        },
      },
      {
        ...valid,
        result: {
          ...valid.result,
          configOptions: [{ id: 'model', name: 'Model', type: 'select', currentValue: 'm', options: [{ value: 'm', name: 'M', token: 'x' }] }],
        },
      },
    ]
    for (const [index, entry] of cases.entries()) {
      writeFileSync(
        file,
        JSON.stringify({ version: ACP_PROBE_CACHE_FILE_VERSION, entries: { [`bad-${String(index)}`]: entry } }),
      )
      expect(store.load()).toEqual({})
    }
  })
})
