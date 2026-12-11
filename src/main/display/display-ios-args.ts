/**
 * The `simctl` arguments for one framebuffer read.
 *
 * Kept apart from the capture adapter so the one thing that broke a mirror can be
 * asserted without spawning a process: the order of `simctl`'s own arguments. The
 * display selector belongs to the operation (`simctl io <device> [--display X]
 * screenshot`), and a device that has an external display refuses a capture that
 * does not name one — with the last stderr line "Invalid argument", which is why
 * the panel simply never painted.
 */
export const SIMCTL_PRIMARY_DISPLAY = 'primary'

export function simctlScreenshotArgs(udid: string, file: string, display: string | null): string[] {
  return [
    'simctl',
    'io',
    udid,
    ...(display ? ['--display', display] : []),
    'screenshot',
    '--type=png',
    '--mask=ignored',
    file
  ]
}
