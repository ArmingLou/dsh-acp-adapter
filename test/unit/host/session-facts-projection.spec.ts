import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { SUBAGENT_DESCRIPTOR_VERSION } from '@deepseek-ai/dsh-subagent'
import { EXTERNAL_SUBAGENT_DESCRIPTOR_PROVIDER } from '../../../src/contract/external-subagent.ts'
import {
  acpExecutionProjection,
  acpSessionView,
  readSessionFacts,
} from '../../../src/host/composition/session-facts.ts'
import { sessionFactsSchema } from '../../../src/domain/session/session-facts.ts'
import type { AcpReplayPayloadV1 } from '../../../src/domain/session/acp-replay-payload.ts'
import { MemorySessionData } from '../../support/memory-session-data.ts'
import { createStoredSession, forkStoredSession } from '../../support/session-factory.ts'

const replay = (owner: string, agent = `agent-${owner}`): AcpReplayPayloadV1 => ({
  kind: 'dsh-acp',
  version: 1,
  ownerDshSessionId: owner,
  profileId: 'codex',
  profileGeneration: 2,
  agentSessionId: agent,
  bindingEpoch: 2,
  launchFingerprint: 'fingerprint',
  committedPromptOrdinal: 3,
  committedActivitySeq: 8,
})

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

async function harness(): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionData)
  await ctx.plugin(SessionProjectionRegistry)
  ctx.sessionProjections.register(acpExecutionProjection)
  return ctx
}

function user(text: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

function appendUserStep(session: Session, turn: number, step: number, text: string) {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step })
  return session.append('user/message', user(text), { surfaceOp: 'append' })
}

function appendReplay(
  session: Session,
  turn: number,
  step: number,
  payload: AcpReplayPayloadV1,
  extra: Record<string, unknown> = {},
) {
  const message = createAssistantMessage({
    content: [{ type: 'text', text: 'answer must not enter the projection' }],
    source: {
      provider: 'acp',
      model: 'codex',
      replayState: { response: { ...payload, ...extra } } as never,
    },
  })
  return session.append('assistant/message', { turn, step, message, stream: [] }, { surfaceOp: 'append' })
}

