/**
 * archive-fetch（#423）: 実際の recordDiag・schema・log-store・fake-indexeddb を通して、
 * 保存された記録から data が欠落しないこと
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.resetModules()
})
afterEach(() => vi.unstubAllGlobals())

describe('archive-fetch の保存', () => {
  it('schema を通った後も全項目が実 IndexedDB に残る', async () => {
    const { buildEntry } = await import('./schema')
    const { appendDiagEntry, readDiagEntries } = await import('./log-store')
    const data = {
      result: 'ok',
      scope: 'notes',
      httpStatus: 200,
      rateLimited: false,
      wanted: 35,
      extracted: 35,
      matched: 0,
    }
    const entry = buildEntry('archive-fetch', data, 1)
    expect(entry).not.toBeNull()
    await appendDiagEntry(entry!)
    const saved = await readDiagEntries()
    expect(saved).toHaveLength(1)
    expect(saved[0].kind).toBe('archive-fetch')
    expect(saved[0].data).toEqual(data)
  })
})
