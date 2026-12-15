import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AcpResources } from '@superone/shared/agent-types'

const { listDeepseekModelsMock, readAcpHarnessResourcesMock } = vi.hoisted(() => ({
  listDeepseekModelsMock: vi.fn(),
  readAcpHarnessResourcesMock: vi.fn<() => AcpResources | null>(() => null),
}))

vi.mock('electron', () => ({ app: { getPath: () => '/user-data' } }))
vi.mock('../logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }))
vi.mock('../deepseek/deepseek-models', () => ({ listDeepseekModels: listDeepseekModelsMock }))
vi.mock('../acp/acp-model-cache', () => ({ readAcpHarnessResources: readAcpHarnessResourcesMock }))

import { createHarnessCatalog } from './harness-catalog'

describe('HarnessCatalog.listModels', () => {
  beforeEach(() => {
    listDeepseekModelsMock.mockReset()
    readAcpHarnessResourcesMock.mockReset()
  })

  it('delegates DeepSeek model listing to listDeepseekModels', async () => {
    listDeepseekModelsMock.mockResolvedValue([
      {
        id: 'deepseek-flash',
        name: 'DeepSeek Flash',
        description: '',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'high', 'max'],
      },
    ])

    const catalog = createHarnessCatalog({} as never)
    const models = await catalog.listModels('dsh', 'cred-dsh')

    expect(listDeepseekModelsMock).toHaveBeenCalledWith('cred-dsh')
    expect(models).toEqual([
      {
        id: 'deepseek-flash',
        name: 'DeepSeek Flash',
        description: '',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'high', 'max'],
      },
    ])
  })

  it('projects cached Antigravity models with per-model supportedEffortLevels', async () => {
    readAcpHarnessResourcesMock.mockReturnValue({
      configByAgentId: {
        antigravity: {
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'gemini-4-neon',
              options: [
                { value: 'gemini-4-neon', name: 'Gemini 4 Neon', description: null },
                { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', description: null },
              ],
            },
            {
              id: 'thought_level',
              name: 'Thought Level',
              category: 'thought_level',
              type: 'select',
              currentValue: 'high',
              options: [
                { value: 'low', name: 'Low', description: null },
                { value: 'medium', name: 'Medium', description: null },
                { value: 'high', name: 'High', description: null },
                { value: 'xhigh', name: 'Extra', description: null },
              ],
            },
          ],
          extraModels: [
            {
              id: 'gemini-4-neon',
              name: 'Gemini 4 Neon',
              description: '',
              supportsEffort: true,
              supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
            },
            {
              id: 'gemini-pro-orchestrator-neon',
              name: 'Orchestrator (Neon)',
              description: '',
              supportsEffort: false,
              supportedEffortLevels: [],
            },
          ],
          selectedModelId: 'gemini-4-neon',
          modelConfigId: 'model',
          updatedAt: '2026-12-05T00:00:00.000Z',
        },
      },
    })

    const catalog = createHarnessCatalog({} as never)
    const models = await catalog.listModels('acp-antigravity', null)

    expect(readAcpHarnessResourcesMock).toHaveBeenCalledWith('acp-antigravity')
    expect(models).toEqual([
      expect.objectContaining({
        id: 'gemini-4-neon',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
      }),
      expect.objectContaining({
        id: 'gemini-pro-orchestrator-neon',
        supportsEffort: false,
        supportedEffortLevels: [],
      }),
    ])
  })
})
