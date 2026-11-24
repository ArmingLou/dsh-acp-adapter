/** Bridge the old single-call test seam onto the host's batch-only ToolsService.execute. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolBatchInput, ToolBatchResult, ToolExecutionResult } from '@deepseek-ai/dsh-tools'

export interface SingleToolCall {
  readonly callId: string
  readonly name: string
  readonly arguments?: unknown
  readonly agent?: Agent
  readonly signal: AbortSignal
}

/**
 * Dispatch exactly one model-requested call and return its settled outcome.
 * The adapter executes one call at a time, so a one-call batch is the faithful
 * shape for unit fixtures while still exercising the real batch scheduler.
 * @param tools - host tool registry whose `execute` accepts a raw call batch.
 * @param call - the single call to dispatch.
 * @returns the settled canonical result for that call.
 */
export async function executeSingleToolCall(
  tools: Pick<{ execute(input: ToolBatchInput): Promise<ToolBatchResult> }, 'execute'>,
  call: SingleToolCall,
): Promise<ToolExecutionResult> {
  const settled = await tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: call.callId as ToolCallId,
        name: call.name,
        arguments: JSON.stringify(call.arguments ?? {}),
      },
    ],
    ...(call.agent === undefined ? {} : { agent: call.agent }),
    signal: call.signal,
  })
  const result = settled.results[0]?.result
  if (result === undefined) throw new Error(`TOOL_BATCH_EMPTY: ${call.name}`)
  return result
}
