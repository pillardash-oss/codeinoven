/**
 * The one answer to "which threads are still being worked on".
 *
 * Two surfaces ask that question and must not be able to disagree: the
 * close/quit gate warns about work it is about to interrupt, and the update
 * gate lists the work an install would take down with it. Both read this, so the
 * threads a user is shown before closing are the threads they are shown before
 * updating, computed once and in one place.
 */

import type { CloseConfirmationProject } from '../../lib/ipc-contract'
import { isRemoteOvenId } from '../../lib/ovens'
import { Logger } from '../system/logger'
import type { Database } from './database'
import { ProjectRepo } from './repositories/project-repo'
import { ThreadRepo } from './repositories/thread-repo'

/**
 * Threads whose turn has ended but which still have a command running in the
 * background of their harness. Supplied by the engine, which is the only place
 * that knows: the row itself says `completed`.
 */
export type BackgroundWorkThreads = () => Array<{ projectId: string; threadId: string }>

/** Projects that still have threads being worked on, most active first. */
export async function getActiveThreadProjects(
  database: Database,
  backgroundWorkThreads: BackgroundWorkThreads = () => []
): Promise<CloseConfirmationProject[]> {
  try {
    const threadRepo = new ThreadRepo(database)
    const projectRepo = new ProjectRepo(database)
    // A remote Oven turn keeps running on that Oven while this app closes, so
    // it is not work a close or an install would interrupt: only work that dies
    // with this process belongs in the report.
    const active = (await threadRepo.listActive()).filter(
      (thread) => !isRemoteOvenId(thread.settings?.ovenId)
    )
    // A thread waiting on a background command is not running a turn, so it is
    // absent from `listActive`, yet a quit or an install kills that command and
    // the wake it would have produced. It belongs in the report for the same
    // reason a working thread does.
    const backgroundIds = new Set<string>()
    for (const entry of backgroundWorkThreads()) {
      const thread = await threadRepo.get(entry.threadId)
      if (!isRemoteOvenId(thread?.settings?.ovenId)) backgroundIds.add(entry.threadId)
    }
    for (const threadId of backgroundIds) {
      if (active.some((thread) => thread.id === threadId)) backgroundIds.delete(threadId)
    }
    if (active.length === 0 && backgroundIds.size === 0) return []
    const byProject = new Map<string, CloseConfirmationProject>()
    for (const thread of active) {
      let entry = byProject.get(thread.projectId)
      if (!entry) {
        const project = await projectRepo.get(thread.projectId)
        entry = {
          projectId: thread.projectId,
          projectName: project?.name ?? thread.projectId,
          threadCount: 0,
          threads: []
        }
        byProject.set(thread.projectId, entry)
      }
      entry.threadCount++
      entry.threads.push({
        threadId: thread.id,
        title: thread.title,
        status: thread.status
      })
    }
    // Threads held open by a background command, listed with the working ones
    // and marked, so the same prompt names every run an install would kill.
    for (const threadId of backgroundIds) {
      const thread = await threadRepo.get(threadId)
      if (!thread || thread.status !== 'completed') continue
      let entry = byProject.get(thread.projectId)
      if (!entry) {
        const project = await projectRepo.get(thread.projectId)
        entry = {
          projectId: thread.projectId,
          projectName: project?.name ?? thread.projectId,
          threadCount: 0,
          threads: []
        }
        byProject.set(thread.projectId, entry)
      }
      entry.threadCount++
      entry.threads.push({
        threadId: thread.id,
        title: thread.title,
        status: 'executing',
        backgroundCommand: true
      })
    }
    return [...byProject.values()].sort((a, b) => b.threadCount - a.threadCount)
  } catch (error) {
    Logger.error('Could not query active threads', error)
    return []
  }
}
