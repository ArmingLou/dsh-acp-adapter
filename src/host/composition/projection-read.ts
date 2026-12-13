/**
 * Typed projection reads for DSH 0.2.2.
 *
 * 0.2.2 removed the typed registry-level `stateOf` (it now returns `unknown`)
 * and the `SessionProjectionStateMap` augmentation. Client-visible values are
 * read through `snapshot`, whose `values` stay typed by `SessionProjectionMap`
 * augmentation; host-only unit state has no public typed reader and is read
 * through the deprecated `stateOf` with the caller's own state type.
 *
 * @module dsh-acp-adapter/projection-read
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ModelSelectionProjection } from '@deepseek-ai/dsh-agent'
import type { SessionProjectionMap } from '@deepseek-ai/dsh-session-projection'

/**
 * Read one client-visible projection value for a Session.
 * @param ctx - host context carrying the projection registry.
 * @param session - Session whose committed events are folded.
 * @param key - registered client-visible projection key.
 * @returns the current wire value, or undefined when the unit is not registered.
 */
export function readProjection<K extends keyof SessionProjectionMap>(
  ctx: Context,
  session: Session,
  key: K,
): SessionProjectionMap[K] | undefined {
  const registry = ctx.get('sessionProjections', false)
  if (registry === undefined) return undefined
  return registry.snapshot(session, [key]).values[key]
}

/**
 * Read one host-only projection unit's internal state.
 *
 * Host-only units are deliberately absent from client snapshots, and 0.2.2 has
 * no public typed reader for another owner's unit. The deprecated registry
 * read is the only remaining host-side path; it is wrapped here so callers
 * keep an exact state type.
 * @param ctx - host context carrying the projection registry.
 * @param session - Session whose committed events are folded.
 * @param key - registered host-only projection key.
 * @returns the current state, or undefined when the unit is not registered.
 */
export function readHostProjection<S>(ctx: Context, session: Session, key: string): S | undefined {
  const registry = ctx.get('sessionProjections', false)
  if (registry === undefined) return undefined
  return registry.stateOf(session, key) as S | undefined
}

/**
 * Read a Session's recorded model selection.
 * @param ctx - host context carrying the projection registry.
 * @param session - Session whose committed events are folded.
 * @returns last-request and next-step selections, or undefined without the unit.
 */
export function readModelSelection(ctx: Context, session: Session): ModelSelectionProjection | undefined {
  return readProjection(ctx, session, 'modelSelection')
}
