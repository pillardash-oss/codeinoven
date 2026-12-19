import { invoke } from '$lib/ipc.svelte'
import type { PromptAttachment, PromptReference, ThreadSettings } from '$shared/types'

interface PlanTurn {
  id: string
  request: string
  answer: string
  error: string
}

export class ComposerPlan {
  active = $state(false)
  pending = $state(false)
  turns = $state<PlanTurn[]>([])
  private id?: string

  constructor(private readonly key: string) {
    this.active = typeof localStorage !== 'undefined' && localStorage.getItem(key) === '1'
  }

  select(active: boolean): void {
    if (active) localStorage.setItem(this.key, '1')
    else localStorage.removeItem(this.key)
    this.active = active
  }

  close = (): void => {
    if (this.id) void invoke('agent:closeTemporaryChat', this.id)
  }

  async ask(
    project: string,
    thread: string,
    settings: ThreadSettings,
    text: string,
    files: PromptAttachment[],
    references: readonly PromptReference[]
  ): Promise<void> {
    if (!this.active || this.pending) return
    this.pending = true
    this.id ??= `plan-${crypto.randomUUID()}`
    const id = crypto.randomUUID()
    const request = [text, ...files.map((file) => file.filename)].filter(Boolean).join('\n')
    this.turns.push({ id, request, answer: '', error: '' })
    const turn = this.turns[this.turns.length - 1]
    try {
      const reply = await invoke(
        'agent:sendTemporaryPrompt',
        project,
        thread,
        this.id,
        $state.snapshot(settings),
        text,
        $state.snapshot(files),
        $state.snapshot([...references]),
        undefined,
        undefined,
        undefined
      )
      turn.answer = reply.parts
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('\n\n')
        .trim()
      if (!turn.answer) throw new Error('No plan returned. Try again.')
    } catch (reason) {
      turn.error = reason instanceof Error ? reason.message : String(reason)
    } finally {
      this.pending = false
    }
  }
}
