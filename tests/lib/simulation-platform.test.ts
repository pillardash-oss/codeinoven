import { describe, expect, it } from 'vitest'
import { simulationPlatform } from '$shared/simulation-tools'

/**
 * A model names the device it is holding, not always the enum member. Reading the
 * aliases is what keeps a correct request from arriving as "invalid arguments".
 */
describe('simulationPlatform', () => {
  it('reads the two platforms the schema asks for', () => {
    expect(simulationPlatform('android')).toBe('android')
    expect(simulationPlatform('ios')).toBe('ios')
  })

  it('reads the words a model uses for the same two platforms', () => {
    expect(simulationPlatform('iOS')).toBe('ios')
    expect(simulationPlatform(' iPhone ')).toBe('ios')
    expect(simulationPlatform('ipad')).toBe('ios')
    expect(simulationPlatform('ios-simulator')).toBe('ios')
    expect(simulationPlatform('iOS Simulator')).toBe('ios')
    expect(simulationPlatform('emulator')).toBe('android')
    expect(simulationPlatform('Android Emulator')).toBe('android')
    expect(simulationPlatform('adb')).toBe('android')
  })

  it('answers null for anything else, so the caller can say what is accepted', () => {
    expect(simulationPlatform('visionos')).toBeNull()
    expect(simulationPlatform('')).toBeNull()
    expect(simulationPlatform(undefined)).toBeNull()
    expect(simulationPlatform(7)).toBeNull()
  })
})
