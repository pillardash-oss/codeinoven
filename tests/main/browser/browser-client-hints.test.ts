import { describe, expect, it } from 'vitest'
import {
  coherentClientHintHeaders,
  highEntropyHintValues,
  type ClientHintIdentity
} from '../../../src/main/browser/browser-service/browser-client-hints'

const identity: ClientHintIdentity = {
  chromeVersion: '156.0.8078.159',
  platform: 'darwin',
  platformVersion: '15.6.0',
  architecture: 'arm',
  bitness: '64',
  model: '',
  wow64: false
}

describe('browser client hints', () => {
  it('supplies the full coherent Chrome identity on every request', () => {
    const rewritten = coherentClientHintHeaders({ 'User-Agent': 'chrome' }, identity)
    expect(rewritten).not.toBeNull()
    expect(rewritten?.['Sec-CH-UA']).toBe(
      '"Google Chrome";v="156", "Chromium";v="156", "Not_A Brand";v="24"'
    )
    expect(rewritten?.['Sec-CH-UA-Mobile']).toBe('?0')
    expect(rewritten?.['Sec-CH-UA-Platform']).toBe('"macOS"')
    expect(rewritten?.['Sec-CH-UA-Arch']).toBe('"arm"')
    expect(rewritten?.['Sec-CH-UA-Bitness']).toBe('"64"')
    expect(rewritten?.['Sec-CH-UA-Full-Version']).toBe('"156.0.8078.159"')
    expect(rewritten?.['Sec-CH-UA-Full-Version-List']).toBe(
      '"Google Chrome";v="156.0.8078.159", "Chromium";v="156.0.8078.159", "Not_A Brand";v="24"'
    )
    expect(rewritten?.['Sec-CH-UA-Platform-Version']).toBe('"15.6.0"')
  })

  it('reports machine facts a Chrome would report', () => {
    expect(highEntropyHintValues(identity)).toMatchObject({
      'sec-ch-ua-arch': '"arm"',
      'sec-ch-ua-bitness': '"64"',
      'sec-ch-ua-model': '""',
      'sec-ch-ua-platform-version': '"15.6.0"',
      'sec-ch-ua-wow64': '?0'
    })
  })
})
