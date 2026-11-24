/**
 * Test-owned tool executors for the host's executor seam.
 *
 * DSH 0.2.2 split tool execution out of `ToolsService`: the registry dispatches
 * to an executor mounted with `tools.setExecutor()`. Production DSH mounts the
 * published native/PTC executor packages; this repository does not depend on
 * both, so unit fixtures mount a minimal executor over the same public
 * `@deepseek-ai/dsh-tools/pipeline` seam. The native executor below mirrors the
 * published `NativeToolExecutor` exactly; the PTC fixture covers only the
 * `run_code` transport shape the tests exercise (the program itself is always
 * interpreted by the test's fake `PtcRuntime`).
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { PtcJsonValue } from '@deepseek-ai/dsh-ptc-runtime'
import type {} from '@deepseek-ai/dsh-ptc-runtime'
import ToolRuntime, {
  RUN_CODE_NAME,
  ToolNotFoundError,
  defineTool,
  projectToolSchema,
  type ToolBatchInput,
  type ToolBatchResult,
  type ToolDefinition,
  type ToolExecutionResult,
  type ToolExecutor,
  type ToolModelInput,
  type ToolPromptSection,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline, executeToolBatch } from '@deepseek-ai/dsh-tools/pipeline'

/** Executes visible capabilities directly, mirroring the published native executor. */
class FixtureNativeToolExecutor implements ToolExecutor {
  private readonly pipeline: ToolExecutionPipeline

  constructor(ctx: Context) {
    this.pipeline = new ToolExecutionPipeline(ctx)
  }

  describe(tools: readonly ToolDefinition[]): ToolModelInput {
    return { schemas: tools.map((definition) => projectToolSchema(definition, false)) }
  }

  execute(input: ToolBatchInput): Promise<ToolBatchResult> {
    return executeToolBatch(input, this.pipeline, () => 10)
  }
}

/** The single direct transport of the PTC executor fixture. */
const ptcOnlyInstruction = `\`${RUN_CODE_NAME}\` is the only tool you can call directly; reach every other tool from inside the program.`

/**
 * Run programs through the test's `ctx.ptcRuntime` while nested calls keep the
 * registry's guards, post-execute policy and cancellation.
 */
class FixturePtcExecutor implements ToolExecutor {
  readonly sections: readonly ToolPromptSection[]
  private readonly pipeline: ToolExecutionPipeline
  private readonly runCode: ToolDefinition

  constructor(private readonly ctx: Context) {
    this.pipeline = new ToolExecutionPipeline(ctx, {
      get: (name, scope, toolSet) =>
        name === RUN_CODE_NAME ? this.runCode : this.ctx.tools.executable(name, scope, toolSet),
      reject: (name, nested) =>
        nested || name === RUN_CODE_NAME
          ? undefined
          : new ToolNotFoundError(
              name,
              `only \`${RUN_CODE_NAME}\` is callable directly — call \`${name}\` from inside a \`${RUN_CODE_NAME}\` program instead`,
            ),
    })
    this.sections = [
      {
        name: 'tools:ptc-only',
        order: ctx.systemPrompt.getSectionOrder('PTC_ONLY'),
        text: ptcOnlyInstruction,
        interpolate: false,
      },
      {
        name: 'tools:sdk',
        order: ctx.systemPrompt.getSectionOrder('TOOLS_SDK'),
        text: (tools) =>
          `declare const tools: { ${tools.map((tool) => `${JSON.stringify(tool.name)}: (args: unknown) => Promise<unknown>`).join('; ')} }`,
        interpolate: false,
      },
    ]
    this.runCode = defineTool({
      name: RUN_CODE_NAME,
      description: 'Execute a TypeScript program with the visible tools as bindings.',
      parameters: {
        code: { type: 'string', required: true },
        description: { type: 'string', required: true },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { logs: { type: 'array', required: true, items: { type: 'string' } } },
        },
        render: (_args, value) => [
          { type: 'text', text: value.logs.join('') || `(${RUN_CODE_NAME} completed with no output)` },
        ],
      },
      execute: async (args, exec) => {
        const runtime = this.ctx.get('ptcRuntime')
        if (runtime === undefined) throw new Error('PTC runtime is not available')
        const functions: Record<string, (raw?: unknown) => Promise<PtcJsonValue>> = {}
        for (const definition of this.ctx.tools.definitions(exec.agent, exec.toolSet)) {
          if (definition.name === RUN_CODE_NAME) continue
          functions[definition.name] = async (raw?: unknown) => {
            const result = await this.dispatchNested(exec, definition, raw)
            for (const context of result.additionalContexts ?? []) exec.deferContext(context)
            if (result.isError) throw new Error(result.error.message)
            return result.value as PtcJsonValue
          }
        }
        const result = await runtime.run(
          runtime.resolve({
            program: args.code,
            discardCompletion: true,
            bindings: [
              {
                global: 'tools',
                functions,
                errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' },
              },
            ],
            signal: exec.signal,
          }),
        )
        const logs = result.output.flatMap((block) => (block.type === 'text' ? [block.text] : []))
        if (result.error !== undefined)
          throw new Error(`code run failed (${result.error.kind}): ${result.error.message}`)
        return { logs }
      },
    })
  }

  describe(_tools: readonly ToolDefinition[]): ToolModelInput {
    return {
      schemas: [projectToolSchema(this.runCode, false)],
      knownNames: [RUN_CODE_NAME],
    }
  }

  execute(input: ToolBatchInput): Promise<ToolBatchResult> {
    return executeToolBatch(input, this.pipeline, () => 10)
  }

  private async dispatchNested(
    exec: ToolRunContext,
    definition: ToolDefinition,
    raw: unknown,
  ): Promise<ToolExecutionResult> {
    const callId = `${String(exec.callId)}:ptc:${definition.name}` as ToolCallId
    const prepared = await this.pipeline.prepare({
      callId,
      rootCallId: exec.rootCallId,
      name: definition.name,
      schema: definition,
      arguments: raw ?? {},
      ...(exec.agent === undefined ? {} : { agent: exec.agent }),
      ...(exec.toolSet === undefined ? {} : { toolSet: exec.toolSet }),
      parent: exec.token,
      signal: exec.signal,
    })
    if (prepared.kind === 'dispatch') {
      const outcome = await this.pipeline.dispatch(prepared.exec)
      return await this.pipeline.complete(prepared.exec, outcome)
    }
    return await this.pipeline.complete(prepared.exec, prepared)
  }
}

/** Mount the host registry plus the test native executor. */
export async function installNativeToolRuntime(ctx: Context) {
  const fiber = await ctx.plugin(ToolRuntime)
  ctx.tools.setExecutor(new FixtureNativeToolExecutor(ctx))
  return fiber
}

/** Mount the host registry plus the test PTC executor; its runtime must already be live. */
export async function installPtcToolRuntime(ctx: Context) {
  const fiber = await ctx.plugin(ToolRuntime)
  ctx.tools.setExecutor(new FixturePtcExecutor(ctx))
  return fiber
}
