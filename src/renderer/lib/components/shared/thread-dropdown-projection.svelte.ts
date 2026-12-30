import type { BrowserViewBounds } from '$shared/ipc-contract'
import { NativeDockController } from '$lib/native-dock-controller.svelte'
import { browserVisibility } from '$lib/stores/browser-visibility.svelte'

/**
 * Draw one dropdown menu surface over a native browser page.
 *
 * A browser page (including the composition the video editor plays) is a
 * native `WebContentsView` that the compositor paints above every DOM node, so
 * no `z-index` can raise a menu above it. While the menu overlaps a native
 * view it is instead drawn by the shared overlay window in the bounded panel
 * form, the same way selection menus and tooltips are. Every press on the
 * projected copy is reported back and re-dispatched to the menu's own rows, so
 * the bits-ui handlers and the menu state stay in this document.
 *
 * When the projection cannot draw it, the menu's rectangle is published as an
 * occlusion so the page steps aside and the source menu remains readable. A
 * menu that does not overlap a native view is untouched and stays in this
 * window, where it is instant and faithful.
 */
export function createThreadMenuProjection(label: string, dismiss: () => void) {
  const id = `thread-menu-${label}-${crypto.randomUUID()}`
  let element = $state<HTMLElement | null>(null)
  let bounds = $state<BrowserViewBounds | null>(null)
  const native = new NativeDockController(
    id,
    () => {},
    () => bounds ?? { x: 0, y: 0, width: 1, height: 1 },
    false,
    {
      panel: true,
      onHover: () => {},
      onDismiss: dismiss,
      onCommit: () => {},
      // The menu owns a nested submenu trigger, whose own popup is projected by
      // its separate content controller rather than carried in this frame.
      requireCompleteProjection: false
    }
  )
  const enabled = $derived(
    element !== null &&
      bounds !== null &&
      browserVisibility.canUseNativeDock &&
      !native.failed &&
      browserVisibility.overlapsNative(bounds)
  )
  function mount(node: HTMLElement): () => void {
    element = node
    const cleanup = native.mount(node)
    // The last measured rectangle lives outside the reactive state so the
    // effect that mounts this projection never tracks `bounds`: writing it
    // would rerun that effect, whose cleanup would tear the projection down
    // only for the next run to mount it again.
    let measured: BrowserViewBounds | null = null
    const measure = (): void => {
      const rect = node.getBoundingClientRect()
      if (rect.width < 1 || rect.height < 1) return
      const next = { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
      if (
        measured &&
        measured.x === next.x &&
        measured.y === next.y &&
        measured.width === next.width &&
        measured.height === next.height
      ) {
        return
      }
      measured = next
      bounds = next
    }
    const resized = new ResizeObserver(measure)
    resized.observe(node)
    // Floating UI moves the menu by writing its transform onto the element or
    // its wrapper when the anchor changes or a collision flips it.
    const moved = new MutationObserver(measure)
    moved.observe(node, { attributes: true, attributeFilter: ['style'] })
    if (node.parentElement) {
      moved.observe(node.parentElement, { attributes: true, attributeFilter: ['style'] })
    }
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, true)
    const frame = requestAnimationFrame(measure)
    measure()
    return () => {
      resized.disconnect()
      moved.disconnect()
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', measure, true)
      cancelAnimationFrame(frame)
      cleanup()
      if (element === node) element = null
      measured = null
      bounds = null
    }
  }
  $effect(() => {
    if (!element || !bounds) {
      native.update(false, { x: 0, y: 0, width: 1, height: 1 })
      return
    }
    native.update(enabled, bounds)
  })
  $effect(() => {
    if (!element || !bounds || enabled) return
    browserVisibility.publishOcclusion(id, bounds)
    return () => browserVisibility.clearOcclusion(id)
  })
  return {
    mount,
    get ready(): boolean {
      return native.ready
    }
  }
}
