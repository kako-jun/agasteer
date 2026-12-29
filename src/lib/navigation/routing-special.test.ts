// @vitest-environment jsdom
/**
 * #452: ノートに属さない場所（オフラインリーフ・優先段落・メディア）もパスで表せる。
 */
import { describe, expect, it } from 'vitest'
import { buildPath, resolvePath } from './routing'
import { createOfflineLeaf } from '../utils/offline'
import { createPriorityLeaf } from '../utils/priority'

describe('ノートに属さない場所のパス (#452)', () => {
  it.each([
    [createOfflineLeaf(''), 'edit', ':offline', 'offline', false],
    [createOfflineLeaf(''), 'preview', ':offline:preview', 'offline', true],
    [createPriorityLeaf([]), 'preview', ':priority', 'priority', false],
    [null, 'media', ':media', 'media', false],
  ])('%#: 往復できる', (leaf, view, path, type, isPreview) => {
    expect(buildPath(null, leaf, [], view)).toBe(path)
    expect(resolvePath(path, [], [])).toMatchObject({ type, isPreview, world: 'home' })
  })

  it('アーカイブ側はワールドの接頭辞が付く', () => {
    const path = buildPath(null, createOfflineLeaf(''), [], 'edit', 'archive')
    expect(path).toBe('archive::offline')
    expect(resolvePath(path, [], [])).toMatchObject({ type: 'offline', world: 'archive' })
  })
})
