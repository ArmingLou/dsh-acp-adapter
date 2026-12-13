import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import type { AcpExecutionView } from '../../contract/external-subagent.ts'
import type { Session, SessionEventMap } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-tool-todo'
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import {
  applySessionFact,
  initialSessionFacts,
  sessionFactsSchema,
  type SessionFacts,
  type SessionLike,
} from '../../domain/session/session-facts.ts'
import { currentModelContextSnapshots } from '../../domain/session/model-context-snapshots.ts'
import { readHostProjection, readProjection } from './projection-read.ts'

const externalRecordView: AcpExecutionView = { externalSubagent: true }
const ordinarySessionView: AcpExecutionView = { externalSubagent: false }

export const acpExecutionProjection = {
  key: 'acpExecution',
  stateVersion: 2,
  stateSchema: sessionFactsSchema,
  init: (_header, inheritedEventCount) => initialSessionFacts(inheritedEventCount),
  apply: applySessionFact,
  wire: {
    viewSchema: z.object({ externalSubagent: z.boolean() }),
    view: (state) => (state.externalSubagent ? externalRecordView : ordinarySessionView),
  },
} satisfies ProjectionDefinition<'acpExecution', SessionFacts>

export function readSessionFacts(ctx: Context, session: Session): SessionFacts {
  const state = readHostProjection<SessionFacts>(ctx, session, 'acpExecution')
  if (state === undefined) throw new Error('ACP execution projection is unavailable')
  return state
}

/**
 * Read whether a turn is still open, tolerating a disposed projection registry.
 *
 * A parent flush accepted before composition teardown can outlive the
 * projection registration: the host may dispose the registry first, while the
 * Session log is still the durable source. Folding the two turn lifecycle
 * events gives the same answer as the projection's `turnOpen` (a turn is open
 * from `turn/start` until the next `turn/end`).
 */
export function readTurnOpen(ctx: Context, session: Session): boolean {
  try {
    return readSessionFacts(ctx, session).turnOpen
  } catch {
    const events = session.snapshotEvents()
    for (let index = events.length - 1; index >= 0; index--) {
      if (events[index]!.type === 'turn/start') return true
      if (events[index]!.type === 'turn/end') return false
    }
    return false
  }
}

/** Accessors always read the host's current cut, including after a policy append. */
export function acpSessionView(ctx: Context, session: Session | undefined): SessionLike | undefined {
  if (session === undefined) return undefined
  return {
    identity: session,
    header: session.header,
    inheritedEventCount: session.inheritedEventCount,
    get workingDirectory() {
      return ctx.get('workingDirectory')?.get(session)
    },
    get seq() {
      return session.seq
    },
    get facts() {
      return readSessionFacts(ctx, session)
    },
    captureRemoteCancelledTurn: (scope) => {
      const registry = ctx.get('agents', false)
      const owner = registry?.get(session.id)
      const matchesScope = () => {
        const facts = readSessionFacts(ctx, session)
        return (
          facts.turnOpen &&
          facts.openSteps.some(
            (step) => step.turn === scope.turn && step.step === scope.step && step.startSeq === scope.startSeq,
          )
        )
      }
      if (owner?.session !== session || owner.status !== 'running' || !matchesScope()) return undefined
      return () => {
        const current = ctx.get('agents', false)?.get(session.id)
        if (current !== owner || current.session !== session || current.status !== 'running' || !matchesScope())
          return false
        current.cancel({ kind: 'hook', reason: 'acp-remote-cancelled' }, { keepInbox: true })
        return true
      }
    },
    currentModelContextSnapshots: () => {
      const agent = ctx.get('agents', false)?.get(session.id)
      const tools = ctx.get('tools', false)
      // 0.2.3-alpha.3 reads the selected root's entries through `getAll()` and
      // throws `ToolRegistryUnavailableError` when the composition has no root
      // registry (headless profiles, teardown, or a host that loads tools later).
      // This is a snapshot probe, not a dispatch: `false` only drops the replayed
      // Skill catalog, it never fails the caller.
      //
      // A native root lists the direct entries, so `skill` is the entry point. A
      // program transport (PTC) deliberately lists only its `run_code` entry while
      // still reaching every included registration from a program, so the absence
      // of `skill` there does not prove the host withdrew it.
      const skillEntryPointAvailable =
        agent !== undefined &&
        (() => {
          try {
            return tools?.getAll(agent).some((entry) => entry.name === 'skill' || entry.name === RUN_CODE_NAME) === true
          } catch {
            return false
          }
        })()
      return currentModelContextSnapshots(session.deriveMessages(), skillEntryPointAvailable)
    },
    get permissions() {
      // 0.2.2 replaced the `permissions` knob projection with the effective
      // preset name; resolve that preset back to its sandbox/approval bundle.
      const state = readProjection(ctx, session, 'permissions')
      if (state === undefined) throw new Error('DSH permission projection is unavailable')
      try {
        const spec = ctx.get('permissionPresets', false)?.resolve(state.currentValue)
        return { sandbox: spec?.sandbox ?? null, approval: spec?.approval ?? null }
      } catch {
        // `custom` and an uncomposed Auto have no fixed bundle.
        return { sandbox: null, approval: null }
      }
    },
    append: (type, data) => session.append(type as keyof SessionEventMap, data as never),
    watchTurnEnd: (listener) =>
      ctx.on('session/event', (owner, event) => {
        if (owner.id === session.id && event.type === 'turn/end') listener()
      }),
    watchWorkingDirectory: (listener) =>
      ctx.on('session/event', (owner, event) => {
        if (owner === session && event.type === 'working-directory/change') listener(event.data.cwd)
      }),
    watchRouteChange: (provider, listener) =>
      ctx.on('agent/request', async ({ agent }, next) => {
        const config = await next()
        if (agent.id === session.id && config.provider !== provider) await listener()
        return config
      }),
    watchSteering: (listener) => {
      let disposed = false
      const check = (): void => {
        if (disposed) return
        const agent = ctx.get('agents')?.get(session.id)
        if (
          agent?.inbox.nextStep.some(
            (message) => message.source.kind === 'user' || message.source.kind === 'user-question-reply',
          )
        )
          listener()
      }
      // Re-read after the mutation's synchronous listeners have run: an edit or
      // removal in the same task must not interrupt an otherwise valid prompt.
      const off = ctx.on('agent/inbox/inserted', ({ agent }) => {
        if (agent.id === session.id) queueMicrotask(check)
      })
      queueMicrotask(check)
      return () => {
        disposed = true
        off()
      }
    },
    publishPlan: (todos) => {
      // tool-todo is optional. Its projection owns current plan state and the native dock.
      if (readProjection(ctx, session, 'todos') === undefined) return
      session.append('todo/write', { todos: [...todos] })
    },
  }
}
