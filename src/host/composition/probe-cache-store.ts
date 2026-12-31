/**
 * 探测目录的磁盘缓存：原子写（临时文件 + fsync + rename + 目录 fsync）、
 * 0600 权限、只保存白名单字段（绝不存 stderrTail/token/cookie/env/prompt）。
 * 条目映射使用 null-prototype 对象并拒绝危险键名，避免 `__proto__` 原型污染；
 * 损坏条目/写失败经 warn 回退。跨进程并发 load-save 无文件锁，采用原子替换
 * 的 last-writer-wins（不会写坏文件）；同进程共享 store 使用 upsert 合并写入。
 * @module @zaimokuza/dsh-acp-adapter/host/composition/probe-cache-store
 */

/// <reference types="node" />

import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type * as acp from '@agentclientprotocol/sdk'
import type { LlmModelInfo } from '@deepseek-ai/dsh-llm'
import type { AcpProbeCleanup } from '../../protocol/v1/types.ts'

export const ACP_PROBE_CACHE_FILE_VERSION = 1
export const ACP_PROBE_CACHE_FILE_NAME = 'probe-cache.json'

export interface AcpProbeDiskEntry {
  readonly key: string
  readonly at: number
  readonly result: {
    readonly kind: 'ok'
    readonly models: readonly LlmModelInfo[]
    readonly authMethods: readonly acp.AuthMethod[]
    readonly agentInfo: acp.Implementation | null | undefined
    readonly agentCapabilities: acp.AgentCapabilities | undefined
    readonly cleanup: AcpProbeCleanup
    readonly capabilityHash: string
    readonly protocolVersion: number | undefined
    readonly hasModelConfigOption: boolean
    readonly configOptions: readonly acp.SessionConfigOption[] | undefined
    readonly modelConfigOptions?: Readonly<Record<string, readonly acp.SessionConfigOption[]>>
  }
}

/** 默认缓存文件：`$DSH_HOME/cache/dsh-acp-adapter/probe-cache.json`。 */
export function defaultProbeCachePath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env['DSH_HOME'] !== undefined && env['DSH_HOME'].length > 0 ? env['DSH_HOME'] : path.join(os.homedir(), '.dsh')
  return path.join(home, 'cache', 'dsh-acp-adapter', ACP_PROBE_CACHE_FILE_NAME)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nullRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>
}

function isSafeMapKey(key: string): boolean {
  return key.length > 0 && key.length <= 256 && key !== '__proto__' && key !== 'prototype' && key !== 'constructor'
}

/** 白名单快照：只挑允许落盘的字段，任何额外字段（stderrTail 等）被丢弃。 */
export function whitelistProbeResult(result: Extract<AcpProbeDiskEntry['result'], { kind: 'ok' }>): AcpProbeDiskEntry['result'] {
  const cleanup = result.cleanup
  const safeCleanup: AcpProbeCleanup = {
    close: cleanup.close,
    delete: cleanup.delete,
    ...(cleanup.message === undefined ? {} : { message: cleanup.message }),
  }
  return {
    kind: 'ok',
    models: result.models,
    authMethods: result.authMethods,
    agentInfo: result.agentInfo,
    agentCapabilities: result.agentCapabilities,
    cleanup: safeCleanup,
    capabilityHash: result.capabilityHash,
    protocolVersion: result.protocolVersion,
    hasModelConfigOption: result.hasModelConfigOption,
    configOptions: result.configOptions,
    ...(result.modelConfigOptions === undefined ? {} : { modelConfigOptions: result.modelConfigOptions }),
  }
}

function onlyAllowedKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(record)
  return keys.every((key) => allowed.includes(key))
}

function jsonSafe(value: unknown, depth = 0): boolean {
  if (depth > 8) return false
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.length <= 4096 && value.every((item) => jsonSafe(item, depth + 1))
  if (!isRecord(value)) return false
  const entries = Object.entries(value)
  return entries.length <= 4096 && entries.every(([key, item]) => key.length <= 256 && jsonSafe(item, depth + 1))
}

