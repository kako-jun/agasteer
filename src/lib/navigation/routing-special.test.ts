// @vitest-environment jsdom
/**
 * #452: ノートに属さない場所（オフラインリーフ・優先段落・メディア）もパスで表せる。
 */
import { describe, expect, it } from 'vitest'
import { buildPath, resolvePath } from './routing'
import { createOfflineLeaf } from '../utils/offline'
import { createPriorityLeaf } from '../utils/priority'
import type { Leaf, Note } from '../types'

describe('ノートに属さない場所のパス (#452)', () => {
  it.each([
    [createOfflineLeaf(''), 'edit', '>offline', 'offline', false],
    [createOfflineLeaf(''), 'preview', '>offline:preview', 'offline', true],
    [createPriorityLeaf([]), 'preview', '>priority', 'priority', false],
    [null, 'media', '>media', 'media', false],
  ])('%#: 往復できる', (leaf, view, path, type, isPreview) => {
    expect(buildPath(null, leaf, [], view)).toBe(path)
    expect(resolvePath(path, [], [])).toMatchObject({ type, isPreview, world: 'home' })
  })

  it('アーカイブ側はワールドの接頭辞が付く', () => {
    const path = buildPath(null, createOfflineLeaf(''), [], 'edit', 'archive')
    expect(path).toBe('archive:>offline')
    expect(resolvePath(path, [], [])).toMatchObject({ type: 'offline', world: 'archive' })
  })
})

describe('名前を含むパス (#452)', () => {
  const root = (name: string) => ({ id: name, name, order: 0 }) as Note
  const leaf = { id: 'l1', noteId: 'n', title: 'a%20b', content: '', order: 0 } as Leaf

  it('%XX を含む名前は、そのままの名前で解決する', () => {
    const notes = [{ id: 'n', name: 'c%41', order: 0 } as Note]
    expect(resolvePath(buildPath(notes[0], leaf, notes, 'edit'), notes, [leaf]).leaf).toBe(leaf)
  })

  it.each([':offline', ':priority', ':media', 'offline'])(
    'ルートノート名が %s でも、ノートとして解決する',
    (name) => {
      const note = root(name)
      expect(resolvePath(buildPath(note, null, [note], 'note'), [note], []).note).toBe(note)
    }
  )

  it('一覧（view=note）は、保持しているリーフをパスに入れない', () => {
    const note = root('仕事')
    expect(buildPath(note, { ...leaf, noteId: note.id }, [note], 'note')).toBe('仕事')
  })
})
