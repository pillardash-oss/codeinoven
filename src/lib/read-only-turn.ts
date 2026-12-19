export function supportsReadOnlyTurn(harnessId: string, remote: boolean): boolean {
  return !remote && (harnessId === 'opencode' || harnessId === 'claude-code')
}
