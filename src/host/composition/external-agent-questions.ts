import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '../../contract/external-subagent.ts'
import type { AcpNativeUserQuestionService, AcpPermissionQuestionService } from '../../domain/policy/elicitation.ts'
import { legacyTeams } from '../teams/legacy-team.ts'

type QuestionRequest = Parameters<AcpNativeUserQuestionService['ask']>[0]

class ExternalPermissionQuestionError extends Error {
  constructor(readonly code: 'ASK_ABORTED' | 'CALLER_NOT_LIVE' | 'DELEGATED_CALLER') {
    super(`ACP permission presentation unavailable: ${code}`)
    this.name = 'ExternalPermissionQuestionError'
  }
}

function sourceText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim()
}

function shortSessionId(id: string, ids: readonly string[]): string {
  let length = Math.min(8, id.length)
  while (length < id.length && ids.some((other) => other !== id && other.startsWith(id.slice(0, length)))) length++
  return id.slice(0, length)
}

/**
 * Present an external ACP permission on its live runtime root. The root owns
 * only this native question; the caller retains the child ACP request and its
 * exact option/value mapping and audit. Ordinary child questions never use it.
 *
 * The pinned Gateway sends scoped waterfalls only to owner Peers (which can
 * access every Session), and rejects non-owner replies. No request payload is
 * broadcast as a notification or exposed through a new approval endpoint.
 */
export function externalAgentPermissionQuestions(
  ctx: Context,
  getAgent: () => Agent | undefined,
  native: AcpNativeUserQuestionService,
  locale?: string,
): AcpPermissionQuestionService {
  return {
    async ask(request: QuestionRequest, onPresentation) {
      const agents = ctx.get('agents', false)
      const child = getAgent()
      if (agents === undefined || child === undefined || request.agent !== child || agents.get(child.id) !== child)
        throw new ExternalPermissionQuestionError('CALLER_NOT_LIVE')
      if (request.signal?.aborted) throw new ExternalPermissionQuestionError('ASK_ABORTED')
      const subagents = ctx.get('subagents', false)
      if (subagents === undefined) throw new ExternalPermissionQuestionError('DELEGATED_CALLER')
      // 0.2.2 removed AgentRegistry.roots/isOwnedBy; the subagent service owns
      // the live runtime tree, and its parent catalogs are the durable proof of
      // each edge. A root asks its own native question.
      const root = (() => {
        try {
          return subagents.rootOf(child)
        } catch {
          throw new ExternalPermissionQuestionError('DELEGATED_CALLER')
        }
      })()
      if (root === child) return native.ask(request)

      const projections = ctx.get('sessionProjections', false)
      if (projections === undefined) throw new ExternalPermissionQuestionError('DELEGATED_CALLER')
      const zh = locale?.toLowerCase().startsWith('zh') === true
      const parentOfId = new Map<string, string>(
        (await subagents.listDescendants(root.id)).map((entry) => [String(entry.id), String(entry.parentId)]),
      )
      const chain: Agent[] = []
      const seen = new Set<string>()
      for (let cursor: string | undefined = String(child.id); cursor !== undefined; cursor = parentOfId.get(cursor)) {
        if (seen.has(cursor)) throw new ExternalPermissionQuestionError('DELEGATED_CALLER')
        seen.add(cursor)
        const agent = agents.get(cursor as never)
        if (agent === undefined) throw new ExternalPermissionQuestionError('DELEGATED_CALLER')
        chain.unshift(agent)
        if (cursor === String(root.id)) break
      }
      if (chain[0] !== root) throw new ExternalPermissionQuestionError('DELEGATED_CALLER')

      const path = chain.slice(1).map((agent) => {
        if (agent.session.header.origin !== 'subagent') throw new ExternalPermissionQuestionError('DELEGATED_CALLER')
        const view = projections.snapshot(agent.session, ['subagent', 'acpExecution']).values
        const identity = view.subagent
        if (identity == null || !agent.session.isOwnSeq(identity.seq) || view.acpExecution?.externalSubagent === true)
          throw new ExternalPermissionQuestionError('DELEGATED_CALLER')
        const membership = legacyTeams(ctx)?.tryMembership(agent)
        return {
          agent,
          name:
            sourceText(membership?.role === 'teammate' ? membership.name : (identity.label ?? '')) ||
            (zh ? '子 Agent' : 'Subagent'),
        }
      })
      // Ownership can move while the human reads the question; the subagent
      // service is the live authority, so re-read it instead of trusting the
      // chain captured when the ask began.
      const current = () => {
        try {
          if (subagents.rootOf(child) !== root) return false
        } catch {
          return false
        }
        return (
          getAgent() === child &&
          child.status === 'running' &&
          agents.get(root.id) === root &&
          chain.every((agent, index) => {
            if (agents.get(agent.id) !== agent) return false
            if (index === 0) return true
            return parentOfId.get(String(agent.id)) === String(chain[index - 1]!.id)
          })
        )
      }
      if (!current()) throw new ExternalPermissionQuestionError('ASK_ABORTED')

      const lifetime = new AbortController()
      const signal = request.signal === undefined ? lifetime.signal : AbortSignal.any([request.signal, lifetime.signal])
      const finished = Promise.withResolvers<void>()
      const cancelled = Promise.withResolvers<null>()
      const abort = () => cancelled.resolve(null)
      const releases: (() => unknown)[] = []
      signal.addEventListener('abort', abort, { once: true })
      try {
        // Keep no pending approval registry. These effects own only the link
        // between one live ACP request and the native question's lifetime.
        for (const owner of new Set([ctx, ...chain.map((agent) => agent.ctx)])) {
          releases.push(
            owner.effect(
              () => async () => {
                lifetime.abort()
                await finished.promise
              },
              'dsh-acp: delegated permission presentation',
            ),
          )
        }
        releases.push(
          ctx.on(
            'agent/disposed',
            ({ agent }) => {
              if (chain.includes(agent)) lifetime.abort()
            },
            { global: true },
          ),
        )
        if (signal.aborted || !current()) throw new ExternalPermissionQuestionError('ASK_ABORTED')

        const liveIds = agents.list().map((agent) => agent.id)
        const names = path.map((entry) => `${entry.name} · ${shortSessionId(entry.agent.id, liveIds)}`).join(' → ')
        const source = path.map((entry) => `${entry.name} (${entry.agent.id})`).join(' → ')
        let delimiterLength = 1
        for (const match of source.matchAll(/`+/g)) delimiterLength = Math.max(delimiterLength, match[0].length + 1)
        const delimiter = '`'.repeat(delimiterLength)
        const detail = `${zh ? '来源子会话' : 'Source child session'}: ${delimiter} ${source} ${delimiter}`
        onPresentation?.({ rootSessionId: root.id, path: path.map((entry) => entry.agent.id) })
        const question = native.ask({
          agent: root,
          questions: request.questions.map((item) => ({
            ...item,
            ...(item.header === undefined
              ? { question: `${zh ? '子会话授权' : 'Child permission'}: ${names}\n${item.question}` }
              : { header: `${zh ? '子会话授权' : 'Child permission'}: ${names}` }),
            detail: item.detail === undefined ? detail : `${detail}\n\n${item.detail}`,
          })),
          signal,
        })
        const answer = await Promise.race([question, cancelled.promise])
        if (answer === null || signal.aborted || !current()) throw new ExternalPermissionQuestionError('ASK_ABORTED')
        return answer
      } finally {
        finished.resolve()
        signal.removeEventListener('abort', abort)
        await Promise.allSettled(releases.map((release) => release()))
      }
    },
  }
}