function closeStep(session: Session, turn: number, step: number): void {
  session.append('step/end', { turn, step })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

function acpState(session: Session): ReturnType<typeof sessionFactsSchema.parse> {
  const entry = session.readonlyView().getState('acpExecution')
  if (entry === undefined) throw new Error('missing acpExecution state')
  return sessionFactsSchema.parse(entry.value)
}

describe('ACP execution SessionProjection integration', () => {
  it('publishes only an own external-record descriptor', async () => {
    const ctx = await harness()
    const parent = await createStoredSession(ctx, 'external-record-parent')
    parent.append('subagent/descriptor', {
      version: SUBAGENT_DESCRIPTOR_VERSION,
      mode: 'one-shot',
      provider: EXTERNAL_SUBAGENT_DESCRIPTOR_PROVIDER,
    })
    appendUserStep(parent, 1, 0, 'private task body')
    expect(ctx.sessionProjections.snapshot(parent).values).toEqual({ acpExecution: { externalSubagent: true } })
    const snapshot = ctx.sessionProjections.getProjections(parent)
    expect(snapshot.meta.acpExecution).toMatchObject({ stateVersion: 2, registered: true, error: false })
    expect(snapshot.meta.acpExecution?.seq).toBe(parent.seq - 1)
    const state = acpState(parent)
    expect(state).toMatchObject({ externalSubagent: true })
    expect(JSON.stringify(snapshot)).not.toContain('private task body')
    expect(JSON.stringify(state)).not.toContain('private task body')

    const fork = await forkStoredSession(ctx, parent, 'external-record-fork')
    expect(ctx.sessionProjections.snapshot(fork).values).toEqual({ acpExecution: { externalSubagent: false } })
    fork.append('subagent/descriptor', {
      version: SUBAGENT_DESCRIPTOR_VERSION,
      mode: 'one-shot',
      provider: EXTERNAL_SUBAGENT_DESCRIPTOR_PROVIDER,
    })
    expect(ctx.sessionProjections.snapshot(fork).values).toEqual({ acpExecution: { externalSubagent: true } })
    fork.append('subagent/descriptor', { version: SUBAGENT_DESCRIPTOR_VERSION, mode: 'one-shot', provider: 'native' })
    expect(ctx.sessionProjections.snapshot(fork).values).toEqual({ acpExecution: { externalSubagent: false } })
  })

  it.each([
    { version: SUBAGENT_DESCRIPTOR_VERSION, mode: 'one-shot', provider: 'native' },
    { version: SUBAGENT_DESCRIPTOR_VERSION + 1, mode: 'one-shot', provider: EXTERNAL_SUBAGENT_DESCRIPTOR_PROVIDER },
    {
      version: SUBAGENT_DESCRIPTOR_VERSION,
      mode: 'continuable',
      provider: EXTERNAL_SUBAGENT_DESCRIPTOR_PROVIDER,
      label: 'native continuation',
    },
  ] as const)('does not replace native or unsupported descriptor copy: %j', async (descriptor) => {
    const ctx = await harness()
    const session = await createStoredSession(ctx, 'non-external-record')
    session.append('subagent/descriptor', descriptor)
    expect(ctx.sessionProjections.snapshot(session).values).toEqual({ acpExecution: { externalSubagent: false } })
  })

  it('reads the live directory service without rewriting or falling back to the project header', async () => {
    const ctx = await harness()
    const session = await createStoredSession(ctx, 'facts-directory', { cwd: '/project-origin' })
    const view = acpSessionView(ctx, session)!
    expect(view.workingDirectory).toBeUndefined()
    let directory = '/effective-work'
    const get = vi.fn(() => directory)
    ctx.provide('workingDirectory', { get } as never)
    expect(view.workingDirectory).toBe('/effective-work')
    directory = '/changed-work'
    expect(view.workingDirectory).toBe('/changed-work')
    expect(get).toHaveBeenLastCalledWith(session)
    expect(view.header?.cwd).toBe('/project-origin')
  })

  it('rejects forking an empty native SessionStore session', async () => {
    const ctx = await harness()
    const parent = await createStoredSession(ctx, 'empty-fork-source')
    await expect(forkStoredSession(ctx, parent, 'empty-fork-child')).rejects.toMatchObject({
      code: 'INVALID_BOUNDARY',
    })
  })

  it('tracks live append facts without retaining message content', async () => {
    const ctx = await harness()
    const session = await createStoredSession(ctx, 'facts-live')
    expect(acpSessionView(ctx, session)?.identity).toBe(session)

    const first = appendUserStep(session, 1, 0, 'first input')
    let facts = readSessionFacts(ctx, session)
    expect(facts).toMatchObject({
      turnOpen: true,
      turnSeen: true,
      hasSemanticHistory: true,
      priorSemanticHistory: false,
      openSteps: [{ turn: 1, step: 0, startSeq: first.seq - 1, messageIds: [first.data.id] }],
    })
    expect(JSON.stringify(facts)).not.toContain('first input')

    closeStep(session, 1, 0)
    session.append('turn/start', { turn: 2 })
    facts = readSessionFacts(ctx, session)
    expect(facts.turnOpen).toBe(true)
    expect(facts.priorSemanticHistory).toBe(true)
    expect(facts.openSteps).toEqual([])
  })

  it('projects current DSH snapshots from the effective surface without older history', async () => {
    const ctx = await harness()
    const session = await createStoredSession(ctx, 'facts-model-context')
    const add = (kind: string, text: string) => {
      const message = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind, ...(kind === 'skill-catalog' ? { form: 'catalog', entries: [] } : {}) } as never,
      })
      session.append('user/message', message, { surfaceOp: 'append' })
    }
    add('skill-catalog', 'Old catalog')
    add('user', 'Earlier native request')
    add('skill-catalog', 'No skills are currently available through the `skill` tool.')
    add('runtime-context', 'Mode: read-only.')

    // This harness has no current Agent/tool entry point, so a retained catalog
    // cannot be treated as current even though it remains on the session surface.
    expect(acpSessionView(ctx, session)?.currentModelContextSnapshots?.()).toEqual([
      expect.objectContaining({ source: 'runtime-context', text: 'Mode: read-only.' }),
    ])
  })

  it('watches only live user and pending-question replies in nextStep', async () => {
    const ctx = await harness()
    const session = await createStoredSession(ctx, 'facts-steering-sources')
    const inbox: { nextStep: UserMessage[]; nextTurn: UserMessage[] } = { nextStep: [], nextTurn: [] }
    const agent = { id: session.id, session, inbox }
    ctx.provide('agents', { get: (id: string) => (id === agent.id ? agent : undefined) } as never)
    const listener = vi.fn()
    const stop = acpSessionView(ctx, session)?.watchSteering?.(listener)

    const schedule = createUserMessage({
      content: [{ type: 'text', text: 'scheduled reminder' }],
      source: { kind: 'schedule' } as never,
    })
    agent.inbox.nextStep.push(schedule)
    ctx.emit('agent/inbox/inserted', { agent, message: schedule } as never)
    await Promise.resolve()
    expect(listener).not.toHaveBeenCalled()

    agent.inbox.nextStep.splice(0)
    const userReply = createUserMessage({
      content: [{ type: 'text', text: 'ordinary reply' }],
      source: { kind: 'user' },
    })
    agent.inbox.nextStep.push(userReply)
    ctx.emit('agent/inbox/inserted', { agent, message: userReply } as never)
    agent.inbox.nextStep.splice(0)
    await Promise.resolve()
    expect(listener).not.toHaveBeenCalled()

    agent.inbox.nextStep.push(userReply)
    ctx.emit('agent/inbox/inserted', { agent, message: userReply } as never)
    await Promise.resolve()
    expect(listener).toHaveBeenCalledOnce()

    listener.mockClear()
    agent.inbox.nextStep.splice(0)
    const lateReply = createUserMessage({
      content: [{ type: 'text', text: 'answer_to_pending_question' }],
      source: { kind: 'user-question-reply', callId: ToolCallId('same-call-id'), outcome: 'answered' },
    })
    agent.inbox.nextTurn.push(lateReply)
    ctx.emit('agent/inbox/inserted', { agent, message: lateReply } as never)
    await Promise.resolve()
    expect(listener).not.toHaveBeenCalled()

    agent.inbox.nextTurn.splice(0)
    agent.inbox.nextStep.push(lateReply)
    ctx.emit('agent/inbox/inserted', { agent, message: lateReply } as never)
    await Promise.resolve()
    expect(listener).toHaveBeenCalledOnce()

    listener.mockClear()
    stop?.()
    ctx.emit('agent/inbox/inserted', { agent, message: lateReply } as never)
    await Promise.resolve()
    expect(listener).not.toHaveBeenCalled()
  })

  it('folds an incrementally advanced session to the same state as a fresh fold from seq zero', async () => {
    const ctx = await harness()
    const live = await createStoredSession(ctx, 'facts-cold-live')
    appendUserStep(live, 1, 0, 'first')
    closeStep(live, 1, 0)
    const before = ctx.sessionProjections.getProjections(live)
    const beforeSeq = before.meta.acpExecution?.seq
    if (beforeSeq === undefined) throw new Error('missing acpExecution state')

    appendUserStep(live, 2, 0, 'second')
    const advanced = ctx.sessionProjections.getProjections(live)
    expect(advanced.asOfSeq).toBe(live.seq - 1)
    expect(advanced.meta.acpExecution?.seq).toBe(live.seq - 1)
    expect(advanced.meta.acpExecution?.seq).toBeGreaterThan(beforeSeq)
    expect(advanced.values).toEqual({ acpExecution: { externalSubagent: false } })
    expect(acpState(live)).toEqual(readSessionFacts(ctx, live))

    const fresh = await createStoredSession(ctx, 'facts-cold-fresh')
    appendUserStep(fresh, 1, 0, 'first')
    closeStep(fresh, 1, 0)
    appendUserStep(fresh, 2, 0, 'second')
    expect(ctx.sessionProjections.getProjections(fresh)).toEqual(advanced)
    expect(acpState(fresh)).toMatchObject({
      turnOpen: acpState(live).turnOpen,
      externalSubagent: false,
    })
  })

  it('keeps fork replay markers to the inherited prefix and admits only child step ids', async () => {
    const ctx = await harness()
    const parent = await createStoredSession(ctx, 'facts-parent')
    const parentUser = appendUserStep(parent, 1, 0, 'parent input')
    appendReplay(parent, 1, 0, replay('facts-parent'))
    closeStep(parent, 1, 0)
    const inheritedCount = parent.seq
    const child = await forkStoredSession(ctx, parent, 'facts-child')

    expect(child.inheritedEventCount).toBe(inheritedCount)
    expect(readSessionFacts(ctx, child).inheritedRemaining).toBe(0)
    expect(readSessionFacts(ctx, child).forkReplay).toEqual(replay('facts-parent'))

    const childUser = appendUserStep(child, 2, 0, 'child input')
    appendReplay(child, 2, 0, replay('facts-child'), { content: 'must not be persisted in facts' })
    let facts = readSessionFacts(ctx, child)
    expect(facts.forkReplay).toEqual(replay('facts-parent'))
    expect(facts.openSteps.at(-1)?.messageIds).toEqual([childUser.data.id])
    expect(facts.openSteps.at(-1)?.messageIds).not.toContain(parentUser.data.id)
    expect(JSON.stringify(facts)).not.toContain('parent input')
    expect(JSON.stringify(facts)).not.toContain('child input')
    expect(JSON.stringify(facts)).not.toContain('must not be persisted')
  })

  it('folds a truncated log from seq zero instead of trusting a stored watermark', async () => {
    const ctx = await harness()
    const session = await createStoredSession(ctx, 'facts-truncate')
    appendUserStep(session, 1, 0, 'input')
    const snapshot = ctx.sessionProjections.getProjections(session)
    expect(snapshot.asOfSeq).toBe(session.seq - 1)
    expect(snapshot.meta.acpExecution?.seq).toBe(session.seq - 1)
    const state = acpState(session)
    expect(state.openSteps).toHaveLength(1)
    expect(state.turnOpen).toBe(true)
  })

  it('uses only the compact replay marker shape in checkpoint state', async () => {
    const ctx = await harness()
    const parent = await createStoredSession(ctx, 'facts-schema-parent')
    appendUserStep(parent, 1, 0, 'input')
    appendReplay(parent, 1, 0, replay('facts-schema-parent'), { content: [{ type: 'text', text: 'full response' }] })
    closeStep(parent, 1, 0)
    const session = await forkStoredSession(ctx, parent, 'facts-schema-child')

    const facts = readSessionFacts(ctx, session)
    expect(Object.keys(facts.forkReplay ?? {}).sort()).toEqual(Object.keys(replay('facts-schema')).sort())
    expect(facts.forkReplay).toEqual(replay('facts-schema-parent'))
    expect(JSON.stringify(acpState(session))).not.toContain('full response')
    expect(JSON.stringify(ctx.sessionProjections.getProjections(session))).not.toContain('full response')
  })
})
