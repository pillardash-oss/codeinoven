import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createTestDb, destroyTestDb } from '../../main/database/test-helper'
import { AssistantManager } from '../../../src/lib/engines/assistant-manager'
import { ProjectManager } from '../../../src/lib/engines/project-manager'
import { ThreadManager } from '../../../src/lib/engines/thread-manager'
import { ASSISTANT_SPACE_ID, assistantKnowledgeComplete } from '../../../src/lib/types'
import type { Assistant, Thread } from '../../../src/lib/types'
import type { Database } from '../../../src/main/database/database'

describe('AssistantManager', () => {
  let db: Database
  let assistants: AssistantManager
  let threads: ThreadManager

  beforeEach(async () => {
    db = await createTestDb()
    assistants = new AssistantManager(db)
    threads = new ThreadManager(db)
    await new ProjectManager(db).ensureAssistantSpace()
  })

  afterEach(() => {
    destroyTestDb(db)
  })

  it('creates an assistant with a colour and an empty (incomplete) knowledge', async () => {
    const assistant = await assistants.createAssistant({ name: 'Triage PRs' })
    expect(assistant.id).toBeTruthy()
    expect(assistant.name).toBe('Triage PRs')
    expect(assistant.color).toBeTruthy()
    expect(assistant.knowledge).toBe('')
    expect(assistantKnowledgeComplete(assistant)).toBe(false)
    expect((await assistants.getAssistant(assistant.id))?.name).toBe('Triage PRs')
  })

  it('updates the knowledge and stamps knowledgeUpdatedAt', async () => {
    const assistant = await assistants.createAssistant({ name: 'Morning report' })
    const updated = await assistants.updateAssistant(assistant.id, {
      knowledge: 'Check the inbox daily.'
    })
    expect(updated.knowledge).toBe('Check the inbox daily.')
    expect(updated.knowledgeUpdatedAt).toBeTypeOf('number')
    expect(assistantKnowledgeComplete(updated)).toBe(true)
  })

  it('persists the default schedule round-trip', async () => {
    const assistant = await assistants.createAssistant({
      name: 'Scheduled',
      schedule: { cadence: 'daily', times: ['09:00', '17:00'] }
    })
    expect((await assistants.getAssistant(assistant.id))?.schedule).toEqual({
      cadence: 'daily',
      times: ['09:00', '17:00']
    })
  })

  it('persists a connection and the agent setup prompt it carries', async () => {
    const assistant = await assistants.createAssistant({
      name: 'Slack digest',
      connections: [
        {
          utilityId: 'required:slack',
          label: 'Slack',
          required: true,
          setup: 'Install the official Slack MCP from mcp.slack.com and collect the bot token.'
        }
      ]
    })
    expect((await assistants.getAssistant(assistant.id))?.connections).toEqual([
      {
        utilityId: 'required:slack',
        label: 'Slack',
        required: true,
        setup: 'Install the official Slack MCP from mcp.slack.com and collect the bot token.'
      }
    ])
  })

  it('groups a task and resolves its schedule from the assistant', async () => {
    const assistant = await assistants.createAssistant({
      name: 'Triage',
      schedule: { cadence: 'daily', times: ['09:00'] }
    })
    const task = await threads.createThread({
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'Triage run'
    })
    await assistants.assignTask(task.id, assistant.id)
    const grouped = (await assistants.listAssistantTasks()).find((entry) => entry.id === task.id)
    expect(grouped?.assistantId).toBe(assistant.id)
    expect(await assistants.resolveTaskSchedule(grouped!)).toEqual({
      cadence: 'daily',
      times: ['09:00']
    })
  })

  it('prefers a task schedule override over the assistant default', async () => {
    const assistant = await assistants.createAssistant({
      name: 'Triage',
      schedule: { cadence: 'daily', times: ['09:00'] }
    })
    const task = await threads.createThread({
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'Triage run'
    })
    await assistants.assignTask(task.id, assistant.id)
    await assistants.setTaskScheduleOverride(task.id, { cadence: 'hourly', times: [] })
    const grouped = (await assistants.listAssistantTasks()).find((entry) => entry.id === task.id)
    expect(await assistants.resolveTaskSchedule(grouped!)).toEqual({ cadence: 'hourly', times: [] })
  })

  it('lists a task runs and never counts a run as a task', async () => {
    const assistant = await assistants.createAssistant({
      name: 'Triage',
      schedule: { cadence: 'daily', times: ['09:00'] }
    })
    const task = await threads.createThread({
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'Triage'
    })
    await assistants.assignTask(task.id, assistant.id)
    const run = await threads.createThread({
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'Run · 09:00',
      assistantId: assistant.id,
      assistantTaskId: task.id
    })
    // A run is an execution of a task, never a task: it is not listed, not
    // schedulable, and not counted in the assistant's task count.
    expect((await assistants.listAssistantTasks()).map((entry) => entry.id)).toEqual([task.id])
    expect((await assistants.listAssistantTasksFor(assistant.id)).map((entry) => entry.id)).toEqual(
      [task.id]
    )
    expect((await assistants.listTaskRuns(task.id)).map((entry) => entry.id)).toEqual([run.id])
    expect(await assistants.taskIdForRun(run.id)).toBe(task.id)
    expect(await assistants.taskIdForRun(task.id)).toBeNull()
  })

  it('deletes a task with its runs, so no orphan run row survives', async () => {
    const task = await threads.createThread({
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'Triage'
    })
    const run = await threads.createThread({
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'Run · 09:00',
      assistantTaskId: task.id
    })
    const sibling = await threads.createThread({
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'Unrelated task'
    })
    await threads.deleteThread(ASSISTANT_SPACE_ID, task.id)
    expect(await threads.getThread(ASSISTANT_SPACE_ID, run.id)).toBeNull()
    expect(await threads.getThread(ASSISTANT_SPACE_ID, sibling.id)).not.toBeNull()
  })

  it('deletes every thread of an assistant when it is removed, the hidden knowledge thread included', async () => {
    assistants.attachThreadDeleter((threadId, options) =>
      threads.deleteThread(ASSISTANT_SPACE_ID, threadId, options)
    )
    const assistant = await assistants.createAssistant({ name: 'Temp' })
    const task = await threads.createThread({
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'Task'
    })
    const setup = await threads.createThread({
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'Getting started',
      assistantGettingStarted: true
    })
    await assistants.assignTask(task.id, assistant.id)
    await assistants.assignTask(setup.id, assistant.id)
    // Hidden knowledge thread: archived out of the sidebar but still owned.
    await assistants.setKnowledgeHidden(assistant.id, true)
    expect((await assistants.knowledgeThread(assistant.id))?.id).toBe(setup.id)

    await assistants.deleteAssistant(assistant.id)

    expect(await assistants.getAssistant(assistant.id)).toBeNull()
    expect(await assistants.knowledgeThread(assistant.id)).toBeNull()
    expect((await assistants.listAssistantTasks()).map((entry) => entry.id)).not.toContain(task.id)
    expect(await threads.getThread(ASSISTANT_SPACE_ID, setup.id)).toBeNull()
  })

  /**
   * An assistant whose clock is the whole assistant: its knowledge, its model and
   * its schedule live in the Getting started thread, so that thread is the only
   * thing its clock can run. Amebo had exactly this shape and silently lost its
   * daily run, first when the thread was hidden and then when the task listing
   * learned to skip setup threads.
   */
  async function makeKnowledgeOnlyAssistant(): Promise<{
    setup: Thread
    assistant: Assistant
  }> {
    const assistant = await assistants.createAssistant({
      name: 'Amebo',
      schedule: { cadence: 'weekdays', times: ['08:30'] },
      scheduleName: "Amebo's Roundup"
    })
    const setup = await threads.createThread({
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'Getting started',
      assistantId: assistant.id,
      assistantGettingStarted: true
    })
    return { setup, assistant }
  }

  it('runs an assistant that owns no task thread on its knowledge thread', async () => {
    const { setup, assistant } = await makeKnowledgeOnlyAssistant()
    // The task listing stays truthful: the authoring host is not a job.
    expect(await assistants.listAssistantTasks()).toEqual([])
    expect((await assistants.listAssistantClockTargets()).map((entry) => entry.id)).toEqual([
      setup.id
    ])
    expect(
      (await assistants.listAssistantClockTargetsFor(assistant.id)).map((entry) => entry.id)
    ).toEqual([setup.id])
  })

  it('keeps a hidden knowledge thread on its assistant clock', async () => {
    const { setup, assistant } = await makeKnowledgeOnlyAssistant()
    await assistants.setKnowledgeHidden(assistant.id, true)
    expect((await assistants.knowledgeThread(assistant.id))?.archived).toBe(true)
    // Hiding takes the row out of the sidebar's lists and nothing else.
    expect(await assistants.listAssistantTasks()).toEqual([])
    expect((await assistants.listAssistantClockTargets()).map((entry) => entry.id)).toEqual([
      setup.id
    ])
  })

  it('prefers a real task over the knowledge thread once the assistant owns one', async () => {
    const { assistant } = await makeKnowledgeOnlyAssistant()
    const task = await threads.createThread({
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'Triage the queue'
    })
    await assistants.assignTask(task.id, assistant.id)
    // A task is the job; the authoring host stops standing in for one.
    expect((await assistants.listAssistantClockTargets()).map((entry) => entry.id)).toEqual([
      task.id
    ])
  })

  it('keeps the knowledge roundup on the clock when every task is on demand', async () => {
    const { setup, assistant } = await makeKnowledgeOnlyAssistant()
    const onDemand = await threads.createThread({
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'Milogs 2.0 launch promo posts and videos'
    })
    await assistants.assignTask(onDemand.id, assistant.id)
    await assistants.setTaskScheduled(onDemand.id, false)
    // An on-demand task is still a listed task, but it is not a job the clock
    // owns, so the assistant keeps its own roundup on the clock.
    expect((await assistants.listAssistantTasks()).map((entry) => entry.id)).toContain(onDemand.id)
    expect((await assistants.listAssistantClockTargets()).map((entry) => entry.id)).toEqual([
      setup.id
    ])
    expect(
      (await assistants.listAssistantClockTargetsFor(assistant.id)).map((entry) => entry.id)
    ).toEqual([setup.id])
  })

  it('keeps on-demand tasks off the clock beside a scheduled one', async () => {
    const { assistant } = await makeKnowledgeOnlyAssistant()
    const onDemand = await threads.createThread({
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'On-demand chat'
    })
    const scheduled = await threads.createThread({
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'Scheduled job'
    })
    await assistants.assignTask(onDemand.id, assistant.id)
    await assistants.assignTask(scheduled.id, assistant.id)
    await assistants.setTaskScheduled(onDemand.id, false)
    expect((await assistants.listAssistantClockTargets()).map((entry) => entry.id)).toEqual([
      scheduled.id
    ])
  })

  it('lists only assistant-space tasks', async () => {
    const project = await new ProjectManager(db).createProject({ name: 'Real', path: '' })
    await threads.createThread({
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'Assistant task'
    })
    await threads.createThread({ projectId: project.id, providerId: 'pi', title: 'Project thread' })
    const tasks = await assistants.listAssistantTasks()
    expect(tasks).toHaveLength(1)
    expect(tasks[0].title).toBe('Assistant task')
  })

  it('records a task last run', async () => {
    const task = await threads.createThread({
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'Task'
    })
    await assistants.setTaskLastRun(task.id, 1_700_000_000_000)
    expect((await assistants.listAssistantTasks())[0].lastRunAt).toBe(1_700_000_000_000)
  })

  it("never lists an assistant's knowledge thread as a task on its clock", async () => {
    const assistant = await assistants.createAssistant({ name: 'Pildash' })
    await assistants.updateAssistant(assistant.id, {
      knowledge: 'Watch the product sites.',
      scheduled: true,
      schedule: { cadence: 'weekly', times: ['08:00'], weekdays: [1, 5] }
    })
    const setup = await threads.createThread({
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'Getting started',
      assistantGettingStarted: true
    })
    const task = await threads.createThread({
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'Why Google is not indexing milogs.app'
    })
    await assistants.assignTask(setup.id, assistant.id)
    await assistants.assignTask(task.id, assistant.id)

    // The authoring host is still owned and still reachable, just not a job.
    expect((await assistants.knowledgeThread(assistant.id))?.id).toBe(setup.id)
    expect((await assistants.listAssistantTasksFor(assistant.id)).map((entry) => entry.id)).toEqual(
      [task.id]
    )
  })

  it('takes one task off its assistant clock without touching the assistant', async () => {
    const assistant = await assistants.createAssistant({ name: 'Pildash' })
    await assistants.updateAssistant(assistant.id, {
      knowledge: 'Watch the product sites.',
      scheduled: true,
      schedule: { cadence: 'weekly', times: ['08:00'], weekdays: [1, 5] }
    })
    const kept = await threads.createThread({
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'Kept'
    })
    const paused = await threads.createThread({
      projectId: ASSISTANT_SPACE_ID,
      providerId: 'pi',
      title: 'Paused'
    })
    await assistants.assignTask(kept.id, assistant.id)
    await assistants.assignTask(paused.id, assistant.id)

    await assistants.setTaskScheduled(paused.id, false)

    // The task's own flag wins; the assistant and its sibling keep their clock.
    expect(await assistants.resolveTaskScheduled((await threads.getThreadById(paused.id))!)).toBe(
      false
    )
    expect(await assistants.resolveTaskScheduled((await threads.getThreadById(kept.id))!)).toBe(
      true
    )
    expect((await assistants.getAssistant(assistant.id))?.scheduled).toBe(true)

    // Resuming clears the override instead of pinning `true`.
    await assistants.setTaskScheduled(paused.id, null)
    expect(await assistants.resolveTaskScheduled((await threads.getThreadById(paused.id))!)).toBe(
      true
    )
  })
})
