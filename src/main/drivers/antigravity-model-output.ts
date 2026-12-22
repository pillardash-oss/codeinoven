/**
 * Legacy Antigravity model ids that the server has since renamed. Persisted
 * assistant fallbacks and thread settings still carry the old slug, so it has
 * to resolve to the model the harness currently exposes instead of being sent
 * back raw and rejected as an unknown model.
 */
const ANTIGRAVITY_MODEL_ALIASES: Readonly<Record<string, string>> = {
  'gemini-3.5-flash': 'gemini-helium',
  'gemini-3.6-flash': 'gemini-helium',
  'gemini-3.7-flash': 'gemini-helium',
  'gemini-3.8-flash': 'gemini-helium'
}

/** Current Antigravity id for a model slug a previous catalog may have saved. */
export function canonicalAntigravityModelId(modelId: string): string {
  return ANTIGRAVITY_MODEL_ALIASES[modelId] ?? modelId
}

/**
 * Extract model slugs from `agy models` across the old bare-slug format and
 * the current tab-separated `slug<TAB>display name` format.
 */
export function antigravityModelSlugs(output: string): string[] {
  const slugs: string[] = []
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line || /^error\b/iu.test(line)) continue
    const tab = line.indexOf('\t')
    const slug = (tab === -1 ? line : line.slice(0, tab)).trim()
    if (/^[a-z0-9][a-z0-9.-]*$/iu.test(slug)) slugs.push(slug)
  }
  return slugs
}
