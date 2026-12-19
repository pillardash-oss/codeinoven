import { SvelteMap } from 'svelte/reactivity'

const modes = new SvelteMap<string, boolean>()

export function composerReadOnly(projectId: string, threadId: string): boolean {
  const key = `cio:plan:${projectId}:${threadId}`
  return (
    modes.get(key) ?? (typeof localStorage !== 'undefined' && localStorage.getItem(key) === '1')
  )
}

export function setComposerReadOnly(projectId: string, threadId: string, value: boolean): void {
  const key = `cio:plan:${projectId}:${threadId}`
  modes.set(key, value)
  if (typeof localStorage === 'undefined') return
  if (value) localStorage.setItem(key, '1')
  else localStorage.removeItem(key)
}
