/** テスト用: PreviewView の leaf prop をリアクティブに差し替えるための $state ホルダー */
export function createReactiveLeaf<T extends { content: string }>(initial: T): T {
  const leaf = $state(initial)
  return leaf
}
