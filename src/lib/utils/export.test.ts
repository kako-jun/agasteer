/**
 * buildNotesZip のパス（#372）: ノート名が `.` / `..` でも ZIP のエントリが notes/ の外へ出ない
 */
import { describe, expect, it } from 'vitest'
import JSZip from 'jszip'

const storageBacking = new Map<string, string>()
;(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => storageBacking.get(k) ?? null,
  setItem: (k: string, v: string) => void storageBacking.set(k, v),
  removeItem: (k: string) => void storageBacking.delete(k),
  clear: () => storageBacking.clear(),
  key: (i: number) => Array.from(storageBacking.keys())[i] ?? null,
  get length() {
    return storageBacking.size
  },
}

const { buildNotesZip } = await import('./export')

const EXPECTED_NORMAL = [
  '.agasteer/',
  '.agasteer/archive/',
  '.agasteer/archive/.gitkeep',
  '.agasteer/notes/',
  '.agasteer/notes/.gitkeep',
  '.agasteer/notes/Parent/',
  '.agasteer/notes/Parent/.gitkeep',
  '.agasteer/notes/Parent/Child/',
  '.agasteer/notes/Parent/Child/.gitkeep',
  '.agasteer/notes/Parent/Child/T.md',
  '.agasteer/notes/metadata.json',
  'EXPORT_INFO.txt',
]
const options = { gitPolicyLine: '', infoFooterLine: '' }

let lastZip: JSZip

async function entries(
  notes: Parameters<typeof buildNotesZip>[0],
  leaves: Parameters<typeof buildNotesZip>[1],
  archiveNotes: Parameters<typeof buildNotesZip>[4] = [],
  archiveLeaves: Parameters<typeof buildNotesZip>[5] = []
) {
  const r = await buildNotesZip(notes, leaves, undefined, options, archiveNotes, archiveLeaves)
  expect(r.success).toBe(true)
  const zip = await JSZip.loadAsync(await r.blob!.arrayBuffer())
  lastZip = zip
  return Object.keys(zip.files)
}

describe('buildNotesZip のエントリ名', () => {
  it('通常のノート名は従来どおり', async () => {
    const names = await entries(
      [
        { id: 'p', name: 'Parent', order: 0 },
        { id: 'c', name: 'Child', parentId: 'p', order: 0 },
      ],
      [{ id: 'l', noteId: 'c', title: 'T', content: 'x', updatedAt: 0, order: 0 }]
    )
    const meta = JSON.parse(await lastZip.file('.agasteer/notes/metadata.json')!.async('string'))
    expect(Object.keys(meta.notes).sort()).toEqual(['Parent', 'Parent/Child'])
    expect(Object.keys(meta.leaves)).toEqual(['Parent/Child/T.md'])
    expect([...names].sort()).toEqual(EXPECTED_NORMAL)
  })

  it('ノート名が . / .. のとき、エントリに . / .. の要素が入らない（home / archive）', async () => {
    const mk = () => [
      { id: 'p', name: '..', order: 0 },
      { id: 'c', name: '.', parentId: 'p', order: 0 },
    ]
    const lf = [{ id: 'l', noteId: 'c', title: 'T', content: 'x', updatedAt: 0, order: 0 }]
    const names = await entries(mk(), lf, mk(), lf)
    expect(names).toContain('.agasteer/notes/--/-/T.md')
    expect(names).toContain('.agasteer/archive/--/-/T.md')
    for (const n of names) {
      for (const seg of n.split('/')) {
        expect(seg).not.toBe('.')
        expect(seg).not.toBe('..')
      }
    }
  })
})