function capabilityTree(value: unknown, depth = 0): boolean {
  if (depth > 8) return false
  if (value === null || typeof value === 'boolean') return true
  if (!isRecord(value)) return false
  return Object.entries(value).every(([key, item]) => {
    if (key.length === 0 || key.length > 256) return false
    if (key === '_meta') return item === undefined || item === null || (isRecord(item) && jsonSafe(item))
    return capabilityTree(item, depth + 1)
  })
}

function validAgentInfo(value: unknown): value is acp.Implementation | null | undefined {
  if (value === undefined || value === null) return true
  if (!isRecord(value)) return false
  if (!onlyAllowedKeys(value, ['name', 'title', 'version', '_meta'])) return false
  if (typeof value['name'] !== 'string') return false
  for (const field of ['title', 'version'] as const) {
    const item = value[field]
    if (item !== undefined && item !== null && typeof item !== 'string') return false
  }
  const meta = value['_meta']
  if (meta !== undefined && meta !== null && (!isRecord(meta) || !jsonSafe(meta))) return false
  return true
}

function validAgentCapabilities(value: unknown): value is acp.AgentCapabilities | undefined {
  if (value === undefined) return true
  if (!isRecord(value)) return false
  const allowed = [
    'loadSession',
    'promptCapabilities',
    'mcpCapabilities',
    'sessionCapabilities',
    'auth',
    'providers',
    'nes',
    'positionEncoding',
    '_meta',
  ]
  if (!onlyAllowedKeys(value, allowed)) return false
  if (value['loadSession'] !== undefined && typeof value['loadSession'] !== 'boolean') return false
  if (
    value['positionEncoding'] !== undefined &&
    value['positionEncoding'] !== null &&
    typeof value['positionEncoding'] !== 'string'
  )
    return false
  for (const key of ['promptCapabilities', 'mcpCapabilities', 'sessionCapabilities', 'auth', 'providers', 'nes'] as const) {
    const item = value[key]
    if (item === undefined || item === null) continue
    if (!capabilityTree(item)) return false
  }
  const meta = value['_meta']
  if (meta !== undefined && meta !== null && (!isRecord(meta) || !jsonSafe(meta))) return false
  return true
}

function parseAuthMethod(raw: unknown): acp.AuthMethod | undefined {
  if (!isRecord(raw)) return undefined
  if (!onlyAllowedKeys(raw, ['id', 'name', 'description', 'type', 'args', 'env', '_meta'])) return undefined
  const id = raw['id']
  const name = raw['name']
  if (typeof id !== 'string' || id.length === 0 || typeof name !== 'string' || name.length === 0) return undefined
  const description = raw['description']
  if (description !== undefined && description !== null && typeof description !== 'string') return undefined
  const type = raw['type']
  if (type !== undefined && type !== 'terminal') return undefined
  const args = raw['args']
  if (args !== undefined) {
    if (type !== 'terminal' || !Array.isArray(args) || !args.every((item) => typeof item === 'string')) return undefined
  }
  const env = raw['env']
  if (env !== undefined) {
    if (
      type !== 'terminal' ||
      !isRecord(env) ||
      !Object.values(env).every((item) => typeof item === 'string')
    )
      return undefined
  }
  const meta = raw['_meta']
  if (meta !== undefined && meta !== null && (!isRecord(meta) || !jsonSafe(meta))) return undefined
  return {
    id,
    name,
    ...(description === undefined ? {} : { description }),
    ...(type === undefined ? {} : { type }),
    ...(args === undefined ? {} : { args: [...(args as string[])] }),
    ...(env === undefined ? {} : { env: { ...(env as Record<string, string>) } }),
    ...(meta === undefined ? {} : { _meta: meta as Record<string, unknown> }),
  } as acp.AuthMethod
}

