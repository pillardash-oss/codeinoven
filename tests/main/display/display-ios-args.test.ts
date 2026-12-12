import { describe, expect, it } from 'vitest'
import {
  SIMCTL_PRIMARY_DISPLAY,
  simctlScreenshotArgs
} from '../../../src/main/display/display-ios-args'

/**
 * The arguments that read one simulator framebuffer. A device with an external
 * display refuses a capture that does not name one, and the refusal reaches the
 * panel as "Invalid argument" — a mirror that never paints on a device that is
 * alive. These assertions pin the selector's place in the command.
 */
describe('simctlScreenshotArgs', () => {
  it('asks for the plain capture a single-screen device needs', () => {
    expect(simctlScreenshotArgs('UDID-1', '/scratch/frame.png', null)).toEqual([
      'simctl',
      'io',
      'UDID-1',
      'screenshot',
      '--type=png',
      '--mask=ignored',
      '/scratch/frame.png'
    ])
  })

  it('names the device own screen before the operation', () => {
    expect(simctlScreenshotArgs('UDID-1', '/scratch/frame.png', SIMCTL_PRIMARY_DISPLAY)).toEqual([
      'simctl',
      'io',
      'UDID-1',
      '--display',
      'primary',
      'screenshot',
      '--type=png',
      '--mask=ignored',
      '/scratch/frame.png'
    ])
  })

  it('keeps the mask flag so a notched screenshot stays rectangular', () => {
    const args = simctlScreenshotArgs('UDID-1', '/scratch/frame.png', 'primary')
    expect(args).toContain('--mask=ignored')
    expect(args.at(-1)).toBe('/scratch/frame.png')
  })
})
