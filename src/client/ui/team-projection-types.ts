/**
 * Dormant legacy Agent Team projection vocabulary.
 *
 * DSH 0.2.2 removed `@deepseek-ai/dsh-experimental-agent-team` and its client
 * projection in favor of a task board over ordinary named subagents. The ACP
 * adapter keeps its membership-based Team controls compiled against these
 * local structural types; the panel only mounts when a host still publishes
 * the legacy `agent-team` header slot, so 0.2.2 renders nothing.
 *
 * @module dsh-acp-adapter/client/team-projection-types
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Legacy durable phase of one roster member. */
export type TeamMemberPhase = 'provisioning' | 'active' | 'inactive' | 'failed'

/** Legacy roster row published by the shared Session projection. */
export interface TeamMemberProjection {
  readonly id: SessionId
  readonly name: string
  readonly role: 'lead' | 'teammate'
  readonly phase: TeamMemberPhase
  readonly error?: string
}

/** Legacy whole-value Team projection; `tasks` is retained for shape parity. */
export interface TeamProjection {
  readonly members: readonly TeamMemberProjection[]
  readonly tasks?: readonly unknown[]
  readonly failure?: string
}
