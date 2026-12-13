import type { Context } from '@deepseek-ai/cordis'
import { installModelSelection, type Agent } from '@deepseek-ai/dsh-agent'
import type { AcpSidecar } from '../../persistence/sidecar.ts'
import { modeIntentBindingKey } from '../../persistence/sidecar.ts'
import type { AcpProfileAdapter } from '../composition/profile-adapter.ts'
import { normalizeAcpConfigOptionKey } from '../../contract/config-options.ts'
import { readMemberRequestModel } from './member-model-facts.ts'
import { legacyTeams } from './legacy-team.ts'
import { installTeamMemberModelFacts } from './member-model-tools.ts'

export interface MemberModelDependencies {
  sidecar: AcpSidecar
  adapterFor(provider: string): AcpProfileAdapter | undefined
}

/** Binding-scoped preference survives native cold continuation's fixed constructor model. */
export function createMemberModels(ctx: Context, { sidecar, adapterFor }: MemberModelDependencies) {
  const llm = ctx.get('llm')
  if (llm === undefined) throw new Error('ACP_TEAM_MODELS_UNAVAILABLE')
  const selectionFor = async (id: string, provider: string) => {
    const binding = await sidecar.readLatestBinding(id as never)
    const saved = await sidecar.readMemberModelSelection(id as never)
    return binding?.status === 'ok' &&
      binding.binding.provider === provider &&
      saved?.bindingKey === modeIntentBindingKey(binding.binding)
      ? saved
      : undefined
  }
  const installed = new WeakSet<Agent>()
  const install = (agent: Agent): void => {
    // 0.2.2 replaced the membership-based Team service with a task board, so
    // `agentTeams.tryMembership` no longer exists. Calling it here threw
    // "ctx.get(...)?.tryMembership is not a function" inside session creation
    // and took the whole session/create RPC down. `legacyTeams` returns
    // undefined on such hosts, which simply means "no roster, nothing to do".
    const membership = legacyTeams(ctx)?.tryMembership(agent)
    const provider = agent.options.provider
    if (
      membership?.role !== 'teammate' ||
      provider === undefined ||
      adapterFor(provider) === undefined ||
      installed.has(agent)
    )
      return
    installed.add(agent)
    ctx.effect(() =>
      agent.ctx.effect(() => {
        // 0.2.2 removed the per-step ModelSelectionRef. Record the binding-scoped
        // preference as a durable selection before the Agent's first step; a
        // step already running keeps its captured route.
        let disposed = false
        void (async () => {
          const saved = await selectionFor(agent.id, provider)
          if (disposed || saved === undefined || agent.status === 'running') return
          agent.model.select({ provider, model: saved.model })
        })()
        const disposeSelection = installModelSelection(agent.ctx)
        return () => {
          disposed = true
          disposeSelection()
        }
      }),
    )
  }
  ctx.on('agent/created', ({ agent }) => {
    install(agent)
    return undefined
  })
  for (const agent of ctx.get('agents', false)?.list() ?? []) install(agent)

  const facts = async (id: string, provider: string) => {
    const child = ctx.get('agents', false)?.get(id as never)
    const adapter = adapterFor(provider)
    const snapshot = await adapter?.agentSessionSnapshot(id).catch(() => undefined)
    const reported = snapshot?.configOptions?.find(
      (option) =>
        normalizeAcpConfigOptionKey(option.id) === 'model' ||
        normalizeAcpConfigOptionKey(option.category ?? '') === 'model',
    )
    const currentModel =
      (await readMemberRequestModel(ctx, id, provider).catch(() => undefined)) ??
      (reported?.type === 'select' ? reported.currentValue : null)
    const selected = await selectionFor(id, provider)
    return {
      currentModel,
      pendingModel: selected !== undefined && selected.model !== currentModel ? selected.model : null,
      writable: snapshot?.modeWritable === true && child?.status !== 'running',
    }
  }
  installTeamMemberModelFacts(ctx, async (id, signal) => {
    const binding = await sidecar.readLatestBinding(id as never)
    if (binding?.status !== 'ok') return undefined
    const adapter = adapterFor(binding.binding.provider)
    if (adapter === undefined) return undefined
    const model = await readMemberRequestModel(ctx, id, binding.binding.provider, signal)
    const current = await sidecar.readLatestBinding(id as never)
    if (
      current?.status !== 'ok' ||
      modeIntentBindingKey(current.binding) !== modeIntentBindingKey(binding.binding) ||
      adapterFor(binding.binding.provider) !== adapter
    )
      return undefined
    return model === undefined ? undefined : { currentModel: model }
  })

  return {
    facts,
    async catalog(provider: string) {
      return (await llm.listModels(provider)).map((model) => ({ id: model.id, name: model.name }))
    },
    async save(id: string, provider: string, model: string, authorize: () => void) {
      const binding = await sidecar.readLatestBinding(id as never)
      if (binding?.status !== 'ok' || binding.binding.provider !== provider) throw new Error('ACP_BINDING_UNAVAILABLE')
      // Catalog and binding reads may yield while a mailbox wakes the member.
      // Recheck at the synchronous SQLite write boundary, not just on entry.
      authorize()
      await sidecar.writeMemberModelSelection(id as never, { bindingKey: modeIntentBindingKey(binding.binding), model })
      // The host projection can advertise next-request intent for a live
      // member. Dormant members receive the same selection through hydration.
      const child = ctx.get('agents', false)?.get(id as never)
      if (child !== undefined && child.status !== 'running')
        child.session.append('model/selection', { provider, model })
    },
  }
}
