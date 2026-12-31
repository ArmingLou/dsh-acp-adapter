import { mkdtemp, rm, writeFile, rename, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { readLegacyAcpSettings } from '../../../src/host/composition/legacy-settings.ts'

it('reads both sides of the native import rename without rewriting the old configuration', async () => {
  const home = await mkdtemp(join(tmpdir(), 'acp-settings-import-'))
  try {
    expect(await readLegacyAcpSettings(home)).toBeUndefined()
    await writeFile(
      join(home, 'settings.yaml'),
      'dsh-acp:\n  agents:\n    codex:\n      name: Codex\n      command: codex-acp\n',
    )
    const expected = {
      agents: { codex: { name: 'Codex', command: 'codex-acp', args: [], env: {} } },
      toolApprovalDefault: 'auto',
    }
    expect(await readLegacyAcpSettings(home)).toEqual(expected)
    await rename(join(home, 'settings.yaml'), join(home, 'settings.yaml.imported'))
    expect(await readLegacyAcpSettings(home)).toEqual(expected)
    await writeFile(join(home, 'settings.yaml'), 'dsh-acp: invalid')
    await expect(readLegacyAcpSettings(home)).rejects.toThrow()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('imports legacy retention and probe settings only when the current profile lacks them', async () => {
  const { readLegacyAcpSettings } = await import('../../../src/host/composition/legacy-settings.ts')
  const { Config } = await import('../../../src/host/composition/config.ts')
  const home = await mkdtemp(join(tmpdir(), 'acp-settings-retention-'))
  try {
    await writeFile(
      join(home, 'settings.yaml'),
      'dsh-acp:\n  agents:\n    codex:\n      name: Codex\n      command: codex-acp\n  activityJournalRetentionDays: 14\n  activityJournalKeepRevisionsPerActivity: 5\n  activityJournalExpireOldActivities: false\n  activityJournalInitialDelayMs: 300000\n  probeCacheTtlMs: 60000\n  probeAutoRefresh: true\n  probeEofGraceMs: 1200\n',
    )
    const parsed = await readLegacyAcpSettings(home)
    expect(parsed).toMatchObject({
      activityJournalRetentionDays: 14,
      activityJournalKeepRevisionsPerActivity: 5,
      activityJournalExpireOldActivities: false,
      activityJournalInitialDelayMs: 300000,
      probeCacheTtlMs: 60000,
      probeAutoRefresh: true,
      probeEofGraceMs: 1200,
    })
    expect(() =>
      Config['~standard'].validate({ agents: {}, probeAutoRefresh: 'yes' }),
    ).toThrow(TypeError)
    expect(() => Config['~standard'].validate({ agents: {}, probeCacheTtlMs: -1 })).toThrow(TypeError)
    expect(() => Config['~standard'].validate({ agents: {}, activityJournalInitialDelayMs: -1 })).toThrow(TypeError)
    expect(() =>
      Config['~standard'].validate({ agents: {}, activityJournalExpireOldActivities: 'yes' }),
    ).toThrow(TypeError)
    const timerConfig = Config({
      agents: {},
      activityJournalExpireOldActivities: true,
      activityJournalInitialDelayMs: 300000,
    })
    expect(timerConfig.activityJournalExpireOldActivities?.get()).toBe(true)
    expect(timerConfig.activityJournalInitialDelayMs?.get()).toBe(300000)
    const configured = Config({ agents: {}, probeCacheTtlMs: 0, probeAutoRefresh: false, probeEofGraceMs: 0 })
    expect(configured.probeCacheTtlMs?.get()).toBe(0)
    expect(configured.probeAutoRefresh?.get()).toBe(false)
    expect(configured.probeEofGraceMs?.get()).toBe(0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('publishes a rehydratable form while keeping host-only Agent validation', async () => {
  const { default: z } = await import('@deepseek-ai/schemastery')
  const { Config } = await import('../../../src/host/composition/config.ts')
  const schema = new z(JSON.parse(JSON.stringify(Config.toJSON())))
  delete schema.dict!.agents!.meta.volatile
  delete schema.dict!.toolApprovalDefault!.meta.volatile
  for (const key of [
    'activityJournalRetentionDays',
    'activityJournalKeepRevisionsPerActivity',
    'activityJournalMaintenanceIntervalMs',
    'activityJournalPruneBatchSize',
    'activityJournalExpireOldActivities',
    'activityJournalInitialDelayMs',
    'probeCacheTtlMs',
    'probeAutoRefresh',
    'probeEofGraceMs',
  ]) {
    delete schema.dict![key]!.meta.volatile
  }
  const value = { agents: { codex: { name: 'Codex', command: 'codex-acp', args: [], env: {} } } }
  expect(schema({ ...value, searchableModelPicker: true })).toEqual({
    ...value,
    searchableModelPicker: true,
    toolApprovalDefault: 'auto',
  })
  expect(Config(value).agents.get()).toEqual(value.agents)
  expect(Config({ ...value, searchableModelPicker: true }).agents.get()).toEqual(value.agents)
  expect(Config(value).toolApprovalDefault.get()).toBe('auto')
  expect(() =>
    Config['~standard'].validate({
      agents: { codex: value.agents.codex, second: { ...value.agents.codex, runtime: 'codex' } },
    }),
  ).toThrow('singleton')
  expect(() =>
    Config({ agents: { codex: value.agents.codex, second: { ...value.agents.codex, runtime: 'codex' } } }),
  ).toThrow('singleton')
})

it('imports once per installed profile and respects an explicit empty Agent map', async () => {
  const { installLegacySettingsImport } = await import('../../../src/host/composition/legacy-settings.ts')
  const { readdir } = await import('node:fs/promises')
  const { vi } = await import('vitest')
  const home = await mkdtemp(join(tmpdir(), 'acp-settings-lifecycle-'))
  const errors = vi.fn()
  let current: Record<string, unknown> = { searchableModelPicker: true }
  let disposed: () => void = () => {}
  const edit = vi.fn(async (_entry, update: (current: Record<string, unknown>) => Record<string, unknown>) => {
    current = update(current)
  })
  const start = (profile: string) =>
    installLegacySettingsImport({
      fiber: { entry: { options: { id: 'dsh-acp-adapter' } } },
      inject: (_keys: string[], setup: (ctx: unknown) => void) =>
        setup({
          effect: (fn: () => () => void) => {
            disposed = fn()
          },
          root: { loader: { await: async () => {} } },
          [Context.root]: { loader: { await: async () => {} } },
          profileContext: { home, dir: profile },
          configEditor: { edit },
          logger: { error: errors },
        }),
    } as never)
  try {
    const legacyText =
      'dsh-acp:\n  agents:\n    codex:\n      name: Codex\n      command: codex-acp\n      env:\n        FAKE_TEST_TOKEN: preserved\n  probeCacheTtlMs: 1234\n  activityJournalRetentionDays: 15\n'
    await writeFile(join(home, 'settings.yaml'), legacyText)
    start('first')
    await vi.waitFor(async () => expect(await readdir(join(home, 'dsh-acp/settings-imports'))).toHaveLength(1))
    expect(current).toEqual({
      searchableModelPicker: true,
      agents: { codex: { name: 'Codex', command: 'codex-acp', args: [], env: { FAKE_TEST_TOKEN: 'preserved' } } },
      probeCacheTtlMs: 1234,
      activityJournalRetentionDays: 15,
    })
    expect(await readFile(join(home, 'settings.yaml'), 'utf8')).toBe(legacyText)
    current = {}
    disposed()
    edit.mockClear()
    start('first')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(edit).not.toHaveBeenCalled()
    current = { agents: {}, unrelated: 'retain', probeCacheTtlMs: 999, activityJournalRetentionDays: 7 }
    disposed()
    start('second')
    await vi.waitFor(async () => expect(await readdir(join(home, 'dsh-acp/settings-imports'))).toHaveLength(2))
    expect(current).toEqual({
      agents: {},
      unrelated: 'retain',
      probeCacheTtlMs: 999,
      activityJournalRetentionDays: 7,
    })
    expect(errors).not.toHaveBeenCalled()
  } finally {
    disposed()
    await rm(home, { recursive: true, force: true })
  }
})