function parseConfigOption(raw: unknown): acp.SessionConfigOption | undefined {
  if (!isRecord(raw)) return undefined
  if (!onlyAllowedKeys(raw, ['id', 'name', 'type', 'description', 'category', 'currentValue', 'options']))
    return undefined
  const id = raw['id']
  const name = raw['name']
  const type = raw['type']
  if (typeof id !== 'string' || id.length === 0 || typeof name !== 'string' || name.length === 0) return undefined
  const description = raw['description']
  if (description !== undefined && description !== null && typeof description !== 'string') return undefined
  const category = raw['category']
  if (category !== undefined && category !== null && typeof category !== 'string') return undefined
  const current = raw['currentValue']
  if (type === 'boolean') {
    if (typeof current !== 'boolean' || raw['options'] !== undefined) return undefined
    return {
      id,
      name,
      type: 'boolean',
      currentValue: current,
      ...(description === undefined ? {} : { description }),
      ...(category === undefined ? {} : { category }),
    } as acp.SessionConfigOption
  }
  if (type !== 'select' || typeof current !== 'string') return undefined
  if (!Array.isArray(raw['options'])) return undefined
  const options: Array<{ value: string; name: string; description?: string | null }> = []
  for (const entry of raw['options']) {
    if (!isRecord(entry)) return undefined
    if (!onlyAllowedKeys(entry, ['value', 'name', 'description'])) return undefined
    const value = entry['value']
    const label = entry['name']
    const itemDescription = entry['description']
    if (typeof value !== 'string' || typeof label !== 'string') return undefined
    if (itemDescription !== undefined && itemDescription !== null && typeof itemDescription !== 'string') return undefined
    options.push({
      value,
      name: label,
      ...(itemDescription === undefined ? {} : { description: itemDescription }),
    })
  }
  return {
    id,
    name,
    type: 'select',
    currentValue: current,
    options,
    ...(description === undefined ? {} : { description }),
    ...(category === undefined ? {} : { category }),
  } as acp.SessionConfigOption
}

function parseConfigOptions(raw: unknown, allowUndefined: boolean): readonly acp.SessionConfigOption[] | undefined {
  if (raw === undefined && allowUndefined) return undefined
  if (!Array.isArray(raw)) return undefined
  const result: acp.SessionConfigOption[] = []
  for (const item of raw) {
    const parsed = parseConfigOption(item)
    if (parsed === undefined) return undefined
    result.push(parsed)
  }
  return result
}

