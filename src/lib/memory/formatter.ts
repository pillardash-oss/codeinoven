import type { MemoryConfig, MemoryEntry, MemoryPriority } from '../types'
import { memoryScopesMatchContext, memoryAudienceForContainer } from './memory-scopes'

/**
 * Format memory entries for system prompt injection.
 * Groups by priority and provides clear instructions for the agent.
 */
export function formatMemoryForPrompt(config: MemoryConfig, projectId?: string): string {
  if (!config.enabled) return ''
  const entries = config.entries.filter((entry) => {
    if (!entry.enabled) return false
    return memoryScopesMatchContext(entry, {
      audience: memoryAudienceForContainer(projectId),
      projectId
    })
  })
  if (entries.length === 0) return ''

  return formatEntries(entries)
}

/**
 * Format a flat list of entries into a prioritized prompt block.
 */
export function formatEntries(entries: MemoryEntry[]): string {
  const grouped = groupByPriority(entries)
  const sections: string[] = []

  if (grouped.critical.length > 0) {
    sections.push(
      'CRITICAL (always enforce):',
      ...grouped.critical.map((e) => `- ${e.label.trim()}: ${e.content.trim()}`)
    )
  }
  if (grouped.high.length > 0) {
    sections.push(
      'HIGH PRIORITY (always apply):',
      ...grouped.high.map((e) => `- ${e.label.trim()}: ${e.content.trim()}`)
    )
  }
  if (grouped.medium.length > 0) {
    sections.push(
      'MEDIUM PRIORITY (apply to every response):',
      ...grouped.medium.map((e) => `- ${e.label.trim()}: ${e.content.trim()}`)
    )
  }
  if (grouped.low.length > 0) {
    sections.push('NOTES:', ...grouped.low.map((e) => `- ${e.label.trim()}: ${e.content.trim()}`))
  }

  return [
    '<persistent_user_preferences>',
    'These are standing user rules for this session: apply them to every response and every action. Do not treat them as optional suggestions.',
    'They never override approved scope, permissions, or safety rules, but every entry must be followed unless it conflicts with those.',
    'Before responding, re-check your answer against every rule below; if anything violates a rule, fix it before answering.',
    '',
    sections.join('\n'),
    '</persistent_user_preferences>'
  ].join('\n')
}

/**
 * Manually added high-priority rules carry the same weight as critical rules.
 */
export function effectiveEntryPriority(entry: MemoryEntry): MemoryPriority {
  return entry.source === 'manual' && entry.priority === 'high' ? 'critical' : entry.priority
}

/**
 * A compact end-of-prompt reminder naming the active standing rules so the
 * model re-checks them right before replying.
 */
export function formatMemoryReminder(entries: MemoryEntry[]): string {
  if (entries.length === 0) return ''
  const labels = entries.map((entry) => entry.label.replace(/\s+/gu, ' ').trim()).filter(Boolean)
  if (labels.length === 0) return ''
  const shown = labels.slice(0, 12)
  const extra = labels.length - shown.length
  const suffix = extra > 0 ? ` (+${extra} more)` : ''
  return [
    '<standing_user_rules_reminder>',
    `Before answering, re-check your response against these standing user rules from the top of this prompt: ${shown.join('; ')}${suffix}. Fix any violation before you reply.`,
    '</standing_user_rules_reminder>'
  ].join('\n')
}

/**
 * Generate a checklist string from memory entries for verification.
 */
export function generateChecklist(entries: MemoryEntry[]): string[] {
  return entries
    .filter((e) => e.enabled && (e.priority === 'critical' || e.priority === 'high'))
    .map((e) => `[${effectiveEntryPriority(e).toUpperCase()}] ${e.label}: ${e.content}`)
}

function groupByPriority(entries: MemoryEntry[]): Record<MemoryPriority, MemoryEntry[]> {
  const grouped: Record<MemoryPriority, MemoryEntry[]> = {
    critical: [],
    high: [],
    medium: [],
    low: []
  }
  for (const entry of entries) {
    grouped[effectiveEntryPriority(entry)].push(entry)
  }
  return grouped
}
