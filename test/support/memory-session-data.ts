import { Context } from '@deepseek-ai/cordis'
import { checkSessionLog, type SessionHeader } from '@deepseek-ai/dsh-session'
import {
  ArraySessionData,
  SessionDataService,
  type SessionData,
  type SessionDataCreateOptions,
} from '@deepseek-ai/dsh-session-data'

/**
 * Minimal in-memory `sessionData` service for tests that exercise the alpha.4
 * store lifecycle (ctx.sessionData.create → ctx.sessions.prepare → flush →
 * enter → announce). Official helpers are not published, so this is local.
 */
export class MemorySessionData extends SessionDataService {
  protected override async createData(
    header: SessionHeader,
    options: SessionDataCreateOptions,
  ): Promise<SessionData> {
    return new ArraySessionData(
      checkSessionLog(header.id, header, options.seed, options.inheritedEventCount, 'detached'),
      this,
    )
  }

  override async open(): Promise<never> {
    throw new Error('MemorySessionData cannot open stored data')
  }
}

let detachedService: SessionDataService | undefined

/**
 * `sessionData` binding for synthetic detached sessions built straight from an
 * event array. The session never persists and never owns state cells, so a
 * single shared service is enough to satisfy the data/log binding.
 */
export function detachedSessionData(): SessionDataService {
  detachedService ??= new MemorySessionData(new Context())
  return detachedService
}
