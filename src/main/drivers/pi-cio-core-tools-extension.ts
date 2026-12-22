/**
 * The single app-owned Pi extension ("cio-core-tools").
 *
 * Pi loads every `--extension` module during process boot, and each load pays
 * transpilation inside the already-expensive cold start. CodeInOven used to
 * materialize four separate extensions (status, usage, utility gateway,
 * core-tools) and pass four `--extension` flags; this module composes all four
 * generated sources into ONE self-contained file loaded through a single
 * `--extension` argument.
 *
 * Composition is mechanical, not a rewrite: each existing generator
 * (`piStatusExtension`, `piUsageExtension`, `piUtilityGatewayExtension`,
 * `piCoreToolsExtension`) stays the source of truth for its behavior. Its
 * generated module is split into imports + body, the body is wrapped in a
 * scoped factory (module-level constants become factory locals, so identical
 * names across extensions cannot collide), `export default function` becomes
 * the factory's `return`, and the merged module's default export invokes the
 * factories in order. A generator that grows a new import is picked up
 * automatically by the import parser   a source that stops parsing fails
 * materialization loudly instead of silently dropping behavior.
 *
 * Per-session paths are embedded through the same placeholders as before:
 * `__HANDOFF_PATH__` (utility gateway handoff file) and
 * `__CIO_SYSTEM_PROMPT_PATH__` (per-turn system prompt handoff file), both
 * rewritten by the driver at materialization time.
 *
 * The MCP bridge extension (utility-runtime overlay) and the custom-providers
 * extension (disposable model-discovery overlay) are intentionally NOT part of
 * this module   they are conditional overlays, not part of the always-on set.
 */

import { piCoreToolsExtension } from './pi-core-tools-extension'
import { piBaseToolsExtension } from './pi-base-tools-extension'
import { piBackgroundShellSharedSource } from './pi/tools/background-shell'
import { piCompactionExtension } from './pi-compaction-extension'
import { piCodemodeExtension } from './pi-codemode-extension'
import { piStatusExtension } from './pi-status-extension'
import { piUsageExtension } from './pi-usage-extension'
import { piUtilityGatewayExtension } from './pi-utility-gateway-extension'

/** One parsed `import` statement of a generated extension module. */
interface GeneratedImport {
  typeOnly: boolean
  module: string
  /** Named import clauses, kept verbatim (aliases included). */
  bindings: string[]
  /** Verbatim statement for import shapes the parser does not model. */
  raw?: string
}

export interface CioCoreToolsExtensionOptions {
  /** App-configured maximum questions one cio_ask_user call may carry. The
   *  session environment can override it without regenerating the module. */
  questionCap?: number
  /** Distilled project-and-app behavior contract injected into every spawned
   *  worker's prompt. A worker is a nested session with its own resource
   *  loader, so the extension's `before_agent_start` hook never runs for it and
   *  the primary agent's system prompt (work ethics, working scope, preferences)
   *  never reaches the worker   the worker contract is the only channel. */
  workerContractPrompt: string
}

/** Split a generated extension module into its import statements and body. */
function splitGeneratedModule(source: string): { imports: GeneratedImport[]; body: string } {
  const lines = source.split('\n')
  const imports: GeneratedImport[] = []
  let index = 0
  while (index < lines.length && (lines[index] ?? '').startsWith('import ')) {
    let statement = lines[index] ?? ''
    while (!/from\s*['"][^'"]+['"];?\s*$/u.test(statement.trimEnd()) && index + 1 < lines.length) {
      index += 1
      statement = `${statement}\n${lines[index] ?? ''}`
    }
    if (!/from\s*['"][^'"]+['"];?\s*$/u.test(statement.trimEnd())) {
      throw new Error(`Generated Pi extension import could not be parsed: ${statement}`)
    }
    const named = statement.match(/import\s+(type\s+)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/u)
    if (named) {
      imports.push({
        typeOnly: Boolean(named[1]),
        module: named[3] ?? '',
        bindings: (named[2] ?? '')
          .split(',')
          .map((binding) => binding.trim())
          .filter((binding) => binding.length > 0)
      })
    } else {
      imports.push({ typeOnly: false, module: '', bindings: [], raw: statement })
    }
    index += 1
  }
  return { imports, body: lines.slice(index).join('\n') }
}

