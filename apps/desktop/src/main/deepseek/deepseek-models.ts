import type { ModelOption } from '@superone/shared/agent-types'
import { resolveDshRoute } from './deepseek-providers'

/**
 * Live in-process DeepSeek model catalog projected onto SuperOne's ModelOption
 * shape. Shared by the CONNECT_DEEPSEEK IPC handler and HarnessCatalog so the
 * 1v1 composer and project-group member pickers offer the exact same models and
 * reasoning effort levels.
 */
export async function listDeepseekModels(apiProviderId?: string | null): Promise<ModelOption[]> {
  const { getDeepseekRuntime, syncDshPiAiProviders, DEEPSEEK_DEFAULT_MODEL } = await import('./deepseek-runtime-host')
  const { superoneEffortsFromDsh } = await import('@superone/deepseek/reasoning-effort')
  const runtime = await getDeepseekRuntime()
  await syncDshPiAiProviders()
  const route = resolveDshRoute(apiProviderId)
  const models = await runtime.listModels(route.provider)
  const defaultModel = route.defaultModel ?? DEEPSEEK_DEFAULT_MODEL
  return models.map((model) => {
    // dsh's effort ids only partly overlap SuperOne's vocabulary, so the
    // picker is offered the intersection — an empty one collapses it to a
    // model-only list, which is exactly right for a `thinking: disabled`
    // deployment (it advertises `off` and nothing else).
    const supportedEffortLevels = superoneEffortsFromDsh(model.reasoningEfforts)
    return {
      id: model.id,
      name: model.name,
      description: '',
      provider: model.provider,
      isDefault: model.id === defaultModel,
      ...(supportedEffortLevels.length > 0
        ? { supportsEffort: true, supportedEffortLevels }
        : {}),
    }
  })
}
