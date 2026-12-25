import { z } from 'zod'
import { hostRead, id, obj, sessionRead, sessionWrite, type ActionContext } from './ai-action.js'

const route = z.object({ provider: z.string(), model: z.string(), reasoningEffort: z.string().optional() })
const label = z.object({ id: z.string(), name: z.string(), description: z.string().optional() })
const model = label.extend({
  reasoning: z.object({ efforts: z.array(label), defaultEffort: z.string().optional() }).optional(),
})
const modelCatalog = z.object({
  default: route.optional(),
  groups: z.array(label.extend({ models: z.array(model) })),
  // Provider error messages can contain URLs or credentials. Only identify the failed routes.
  failures: z.array(label.pick({ id: true, name: true })).optional(),
})
const selection = z.object({
  kind: z.string().optional(),
  asOfSeq: z.number().optional(),
  values: z.object({
    modelSelection: z.union([
      z.object({ lastUsed: route.nullable(), next: route.nullable() }),
      route.transform(next => ({ next, lastUsed: null })),
    ]).optional(),
    permissions: z.object({ currentValue: z.string() }).optional(),
    agentPreset: z.string().nullable().optional(),
    agentPresetSelectable: z.boolean().optional(),
    agentTeam: z.object({ enabled: z.boolean() }).optional(),
    conversationContinuation: z.number().nullable().optional(),
  }),
})
const roster = z.object({
  presets: z.array(z.object({
    id: z.string(), isDefault: z.boolean(), name: z.string().optional(), description: z.string().optional(),
    broken: z.string().optional().transform(value => value !== undefined),
  })),
})
const permissionCatalog = z.object({
  options: z.array(z.object({ value: z.string(), name: z.string(), description: z.string().optional() })),
  defaultPreset: z.string().optional(),
})

async function permissions({ g, signal }: ActionContext) {
  return permissionCatalog.parse(await g.invoke({ namespace: 'permissionPresets', method: 'catalog', args: {}, signal }))
}

async function settings({ g, signal }: ActionContext, sessionId: string) {
  const snapshot = await g.invoke({ namespace: 'session', method: 'projections', args: { request: { sessionId } }, signal })
  if (obj(snapshot).kind === 'migration-required') throw new Error('INVALID_SNAPSHOT')
  const { values, ...meta } = selection.parse(snapshot)
  return { ...meta, ...values }
}

export const settingsActions = {
  sessionSettings: sessionRead('Read the recorded last/next model, permission preset, agent preset, team mode and continuation state.', {},
    (ctx, { sessionId }) => settings(ctx, sessionId)),

  models: hostRead('List selectable model IDs by provider, with supported reasoning efforts and the host default. Optional model name or ID search.', {
    provider: id.optional(), query: id.optional(), cursor: z.string().regex(/^\d{1,9}$/).optional(),
  }, async ({ g, signal }, { provider, query, cursor }) => {
    const catalog = modelCatalog.parse(await g.invoke({ namespace: 'models', method: 'catalog', args: {}, signal }))
    const term = query?.toLowerCase()
    const matches = catalog.groups.flatMap(group => {
      if (provider !== undefined && group.id !== provider) return []
      return group.models.filter(m => !term || m.id.toLowerCase().includes(term) || m.name.toLowerCase().includes(term))
        .map(({ id: model, ...info }) => ({ provider: group.id, providerName: group.name, model, ...info }))
    })
    const start = Number(cursor ?? 0)
    const end = start + 100
    return {
      default: catalog.default, models: matches.slice(start, end),
      failures: catalog.failures?.filter(item => provider === undefined || item.id === provider) ?? [],
      total: matches.length, nextCursor: end < matches.length ? String(end) : null,
    }
  }),

  selectModel: sessionWrite('Select the model and optional reasoning effort as in the DSH picker. DSH also saves this as the default for future sessions.', {
    provider: id, model: id, reasoningEffort: id.optional(),
  }, async ({ dispatch }, { sessionId, provider, model, reasoningEffort }) => {
    const request = { sessionId, provider, model, ...(reasoningEffort !== undefined && { reasoningEffort }) }
    const value = await dispatch('session/selectModel', { request })
    return { selected: route.parse(obj(value).selected) }
  }),

  presets: hostRead('List agent presets, default and broken status.', {}, async ({ g, signal }) =>
    roster.parse(await g.invoke({ namespace: 'agentPresets', method: 'list', args: {}, signal }))),

  selectPreset: sessionWrite('Select an agent preset before the first turn.', { agentPreset: id },
    async ({ dispatch }, { sessionId, agentPreset }) => {
      const selected = await dispatch('agentPresets/select', { agentId: sessionId, agentPreset })
      return { agentPreset: id.parse(selected) }
    }),

  permissions: hostRead('List permission preset values for the session picker.', {}, permissions),

  selectPermission: sessionWrite('Switch the current session permission preset using the native /permission command.', {
    preset: id.regex(/^[^\u0000-\u001f\u007f]+$/u),
  }, async (ctx, { sessionId, preset }) => {
    // The desktop picker uses commands/execute, not settings/mutate (which would change future sessions).
    const catalog = await permissions(ctx)
    if (preset.trim() !== preset || !catalog.options.some(option => option.value === preset)) throw new Error('PERMISSION_PRESET_NOT_FOUND')
    const response = await ctx.dispatch('commands/execute', {
      agentId: sessionId, line: `/permission ${preset}`, submittedAttachments: [],
    })
    const kind = obj(obj(response).result).kind
    if (kind === 'error') throw new Error('PERMISSION_SWITCH_FAILED')
    if (kind !== 'success') throw new Error('UNCONFIRMED_RESULT')
    const currentValue = (await settings(ctx, sessionId)).permissions?.currentValue
    if (currentValue !== preset) throw new Error('UNCONFIRMED_RESULT')
    return { preset: currentValue }
  }),

  setTeam: sessionWrite('Enable or disable the native agent team mode on this conversation.', { enabled: z.boolean() },
    async ({ dispatch }, { sessionId, enabled }) => {
      await dispatch('agentTeams/setEnabled', { agentId: sessionId, enabled })
      return { enabled }
    }),
}