/** Merge import statements across modules, unioning named bindings per module. */
function mergeGeneratedImports(groups: GeneratedImport[][]): string {
  const merged: GeneratedImport[] = []
  const byKey = new Map<string, GeneratedImport>()
  const rawStatements: string[] = []
  for (const group of groups) {
    for (const entry of group) {
      if (entry.raw !== undefined) {
        rawStatements.push(entry.raw)
        continue
      }
      const key = `${entry.typeOnly ? 'type' : 'value'}:${entry.module}`
      const existing = byKey.get(key)
      if (existing) {
        for (const binding of entry.bindings) {
          if (!existing.bindings.includes(binding)) existing.bindings.push(binding)
        }
        continue
      }
      const copy: GeneratedImport = { ...entry, bindings: [...entry.bindings] }
      byKey.set(key, copy)
      merged.push(copy)
    }
  }
  const statements = merged.map((entry) =>
    entry.typeOnly
      ? `import type { ${entry.bindings.join(', ')} } from '${entry.module}'`
      : `import { ${entry.bindings.join(', ')} } from '${entry.module}'`
  )
  return [...statements, ...rawStatements].join('\n')
}

/**
 * Turn one generated module body into a scoped factory. The body's top-level
 * constants become factory locals (no cross-extension identifier collisions)
 * and its `export default function`   rewritten to a `return`   becomes the
 * factory's result, later invoked with the shared ExtensionAPI.
 */
function scopedExtensionFactory(factoryName: string, body: string): string {
  if (!body.includes('export default function')) {
    throw new Error(`Generated Pi extension body has no default export: ${factoryName}`)
  }
  const rewritten = body.replace('export default function', 'return function')
  return `const ${factoryName} = (): ((pi: ExtensionAPI) => void) => {\n${rewritten}}\n`
}

/** Compose the app-owned extensions into one self-contained module source. */
export function piCioCoreToolsExtension(options: CioCoreToolsExtensionOptions): string {
  const sources = [
    { factory: '__cioStatusExtension', source: piStatusExtension() },
    { factory: '__cioUsageExtension', source: piUsageExtension() },
    { factory: '__cioGatewayExtension', source: piUtilityGatewayExtension() },
    {
      factory: '__cioBaseToolsExtension',
      source: piBaseToolsExtension()
    },
    {
      // The gateway calls carry every MCP server this app exposes, so the
      // session needs a script surface whether or not any server exists.
      factory: '__cioCodemodeExtension',
      source: piCodemodeExtension()
    },
    {
      factory: '__cioCoreToolsExtension',
      source: piCoreToolsExtension({ questionCap: options.questionCap ?? 3 })
    },
    { factory: '__cioCompactionExtension', source: piCompactionExtension() }
  ]
  const shared = splitGeneratedModule(piBackgroundShellSharedSource())
  const parsed = sources.map((entry) => {
    const split = splitGeneratedModule(entry.source)
    return { factory: entry.factory, imports: split.imports, body: split.body }
  })
  const header = mergeGeneratedImports([shared.imports, ...parsed.map((entry) => entry.imports)])
  const factories = parsed
    .map((entry) => scopedExtensionFactory(entry.factory, entry.body))
    .join('\n')
  return (
    `${header}

${shared.body}

${factories}
export default function codeInOvenCioCoreToolsExtension(pi: ExtensionAPI): void {
  const oneShot = process.env.CIO_ONE_SHOT === '1'
  // Each factory is zero-argument and RETURNS the extension function; invoke
  // it with the shared ExtensionAPI here. Calling the factory with pi instead
  // discards the returned function   pi then boots with no app tools and no
  // before_agent_start hook (the regression the single-module merge
  // introduced and this invocation fixed).
  __cioStatusExtension()(pi)
  __cioUsageExtension()(pi)
  if (!oneShot) {
    __cioBaseToolsExtension()(pi)
    __cioGatewayExtension()(pi)
    __cioCodemodeExtension()(pi)
    __cioCoreToolsExtension()(pi)
  } else {
    // One-shot sessions strip the built-in tools after load: setActiveTools is
    // an action method and throws during extension loading, so it is deferred.
    pi.on('before_agent_start', () => {
      pi.setActiveTools([])
    })
  }
  __cioCompactionExtension()(pi)
}
`
      // Inserted as a complete JSON string literal (its own quotes included),
      // so no character in the contract can terminate the generated source.
      .replace('__CIO_WORKER_CONTRACT_LITERAL__', () =>
        JSON.stringify(options.workerContractPrompt)
      )
  )
}