function parseDiskEntry(raw: unknown): AcpProbeDiskEntry | undefined {
  if (!isRecord(raw)) return undefined
  if (!onlyAllowedKeys(raw, ['key', 'at', 'result'])) return undefined
  const key = raw['key']
  const at = raw['at']
  const result = raw['result']
  if (typeof key !== 'string' || key.length === 0) return undefined
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) return undefined
  if (!isRecord(result) || result['kind'] !== 'ok') return undefined
  const allowedResultKeys = [
    'kind',
    'models',
    'authMethods',
    'agentInfo',
    'agentCapabilities',
    'cleanup',
    'capabilityHash',
    'protocolVersion',
    'hasModelConfigOption',
    'configOptions',
    'modelConfigOptions',
  ]
  if (!onlyAllowedKeys(result, allowedResultKeys)) return undefined
  if (!Array.isArray(result['models'])) return undefined
  const models: LlmModelInfo[] = []
  for (const model of result['models']) {
    if (!isRecord(model)) return undefined
    if (!onlyAllowedKeys(model, ['provider', 'id', 'name', 'description'])) return undefined
    if (
      typeof model['provider'] !== 'string' ||
      typeof model['id'] !== 'string' ||
      typeof model['name'] !== 'string'
    )
      return undefined
    if (model['description'] !== undefined && typeof model['description'] !== 'string') return undefined
    models.push(
      typeof model['description'] === 'string'
        ? { provider: model['provider'], id: model['id'], name: model['name'], description: model['description'] }
        : { provider: model['provider'], id: model['id'], name: model['name'] },
    )
  }
  const cleanupRaw = result['cleanup']
  if (!isRecord(cleanupRaw)) return undefined
  if (!onlyAllowedKeys(cleanupRaw, ['close', 'delete', 'message'])) return undefined
  const close = cleanupRaw['close']
  const del = cleanupRaw['delete']
  const cleanupSteps = ['done', 'not-advertised', 'failed']
  if (typeof close !== 'string' || !cleanupSteps.includes(close)) return undefined
  if (typeof del !== 'string' || !cleanupSteps.includes(del)) return undefined
  if (cleanupRaw['message'] !== undefined && typeof cleanupRaw['message'] !== 'string') return undefined
  const cleanup: AcpProbeCleanup = {
    close: close as AcpProbeCleanup['close'],
    delete: del as AcpProbeCleanup['delete'],
    ...(cleanupRaw['message'] === undefined ? {} : { message: cleanupRaw['message'] }),
  }
  if (!Array.isArray(result['authMethods'])) return undefined
  const authMethods: acp.AuthMethod[] = []
  for (const item of result['authMethods']) {
    const parsed = parseAuthMethod(item)
    if (parsed === undefined) return undefined
    authMethods.push(parsed)
  }
  if (typeof result['capabilityHash'] !== 'string') return undefined
  if (typeof result['hasModelConfigOption'] !== 'boolean') return undefined
  if (
    result['protocolVersion'] !== undefined &&
    (typeof result['protocolVersion'] !== 'number' || !Number.isSafeInteger(result['protocolVersion']))
  )
    return undefined
  if (!validAgentInfo(result['agentInfo'])) return undefined
  if (!validAgentCapabilities(result['agentCapabilities'])) return undefined
  let configOptions: readonly acp.SessionConfigOption[] | undefined
  if (result['configOptions'] !== undefined) {
    configOptions = parseConfigOptions(result['configOptions'], false)
    if (configOptions === undefined) return undefined
  }
  let modelConfigOptions: Readonly<Record<string, readonly acp.SessionConfigOption[]>> | undefined
  if (result['modelConfigOptions'] !== undefined) {
    if (!isRecord(result['modelConfigOptions'])) return undefined
    const parsedModelOptions = nullRecord<readonly acp.SessionConfigOption[]>()
    for (const [model, options] of Object.entries(result['modelConfigOptions'])) {
      if (!isSafeMapKey(model)) return undefined
      const parsed = parseConfigOptions(options, true)
      if (parsed === undefined) return undefined
      parsedModelOptions[model] = parsed
    }
    modelConfigOptions = parsedModelOptions
  }
  return {
    key,
    at,
    result: {
      kind: 'ok',
      models,
      authMethods,
      agentInfo: result['agentInfo'] as acp.Implementation | null | undefined,
      agentCapabilities: result['agentCapabilities'] as acp.AgentCapabilities | undefined,
      cleanup,
      capabilityHash: result['capabilityHash'],
      protocolVersion: result['protocolVersion'] as number | undefined,
      hasModelConfigOption: result['hasModelConfigOption'],
      configOptions,
      ...(modelConfigOptions === undefined ? {} : { modelConfigOptions }),
    },
  }
}

/** 读/写磁盘缓存的窄接口（测试可替换）。 */
export interface ProbeCacheStoreLike {
  load(): Record<string, AcpProbeDiskEntry>
  save(entries: Record<string, AcpProbeDiskEntry>): void
  /** 合并写入单个 provider；共享 store 时避免读-改-写覆盖其他 adapter 的条目。 */
  upsert?(provider: string, entry: AcpProbeDiskEntry): void
  remove(provider: string): void
  clear(): void
}

export class ProbeCacheStore implements ProbeCacheStoreLike {
  constructor(
    private readonly filePath: string,
    private readonly warn: (message: string) => void = () => undefined,
  ) {}

