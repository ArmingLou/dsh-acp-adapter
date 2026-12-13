/**
 * Compatibility seam for the pre-0.2.2 Agent Team roster.
 *
 * DSH 0.2.2 replaced the membership-based Agent Team (`tryMembership` /
 * `listMembers` / Lead+teammate roster) with a task board over ordinary named
 * subagents. The host ships no roster equivalent, so the ACP adapter keeps its
 * roster integrations available only when the host still exposes them and
 * degrades to "no team roster" on newer hosts.
 *
 * @module dsh-acp-adapter/teams/legacy-team
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'

/** One caller's legacy Team membership as the old host reported it. */
export interface LegacyTeamMembership {
  readonly id: string
  readonly root: Agent
  readonly role: 'lead' | 'teammate'
  readonly name: string
}

/** One legacy roster row as the old host reported it. */
export interface LegacyTeamMemberView {
  readonly id: string
  readonly name: string
  readonly role: 'lead' | 'teammate'
  readonly status: 'running' | 'inactive' | 'provisioning' | 'failed'
  readonly description?: string
}

/** The legacy membership API still exposed by hosts before 0.2.2. */
export interface LegacyTeamService {
  tryMembership(agent: Agent): LegacyTeamMembership | undefined
  listMembers(agent: Agent): LegacyTeamMemberView[]
}

/**
 * Read the legacy Team roster capability from the host, if it exists.
 * @param ctx - host context whose `agentTeams` service is probed.
 * @returns the legacy roster, or undefined on a task-board-only host.
 */
export function legacyTeams(ctx: Context): LegacyTeamService | undefined {
  const teams = ctx.get('agentTeams', false) as Partial<LegacyTeamService> | undefined
  if (teams === undefined) return undefined
  return typeof teams.tryMembership === 'function' && typeof teams.listMembers === 'function'
    ? (teams as LegacyTeamService)
    : undefined
}
