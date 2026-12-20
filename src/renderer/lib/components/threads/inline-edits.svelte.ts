const key = 'cio:show-edits-inline'
class InlineEdits {
  enabled = $state(typeof localStorage !== 'undefined' && localStorage.getItem(key) === '1')
  set = (enabled: boolean) => {
    localStorage.setItem(key, enabled ? '1' : '0')
    this.enabled = enabled
  }
}
export const inlineEdits = new InlineEdits()
