import type { Context } from '@deepseek-ai/cordis'
import {
  checkSessionLog,
  SessionId,
  SessionLogOffset,
  SessionSeq,
  type SessionEvent,
  type SessionHeader,
  type SessionHeaderMeta,
} from '@deepseek-ai/dsh-session'
import {
  ArraySessionData,
  buildForkCreation,
  type SessionData,
  type SessionDataService,
} from '@deepseek-ai/dsh-session-data'
import { Session, SessionStore } from '@deepseek-ai/dsh-session-store'
import { detachedSessionData } from './memory-session-data.ts'

/**
 * The `sessions` context member is typed with the store *interface* from
 * `@deepseek-ai/dsh-session`; `prepare` lives on the class from
 * `@deepseek-ai/dsh-session-store`, which implements that interface.
 */
function sessionStore(ctx: Context): SessionStore {
  return ctx.sessions as SessionStore
}

/**
 * Detached session outside the store; equivalent of the old `Session.create(id, seed?, header?)`.
 * Pass the context's `sessionData` when the session's projections are read: state cells live on
 * the service the data binds, so only a service that registered the projections can fold them.
 */
export function detachedSession(
  id: string,
  seed: readonly SessionEvent[] = [],
  header?: SessionHeader,
  sessionData: SessionDataService = detachedSessionData(),
): Session {
  return Session.fromData(
    new ArraySessionData(
      checkSessionLog(SessionId(id), header, seed, SessionLogOffset(0), 'snapshot'),
      sessionData,
    ),
    { mode: 'create' },
  )
}

/** Detached restored session; equivalent of the old `Session.fromRestore(...)`. */
export function restoredSession(
  id: string,
  events: readonly SessionEvent[],
  header: SessionHeader,
  inheritedEventCount: SessionLogOffset = SessionLogOffset(0),
  eventState: 'detached' | 'shared-frozen' = 'detached',
  sessionData: SessionDataService = detachedSessionData(),
): Session {
  return Session.fromData(
    new ArraySessionData(
      checkSessionLog(SessionId(id), header, events, inheritedEventCount, eventState),
      sessionData,
    ),
    { mode: 'restore' },
  )
}

/** Store-owned live session: data → prepare → flush → enter → announce. */
export async function createStoredSession(
  ctx: Context,
  id: string,
  meta?: SessionHeaderMeta,
): Promise<Session> {
  const data = await ctx.sessionData.create(SessionId(id), meta)
  return publishStoredSession(ctx, data)
}

/** Fork a live session through the store; `at` defaults to the last existing event. */
export async function forkStoredSession(
  ctx: Context,
  source: Session,
  childId: string,
  at: SessionSeq = SessionSeq(Math.max(source.seq - 1, 0)),
): Promise<Session> {
  const { header, options } = buildForkCreation(source.readonlyView(), SessionId(childId), { at })
  const data = await ctx.sessionData.create(header, options)
  return publishStoredSession(ctx, data)
}

/** prepare → flush → enter → announce over caller-created data. */
export async function publishStoredSession(ctx: Context, data: SessionData): Promise<Session> {
  const session = sessionStore(ctx).prepare(data, { mode: 'create' })
  await data.flush()
  sessionStore(ctx).enter(session)
  sessionStore(ctx).announce(session)
  return session
}

/** Store-owned session via fresh data; caller keeps ownership of enter/announce. */
export async function prepareSessionData(
  ctx: Context,
  id: string,
  meta?: SessionHeaderMeta,
): Promise<Session> {
  const data = await ctx.sessionData.create(SessionId(id), meta)
  const session = sessionStore(ctx).prepare(data, { mode: 'create' })
  await data.flush()
  return session
}
