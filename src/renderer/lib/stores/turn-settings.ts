import type { ThreadSettings } from '$shared/types'

/** The queued turn owns this flag, never the thread's last-used settings. */
export function turnSettings(settings: ThreadSettings, planning = false): ThreadSettings {
  const { planMode, ...base } = settings
  if (planning) return { ...base, planMode: true }
  return planMode === undefined ? settings : base
}
