import { createProvider } from "@earendil-works/pi-ai/models"
import type { DexModel } from "~/shared/models"

export type KeyResolver = () => Promise<{ key: string; source: string } | undefined>

/** Builds a pi-ai provider backed by a dynamically resolved API key or OAuth token. */
export const apiKeyProvider = (spec: {
  id: string
  name: string
  keyName: string
  baseUrl: string
  resolveKey: KeyResolver
  models: ReadonlyArray<DexModel>
  api: Parameters<typeof createProvider>[0]["api"]
  mapModel?: (model: DexModel) => Record<string, unknown>
}) =>
  createProvider({
    id: spec.id,
    name: spec.name,
    baseUrl: spec.baseUrl,
    auth: {
      apiKey: {
        name: spec.keyName,
        resolve: async () => {
          const resolved = await spec.resolveKey()
          return resolved && { auth: { apiKey: resolved.key }, source: resolved.source }
        }
      }
    },
    models: spec.models.map((model) => ({
      id: model.apiId,
      name: model.name,
      api: model.api ?? "openai-completions",
      provider: spec.id,
      baseUrl: spec.baseUrl,
      reasoning: true,
      input: [...model.input],
      cost: model.cost,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      ...(model.thinkingLevelMap && { thinkingLevelMap: model.thinkingLevelMap }),
      ...(model.compat && { compat: model.compat }),
      ...spec.mapModel?.(model)
    })) as never,
    api: spec.api
  })
