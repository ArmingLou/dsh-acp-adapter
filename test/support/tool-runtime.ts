/**
 * Test-owned tool runtime.
 *
 * DSH 0.2.3-alpha.3 removed the executor seam (`tools.setExecutor()`,
 * `ToolModelInput`, `ToolPromptSection`, `ToolRunContext.toolSet`): execution
 * now belongs to a root registry that a plugin installs with
 * `ctx.tools.setRoot()`. Production DSH mounts the published
 * `@deepseek-ai/dsh-tool-registry-native` / `-ptc` plugins, so the fixtures
 * mount those same plugins instead of mirroring the executor locally: tests
 * exercise the real pipeline, prompt sections, step admission and the real
 * `run_code` program transport, and this file owns no upstream copy that can
 * drift from the pinned version.
 *
 * The PTC root activates only while `systemPrompt` and `ptcRuntime` are live,
 * exactly as in production; a test that installs it without a runtime reaches
 * no tools rather than a private fake transport.
 */
import type { Context, Fiber } from '@deepseek-ai/cordis'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as nativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import * as ptcToolRegistry from '@deepseek-ai/dsh-tool-registry-ptc'

interface RegistryPlugin {
  readonly name: string
  readonly inject?: readonly string[]
  apply(ctx: Context, config: unknown): void
}

/**
 * Mount the host registry, then its root registry plugin, both in the calling
 * scope (a service mounted below this context would not be visible to it).
 * The returned fiber owns both: disposing it unloads the root first and the
 * registry service second.
 * @param ctx - test context that already provides `systemPrompt`.
 * @param plugin - published registry plugin namespace.
 * @param config - registry plugin configuration.
 * @returns the holder fiber that disposes both mounts.
 */
async function installToolRuntime(ctx: Context, plugin: RegistryPlugin, config: unknown): Promise<Fiber> {
  const runtime = await ctx.plugin(ToolRuntime)
  const root = await ctx.plugin(plugin as never, config as never)
  return ctx.plugin({
    name: `fixture:${plugin.name}`,
    apply(holder: Context) {
      holder.effect(
        () => async () => {
          await root.dispose()
          await runtime.dispose()
        },
        'fixture tool runtime',
      )
    },
  })
}

/** Mount the host registry plus the published native root (every visible tool is directly callable). */
export function installNativeToolRuntime(ctx: Context): Promise<Fiber> {
  return installToolRuntime(ctx, nativeToolRegistry, {})
}

/** Mount the host registry plus the published PTC root; its `ptcRuntime` must be live already. */
export function installPtcToolRuntime(ctx: Context): Promise<Fiber> {
  return installToolRuntime(ctx, ptcToolRegistry, {})
}