  load(): Record<string, AcpProbeDiskEntry> {
    let raw: string
    try {
      raw = readFileSync(this.filePath, 'utf8')
    } catch (error: unknown) {
      const code = isRecord(error) ? error['code'] : undefined
      if (code !== 'ENOENT') {
        this.warn(
          `dsh-acp probe cache read failed (${error instanceof Error ? error.message : String(error)}); using empty cache`,
        )
      }
      return nullRecord<AcpProbeDiskEntry>()
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error: unknown) {
      this.warn(
        `dsh-acp probe cache ignored malformed JSON (${error instanceof Error ? error.message : String(error)}); using empty cache`,
      )
      return nullRecord<AcpProbeDiskEntry>()
    }
    if (!isRecord(parsed) || parsed['version'] !== ACP_PROBE_CACHE_FILE_VERSION) {
      this.warn('dsh-acp probe cache ignored: unsupported file version or shape; using empty cache')
      return nullRecord<AcpProbeDiskEntry>()
    }
    const entriesRaw = parsed['entries']
    if (!isRecord(entriesRaw)) {
      this.warn('dsh-acp probe cache ignored: entries is not an object; using empty cache')
      return nullRecord<AcpProbeDiskEntry>()
    }
    const entries = nullRecord<AcpProbeDiskEntry>()
    for (const [provider, entryRaw] of Object.entries(entriesRaw)) {
      if (!isSafeMapKey(provider)) {
        this.warn(`dsh-acp probe cache ignored unsafe provider key ${JSON.stringify(provider)}`)
        continue
      }
      const entry = parseDiskEntry(entryRaw)
      if (entry === undefined) {
        this.warn(`dsh-acp probe cache ignored invalid entry for ${JSON.stringify(provider)}`)
        continue
      }
      entries[provider] = entry
    }
    return entries
  }

  save(entries: Record<string, AcpProbeDiskEntry>): void {
    const dir = path.dirname(this.filePath)
    const tempPath = path.join(
      dir,
      `.${path.basename(this.filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
    )
    let tempWritten = false
    let fd: number | undefined
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      try {
        chmodSync(dir, 0o700)
      } catch {
        /* 既有目录由宿主管理时仅尽力收紧权限 */
      }
      const safeEntries = nullRecord<AcpProbeDiskEntry>()
      for (const [provider, entry] of Object.entries(entries)) {
        if (!isSafeMapKey(provider)) {
          this.warn(`dsh-acp probe cache skipped unsafe provider key ${JSON.stringify(provider)} on save`)
          continue
        }
        safeEntries[provider] = entry
      }
      const payload = JSON.stringify({
        version: ACP_PROBE_CACHE_FILE_VERSION,
        entries: Object.fromEntries(
          Object.entries(safeEntries).map(([provider, entry]) => [
            provider,
            { key: entry.key, at: entry.at, result: whitelistProbeResult(entry.result) },
          ]),
        ),
      })
      fd = openSync(tempPath, 'wx', 0o600)
      tempWritten = true
      writeSync(fd, payload, null, 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      try {
        chmodSync(tempPath, 0o600)
      } catch {
        /* best effort */
      }
      renameSync(tempPath, this.filePath)
      tempWritten = false
      try {
        const dirFd = openSync(dir, 'r')
        try {
          fsyncSync(dirFd)
        } finally {
          closeSync(dirFd)
        }
      } catch {
        /* best effort directory fsync */
      }
    } catch (error: unknown) {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          /* best effort */
        }
      }
      if (tempWritten) {
        try {
          unlinkSync(tempPath)
        } catch {
          /* best effort cleanup */
        }
      }
      this.warn(
        `dsh-acp probe cache write failed (${error instanceof Error ? error.message : String(error)}); continuing in-memory`,
      )
    }
  }

  upsert(provider: string, entry: AcpProbeDiskEntry): void {
    if (!isSafeMapKey(provider)) {
      this.warn(`dsh-acp probe cache skipped unsafe provider key ${JSON.stringify(provider)} on upsert`)
      return
    }
    const entries = this.load()
    entries[provider] = entry
    this.save(entries)
  }

  remove(provider: string): void {
    if (!isSafeMapKey(provider)) return
    const entries = this.load()
    if (!Object.hasOwn(entries, provider)) return
    delete entries[provider]
    if (Object.keys(entries).length === 0) this.clear()
    else this.save(entries)
  }

  clear(): void {
    try {
      unlinkSync(this.filePath)
    } catch {
      /* absent or unremovable: cache fallback stays in-memory */
    }
  }
}
