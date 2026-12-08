/**
 * Resolve the project ENV of one command whose text is known before it runs.
 *
 * An action script and an agent's shell command are both described up front, so
 * this is the one place that turns that description into values: the directory the
 * command starts in first, then every package the command `cd`s into, nearest last
 * so the package wins. Passing the command through also lets an inject rule narrow
 * the files it names, exactly as it does for a terminal line.
 */

import { actionEnvironmentDirectories } from '../../lib/project-env'
import type { LaunchEnvironmentContext, ProjectEnvService } from './project-env-service'

/** One command, in the place that will run it. */
export interface CommandEnvironmentContext extends LaunchEnvironmentContext {
  command: string
}

/**
 * Every value one command is admitted to.
 *
 * The root resolution already applies the files above the launch directory, so a
 * package is resolved on top of it rather than instead of it. A command typed in a
 * package spells no `cd` at all (`bunx convex deploy` in `packages/api`), so the
 * groups the launch itself resolved count too: the directory a command starts in is
 * a package like any other, and its env file must apply without a `cd` to prove it.
 */
export async function resolveCommandEnvironment(
  service: Pick<ProjectEnvService, 'environmentForLaunch' | 'listProjectEnv'>,
  context: CommandEnvironmentContext
): Promise<Record<string, string>> {
  const launch = await service.environmentForLaunch(context)
  const groups = (await service.listProjectEnv(context.projectId)).map((file) => file.group)
  const reached = new Set(
    launch.preview.entries.map((entry) => entry.group).filter((group) => group.length > 0)
  )
  for (const group of actionEnvironmentDirectories(context.command, groups)) reached.add(group)
  let environment = launch.environment
  // Deeper groups last, so the nearest package's value wins over the root's.
  for (const group of [...reached].sort(
    (left, right) => left.split('/').length - right.split('/').length
  )) {
    const resolved = await service.environmentForLaunch({ ...context, directory: group })
    environment = { ...environment, ...resolved.environment }
  }
  return environment
}
