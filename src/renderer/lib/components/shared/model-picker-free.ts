import type { ProviderCatalog, ProviderModel } from '$shared/types'

/**
 * Free-model selection for the model picker.
 *
 * A model is free only when its harness published a zero price and the driver
 * carried that through as `ProviderModel.free`. Nothing here infers a price
 * from an id or a name: an unset flag means the price is unknown, and the
 * picker must not badge or offer a model as free on a guess.
 *
 * Kept apart from `model-picker-helpers` so the rule stays importable (and
 * testable) without the picker's stores and icon components.
 */

/** Models the provider bills nothing for, as published by the harness itself. */
export function passesFreeFilter(model: ProviderModel, freeOnly: boolean): boolean {
  return !freeOnly || model.free === true
}

/** True when any provider in the catalog offers a model its harness reports as free. */
export function hasFreeModels(providers: readonly ProviderCatalog[]): boolean {
  return providers.some((provider) => provider.models.some((model) => model.free === true))
}
