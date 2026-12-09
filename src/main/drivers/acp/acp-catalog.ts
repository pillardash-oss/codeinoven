import type { ProviderCatalog, ProviderModel } from '../../../lib/types'
import { isFreeModelCost } from '../../../lib/model-cost'
import {
  acpArray,
  acpRecord,
  acpString,
  type AcpConfigOption,
  type AcpNewSessionResult
} from './acp-protocol'
import { Logger } from '../../system/logger'

/** A mode the agent exposes, kept so the driver can name it in diagnostics. */
export interface AcpModeSummary {
  id: string
  name: string
}

/**
 * Build the model catalog from a `session/new` result.
 *
 * ACP has no global catalog: models are per session, so what the agent reports
 * for a session in this project is the honest list for this project. An agent
 * that reports no models still yields a provider with one implicit model so the
 * composer can send a turn (the agent picks its own default).
 */
export function acpProviderCatalog(
  result: AcpNewSessionResult,
  agentName: string,
  providerId: string
): ProviderCatalog[] {
  const modelsData = acpRecord(result.models)
  const reported = acpArray(modelsData?.['availableModels'])
  const models: ProviderModel[] = []
  // Current ACP agents (Kilo, OpenCode and others) report their models as a
  // `configOptions` select with category "model" instead of the older
  // `models.availableModels` list; read that first so their models show up.
  for (const option of acpModelConfigValues(result)) {
    if (models.some((model) => model.id === option.value)) continue
    // Agents that report their models through a config select may publish a
    // price on the value too; read it the same way as the list form below.
    const free = isFreeModelCost(option.cost)
    models.push({
      id: option.value,
      providerId,
      name: option.name,
      reasoning: false,
      attachment: false,
      toolcall: true,
      ...(free ? { free: true } : {})
    })
  }
  for (const entry of reported) {
    const record = acpRecord(entry)
    const modelId = acpString(record?.['modelId'])
    if (!modelId || models.some((model) => model.id === modelId)) continue
    // ACP does not require a price, but agents that publish one (in any of the
    // shapes `isFreeModelCost` reads) get the same free badge the harnesses
    // that always report a price do. Anything else stays unknown, not free.
    const free = isFreeModelCost(record?.['cost'])
    models.push({
      id: modelId,
      providerId,
      name: acpString(record?.['name']) ?? modelId,
      reasoning: false,
      attachment: false,
      toolcall: true,
      ...(free ? { free: true } : {})
    })
  }
  if (models.length === 0) {
    Logger.info('ACP agent returned no models in session/new', {
      agentName,
      providerId,
      hasModelsData: !!modelsData,
      availableModelsCount: reported.length,
      currentModelId: acpString(modelsData?.['currentModelId']),
      rawModelsKeys: modelsData ? Object.keys(modelsData) : []
    })
    models.push({
      id: 'default',
      providerId,
      name: 'Agent default',
      reasoning: false,
      attachment: false,
      toolcall: true
    })
  }
  return [
    {
      id: providerId,
      name: agentName,
      // The agent's own id, not a generic 'acp': each agent is a harness of its
      // own, so a picker lists "Cursor agent" beside the dedicated harnesses
      // instead of folding every agent into one "ACP" entry.
      harnessId: providerId,
      models,
      supportsAttachments: false
    }
  ]
}

/** Mode list from a `session/new` result, for the settings surface. */
export function acpModes(result: AcpNewSessionResult): AcpModeSummary[] {
  const modes: AcpModeSummary[] = []
  for (const entry of acpArray(acpRecord(result.modes)?.['availableModes'])) {
    const record = acpRecord(entry)
    const id = acpString(record?.['id'])
    if (!id) continue
    modes.push({ id, name: acpString(record?.['name']) ?? id })
  }
  return modes
}

/** The session config option that selects the model, when the agent exposes one. */
export function acpModelConfigOption(
  result: Pick<AcpNewSessionResult, 'configOptions'>
): AcpConfigOption | undefined {
  const options = result.configOptions ?? []
  return (
    options.find((option) => option.category === 'model' && option.type === 'select') ??
    options.find((option) => option.id === 'model' && option.type === 'select')
  )
}

/** Flattened values of the model config option; ACP allows grouped select options. */
function acpModelConfigValues(
  result: AcpNewSessionResult
): { value: string; name: string; cost?: unknown }[] {
  const option = acpModelConfigOption(result)
  const values: { value: string; name: string; cost?: unknown }[] = []
  const visit = (entries: readonly unknown[]): void => {
    for (const entry of entries) {
      const record = acpRecord(entry)
      if (!record) continue
      const nested = acpArray(record['options'])
      if (nested.length > 0) {
        visit(nested)
        continue
      }
      const value = acpString(record['value'])
      if (!value) continue
      const cost = record['cost']
      values.push({
        value,
        name: acpString(record['name']) ?? value,
        ...(cost === undefined ? {} : { cost })
      })
    }
  }
  visit(acpArray(option?.options))
  return values
}

/** The model a session already selected, so a turn only sets it when it differs. */
export function acpCurrentModel(result: AcpNewSessionResult): string | undefined {
  const current = acpModelConfigOption(result)?.currentValue
  if (typeof current === 'string' && current) return current
  return acpString(acpRecord(result.models)?.['currentModelId'])
}
