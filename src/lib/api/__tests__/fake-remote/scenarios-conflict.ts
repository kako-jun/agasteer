/**
 * 通信ゴールデンのシナリオ: 競合（P0）の F 層（#375 / #360 PR 3a-1）
 *
 * test-matrix §4.1 の T02・T04〜T12・T14。`scenarios.ts` と同じ書き方（実物のストア・Push・Pull・競合解決を
 * 2 端末で通し、全リクエストとトースト・ダイアログ・最終状態を `__golden__/<id>.json` と比べる）。
 * 状態は「GitHub で動いている今の挙動が仕様」の特性化。直さない。食い違いはここに書き、PR で報告する。
 */
import { expect, vi } from 'vitest'
import { MERGE_HEAD_CHECK_TIMEOUT_MS, MERGE_MAX_AUTO_ATTEMPTS } from '../../../sync/constants'
import { Device, settle, type World } from './device'
import {
  BASE_LEAVES,
  BASE_NOTES,
  GoldenRecorder,
  TOKENS,
  appFiles,
  fakeTimeoutTimers,
  pump,
  restoreTimeoutTimers,
  seedBase,
  type SeedLeaf,
  type SeedNote,
} from './scenario-kit'
import { uiRecorder } from './ui-recorder'
import type { Scenario } from './scenarios'

/** 2 端末を作り、どちらも Pull して共通の基準にそろえる */
export async function twoDevices(
  world: World,
  repoName: string,
  rec: GoldenRecorder
): Promise<[Device, Device]> {
  // 競合の種類・対象は詳細欄に出る。このファイルのシナリオは詳細欄まで固定する
  uiRecorder.recordDetails()
  const a = await Device.create(world, 'A', TOKENS.A, repoName)
  const b = await Device.create(world, 'B', TOKENS.B, repoName)
  await a.pull()
  await b.pull()
  await rec.mark('A・B が Pull（共通の基準）')
  return [a, b]
}

export const read = (world: World, path: string) => world.remote.fileText(`.agasteer/notes/${path}`)
export const meta = (world: World) => JSON.parse(read(world, 'metadata.json')!)

/** 離れた行の編集を作るための 7 行のリーフ */
const LONG = 'l1\nl2\nl3\nl4\nl5\nl6\nl7\n'
export const LONG_LEAVES: SeedLeaf[] = [
  { id: 'leaf-a', note: 'Work', title: 'a', content: LONG, order: 0 },
  { id: 'leaf-b', note: 'Work', title: 'b', content: 'b1\nb2\nb3\n', order: 1 },
  { id: 'leaf-c', note: 'Home', title: 'c', content: 'c1\nc2\nc3\n', order: 0 },
]
const THREE_NOTES: SeedNote[] = [...BASE_NOTES, { id: 'note-misc', name: 'Misc', order: 2 }]

/** リモートの先頭にコミットを 1 つ足す（アプリを通さずリモートが進む）。値が null のファイルは消す */
export function advanceRemote(
  world: World,
  edits: Record<string, string | null>,
  message: string
): void {
  const head = world.remote.headOf()!
  const files: Record<string, string> = {}
  for (const path of world.remote.files(head).keys()) files[path] = world.remote.fileText(path)!
  for (const [path, text] of Object.entries(edits)) {
    if (text === null) delete files[path]
    else files[path] = text
  }
  world.remote.seed([files], message)
}

/**
 * 競合の比較が終わって、マージを反映する直前の「リモート HEAD の確認」（`getRef`）で `fn` を呼ぶ
 * （n 回目の確認 = 1 から数える）。比較は `getTree` で始まるので、`getTree` の後の最初の `getRef` がそれ。
 * 反映前の確認より前の stale 判定の `getRef` には反応しない（Push が書き込む `createTree` の後も数えない）。
 * アプリ側では `applyConflictMerge`（`conflict-merge.ts`）の `fetchHeadWithTimeout` → `fetchRemoteHeadSha`
 * が、この `getRef` を呼ぶ。返り値の関数で外す
 */
function onHeadCheck(world: World, fn: (n: number) => void): () => void {
  let armed = false
  let n = 0
  const offTree = world.remote.onBefore('getTree', () => {
    armed = true
  })
  // 反映後の Push が tree を読んでから書き込む（`createTree`）までは、確認ではない
  const offWrite = world.remote.onBefore('createTree', () => {
    armed = false
  })
  const offRef = world.remote.onBefore('getRef', () => {
    if (!armed) return
    armed = false
    fn(++n)
  })
  return () => {
    offTree()
    offWrite()
    offRef()
  }
}

/** ダイアログの選択肢（値）の並び */
export function dialogOptions(): string[][] {
  return uiRecorder.shownDialogs()
}

export const CONFLICT_SCENARIOS: Scenario[] = [
  {
    id: 'T02',
    title: '同じファイルの離れた行を双方が編集 → 自動マージ（本文に双方が残る）',
    async run({ world, repoName }) {
      world.remote.seed([appFiles(BASE_NOTES, LONG_LEAVES, 1)], 'seed: long leaf')
      const rec = new GoldenRecorder(world, 'T02', 'C02')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.edit('a', 'A1\nl2\nl3\nl4\nl5\nl6\nl7\n')
      await a.push()
      await rec.mark('A が a の 1 行目を編集して Push')
      const aHead = world.remote.headOf()!
      world.clock.advance(60_000)
      b.edit('a', 'l1\nl2\nl3\nl4\nl5\nl6\nB7\n')
      await b.push()
      await rec.mark('B が a の 7 行目を編集して Push（stale → 行単位で自動マージ → 再 Push）')
      const merged = 'A1\nl2\nl3\nl4\nl5\nl6\nB7\n'
      expect(read(world, 'Work/a.md')).toBe(merged)
      expect(b.state().leaves['Work/a'].content).toBe(merged)
      expect(world.remote.getCommit(world.remote.headOf()!).parents).toEqual([aHead])
      expect(dialogOptions()).toEqual([])
      return rec.finish([a, b])
    },
  },
  {
    id: 'T04-pull',
    title: 'ローカル削除×リモート編集 → deleteEdit。「Pull」を選ぶと編集が戻る',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T04-pull', 'C08')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      await a.push()
      await rec.mark('A が a を編集して Push')
      world.clock.advance(60_000)
      b.deleteLeaf('a')
      uiRecorder.answerChoice('pull', 'pull')
      await b.push()
      await rec.mark('B が a を削除して Push（stale → deleteEdit → 「Pull」→ Pull）')
      expect(read(world, 'Work/a.md')).toBe('a1\nFROM-A\na3\n')
      expect(b.state().leaves['Work/a']?.content).toBe('a1\nFROM-A\na3\n')
      return rec.finish([a, b])
    },
  },
  {
    id: 'T04-push',
    title: 'ローカル削除×リモート編集 → deleteEdit。「Push」を選ぶと削除が通る（履歴に残る）',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T04-push', 'C08・S15')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      await a.push()
      await rec.mark('A が a を編集して Push')
      const aHead = world.remote.headOf()!
      world.clock.advance(60_000)
      b.deleteLeaf('a')
      uiRecorder.answerChoice('push')
      await b.push()
      await rec.mark('B が a を削除して Push（stale → deleteEdit → 「Push」→ 上書き）')
      expect(read(world, 'Work/a.md')).toBeNull()
      expect(meta(world).leaves['Work/a.md']).toBeUndefined()
      expect(world.remote.history()).toContain(aHead)
      expect(world.remote.fileText('.agasteer/notes/Work/a.md', aHead)).toBe('a1\nFROM-A\na3\n')
      return rec.finish([a, b])
    },
  },
  {
    id: 'T05-pull',
    title: 'リモート削除×ローカル編集 → deleteEdit。「Pull」を選ぶと削除が取り込まれる',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T05-pull', 'C09')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.deleteLeaf('a')
      await a.push()
      await rec.mark('A が a を削除して Push')
      world.clock.advance(60_000)
      b.edit('a', 'a1\nFROM-B\na3\n')
      uiRecorder.answerChoice('pull', 'pull')
      await b.push()
      await rec.mark('B が a を編集して Push（stale → deleteEdit → 「Pull」→ Pull）')
      expect(read(world, 'Work/a.md')).toBeNull()
      expect(b.state().leaves['Work/a']).toBeUndefined()
      return rec.finish([a, b])
    },
  },
  {
    id: 'T05-push',
    title: 'リモート削除×ローカル編集 → deleteEdit。「Push」を選ぶと編集が残る',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T05-push', 'C09・S15')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.deleteLeaf('a')
      await a.push()
      await rec.mark('A が a を削除して Push')
      world.clock.advance(60_000)
      b.edit('a', 'a1\nFROM-B\na3\n')
      uiRecorder.answerChoice('push')
      await b.push()
      await rec.mark('B が a を編集して Push（stale → deleteEdit → 「Push」→ 上書き）')
      expect(read(world, 'Work/a.md')).toBe('a1\nFROM-B\na3\n')
      return rec.finish([a, b])
    },
  },
  {
    id: 'T06',
    title: 'ローカル削除のみ → 削除がリモートに反映される（聞かずに自動マージ）',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T06', 'C10')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.edit('b', 'b1\nB-FROM-A\nb3\n')
      await a.push()
      await rec.mark('A が b を編集して Push')
      world.clock.advance(60_000)
      b.deleteLeaf('a')
      await b.push()
      await rec.mark('B が a を削除して Push（stale → 自動マージ → 再 Push）')
      expect(read(world, 'Work/a.md')).toBeNull()
      expect(meta(world).leaves['Work/a.md']).toBeUndefined()
      expect(read(world, 'Work/b.md')).toBe('b1\nB-FROM-A\nb3\n')
      expect(dialogOptions()).toEqual([])
      return rec.finish([a, b])
    },
  },
  {
    id: 'T07',
    title: 'リモート削除のみ → 取り込み＋トースト、ローカルの別編集は残る',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T07', 'C11')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.deleteLeaf('a')
      await a.push()
      await rec.mark('A が a を削除して Push')
      world.clock.advance(60_000)
      b.edit('b', 'b1\nB2\nb3\n')
      await b.push()
      await rec.mark('B が b を編集して Push（stale → 自動マージ → 再 Push）')
      expect(b.state().leaves['Work/a']).toBeUndefined()
      expect(b.state().leaves['Work/b'].content).toBe('b1\nB2\nb3\n')
      expect(read(world, 'Work/a.md')).toBeNull()
      expect(read(world, 'Work/b.md')).toBe('b1\nB2\nb3\n')
      expect(dialogOptions()).toEqual([])
      return rec.finish([a, b])
    },
  },
  {
    id: 'T08',
    title: '同一リーフで改名（片側）＋本文編集（他方）→ 両方残る',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T08', 'C15・G15')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.renameLeaf('a', 'a-renamed')
      await a.push()
      await rec.mark('A が a を a-renamed に改名して Push')
      world.clock.advance(60_000)
      b.edit('a', 'a1\nB2\na3\n')
      await b.push()
      await rec.mark('B が a の本文を編集して Push（stale → 自動マージ → 再 Push）')
      expect(read(world, 'Work/a.md')).toBeNull()
      expect(read(world, 'Work/a-renamed.md')).toBe('a1\nB2\na3\n')
      expect(meta(world).leaves['Work/a-renamed.md'].id).toBe('leaf-a')
      expect(dialogOptions()).toEqual([])
      return rec.finish([a, b])
    },
  },
  {
    id: 'T09',
    title: '同一リーフで移動（片側）＋本文編集（他方）→ 両方残る',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T09', 'C16・G15')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.moveLeaf('a', 'Home')
      await a.push()
      await rec.mark('A が a を Home へ移動して Push')
      world.clock.advance(60_000)
      b.edit('a', 'a1\nB2\na3\n')
      await b.push()
      await rec.mark('B が a の本文を編集して Push（stale → 自動マージ → 再 Push）')
      expect(read(world, 'Work/a.md')).toBeNull()
      expect(read(world, 'Home/a.md')).toBe('a1\nB2\na3\n')
      expect(meta(world).leaves['Home/a.md'].id).toBe('leaf-a')
      expect(dialogOptions()).toEqual([])
      return rec.finish([a, b])
    },
  },
  {
    id: 'T10',
    title: '双方が別の名前に改名 → attribute / name の競合ダイアログ（どちらも失われない）',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T10', 'C14')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.renameLeaf('a', 'from-A')
      await a.push()
      await rec.mark('A が a を from-A に改名して Push')
      const head = world.remote.headOf()
      world.clock.advance(60_000)
      b.renameLeaf('a', 'from-B')
      uiRecorder.answerChoice('cancel')
      await b.push()
      await rec.mark(
        'B が a を from-B に改名して Push（stale → attribute/name の競合 → キャンセル）'
      )
      expect(world.remote.headOf()).toBe(head)
      expect(read(world, 'Work/from-A.md')).toBe('a1\na2\na3\n')
      expect(b.state().leaves['Work/from-B'].content).toBe('a1\na2\na3\n')
      expect(b.calls.filter((c) => c.method !== 'GET')).toEqual([])
      return rec.finish([a, b])
    },
  },
  {
    id: 'T11',
    title: '別ノートへの移動が双方で食い違う → attribute / location の競合ダイアログ',
    async run({ world, repoName }) {
      world.remote.seed([appFiles(THREE_NOTES, BASE_LEAVES, 1)], 'seed: three notes')
      const rec = new GoldenRecorder(world, 'T11', 'C16')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.moveLeaf('a', 'Home')
      await a.push()
      await rec.mark('A が a を Home へ移動して Push')
      const head = world.remote.headOf()
      world.clock.advance(60_000)
      b.moveLeaf('a', 'Misc')
      uiRecorder.answerChoice('cancel')
      await b.push()
      await rec.mark(
        'B が a を Misc へ移動して Push（stale → attribute/location の競合 → キャンセル）'
      )
      expect(world.remote.headOf()).toBe(head)
      expect(read(world, 'Home/a.md')).toBe('a1\na2\na3\n')
      expect(b.state().leaves['Misc/a'].content).toBe('a1\na2\na3\n')
      return rec.finish([a, b])
    },
  },
  {
    id: 'T12',
    title: '別 ID の同名新規ファイル → pathCollision の競合ダイアログ',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T12', 'C19')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.addLeaf('Work', 'memo', 'memo-from-A\n', 'leaf-memo-a')
      await a.push()
      await rec.mark('A が memo を追加して Push')
      const head = world.remote.headOf()
      world.clock.advance(60_000)
      b.addLeaf('Work', 'memo', 'memo-from-B\n', 'leaf-memo-b')
      uiRecorder.answerChoice('cancel')
      await b.push()
      await rec.mark(
        'B が同名の memo（別 ID）を追加して Push（stale → pathCollision → キャンセル）'
      )
      expect(world.remote.headOf()).toBe(head)
      expect(read(world, 'Work/memo.md')).toBe('memo-from-A\n')
      expect(b.state().leaves['Work/memo'].content).toBe('memo-from-B\n')
      return rec.finish([a, b])
    },
  },
  {
    id: 'T12-sanitized',
    title: 'サニタイズ後の同名（`TODO: x` と `TODO- x`）も pathCollision',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T12-sanitized', 'C20')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.addLeaf('Work', 'TODO: x', 'todo-from-A\n', 'leaf-todo-a')
      await a.push()
      await rec.mark('A が「TODO: x」を追加して Push')
      const head = world.remote.headOf()
      world.clock.advance(60_000)
      b.addLeaf('Work', 'TODO- x', 'todo-from-B\n', 'leaf-todo-b')
      uiRecorder.answerChoice('cancel')
      await b.push()
      await rec.mark('B が「TODO- x」を追加して Push（stale → pathCollision → キャンセル）')
      expect(world.remote.headOf()).toBe(head)
      expect(b.state().leaves['Work/TODO- x'].content).toBe('todo-from-B\n')
      return rec.finish([a, b])
    },
  },
  {
    id: 'T14-conflict',
    title: 'Priority バッジが双方で別 → 競合ダイアログ',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T14-conflict', 'C23')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.setPriorityBadge('star', '#ff0000')
      await a.push()
      await rec.mark('A が Priority のバッジを設定して Push')
      const head = world.remote.headOf()
      world.clock.advance(60_000)
      b.setPriorityBadge('heart', '#0000ff')
      uiRecorder.answerChoice('cancel')
      await b.push()
      await rec.mark('B が別のバッジを設定して Push（stale → バッジの競合 → キャンセル）')
      expect(world.remote.headOf()).toBe(head)
      expect(meta(world).leaves['__priority__']?.badgeIcon).toBe('star')
      return rec.finish([a, b])
    },
  },
  {
    id: 'T14-oneside',
    title: 'Priority バッジが片側のみ → 採用される（聞かずに自動マージ）',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T14-oneside', 'C23')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.setPriorityBadge('star', '#ff0000')
      await a.push()
      await rec.mark('A が Priority のバッジを設定して Push')
      world.clock.advance(60_000)
      b.edit('b', 'b1\nB2\nb3\n')
      await b.push()
      await rec.mark('B が b を編集して Push（stale → 自動マージ → 再 Push）')
      expect(meta(world).leaves['__priority__']?.badgeIcon).toBe('star')
      expect(read(world, 'Work/b.md')).toBe('b1\nB2\nb3\n')
      expect(dialogOptions()).toEqual([])
      return rec.finish([a, b])
    },
  },
  {
    id: 'T15',
    title: '未 Push のアーカイブ移動×リモートの home 編集 → 両立（アーカイブの内容が消えない）',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T15', '#332 D')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.edit('b', 'b1\nFROM-A\nb3\n')
      await a.push()
      await rec.mark('A が b を編集して Push')
      world.clock.advance(60_000)
      await b.archiveLeaf('a')
      await rec.mark(
        'B が a をアーカイブへ移動（まだ Push しない。アーカイブは最後に同期したコミットで読む）'
      )
      await b.push()
      await rec.mark('B が Push（stale → アーカイブも含めて自動マージ → 再 Push）')
      expect(read(world, 'Work/a.md')).toBeNull()
      expect(world.remote.fileText('.agasteer/archive/Work/a.md')).toBe('a1\na2\na3\n')
      expect(read(world, 'Work/b.md')).toBe('b1\nFROM-A\nb3\n')
      expect(b.archiveState()).toEqual({ 'Work/a': 'a1\na2\na3\n' })
      expect(dialogOptions()).toEqual([])
      return rec.finish([a, b])
    },
  },
  {
    id: 'T16',
    title: 'アーカイブ使用端末の Push で、他端末が追加したアーカイブの内容が巻き戻らない',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T16', '#332 D・G20')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      await b.archiveLeaf('b')
      await b.push()
      await rec.mark('B（アーカイブ使用）が b をアーカイブへ移して Push')
      world.clock.advance(60_000)
      await a.pull()
      await a.archiveLeaf('a')
      await a.push()
      await rec.mark(
        'A が Pull し、a をアーカイブへ移して Push（アーカイブは A の追加ぶんを足して送る）'
      )
      expect(world.remote.fileText('.agasteer/archive/Work/a.md')).toBe('a1\na2\na3\n')
      expect(world.remote.fileText('.agasteer/archive/Work/b.md')).toBe('b1\nb2\nb3\n')
      world.clock.advance(60_000)
      b.edit('c', 'c1\nC-B\nc3\n')
      await b.push()
      await rec.mark('B が c を編集して Push（stale → アーカイブも含めて自動マージ → 再 Push）')
      // B は A の追加（a）を知らないまま Push したが、リモートのアーカイブは巻き戻らない
      expect(world.remote.fileText('.agasteer/archive/Work/a.md')).toBe('a1\na2\na3\n')
      expect(world.remote.fileText('.agasteer/archive/Work/b.md')).toBe('b1\nb2\nb3\n')
      expect(b.archiveState()).toEqual({ 'Work/a': 'a1\na2\na3\n', 'Work/b': 'b1\nb2\nb3\n' })
      expect(dialogOptions()).toEqual([])
      return rec.finish([a, b])
    },
  },
  {
    id: 'T17',
    title: 'アーカイブ未使用端末の Push は、リモートのアーカイブを残す',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T17', 'G20')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      await b.archiveLeaf('b')
      await b.push()
      await rec.mark('B が b をアーカイブへ移して Push')
      world.clock.advance(60_000)
      a.edit('c', 'c1\nC-A\nc3\n')
      await a.push()
      await rec.mark(
        'A（アーカイブを一度も開いていない）が c を編集して Push（stale → Home だけ自動マージ → 再 Push）'
      )
      expect(world.remote.fileText('.agasteer/archive/Work/b.md')).toBe('b1\nb2\nb3\n')
      expect(read(world, 'Work/b.md')).toBeNull()
      expect(read(world, 'Home/c.md')).toBe('c1\nC-A\nc3\n')
      expect(dialogOptions()).toEqual([])
      return rec.finish([a, b])
    },
  },
  {
    id: 'T18',
    title: 'metadata.json に ID の無いファイルが基準にある → 判定不能（untracked）のダイアログ',
    async run({ world, repoName }) {
      world.remote.seed(
        [{ ...appFiles(BASE_NOTES, BASE_LEAVES, 1), '.agasteer/notes/Work/stray.md': 'stray\n' }],
        'seed: untracked file'
      )
      const rec = new GoldenRecorder(world, 'T18', 'U05')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      await a.push()
      await rec.mark('A が a を編集して Push')
      const head = world.remote.headOf()
      world.clock.advance(60_000)
      b.edit('b', 'b1\nFROM-B\nb3\n')
      uiRecorder.answerChoice('cancel')
      await b.push()
      await rec.mark(
        'B が b を編集して Push（stale → 判定不能 untracked → ダイアログ → キャンセル）'
      )
      expect(dialogOptions()).toEqual([['pull', 'push', 'cancel']])
      expect(world.remote.headOf()).toBe(head)
      expect(b.calls.filter((c) => c.method !== 'GET')).toEqual([])
      return rec.finish([a, b])
    },
  },
  {
    id: 'T19-merge',
    title: 'リモートの metadata.json が壊れている → 比較は判定不能（metadataInvalid）のダイアログ',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T19-merge', 'U05・#332')
      const [a, b] = await twoDevices(world, repoName, rec)
      advanceRemote(
        world,
        { '.agasteer/notes/metadata.json': '{ "version": 1, ' },
        'broken metadata'
      )
      const head = world.remote.headOf()
      world.clock.advance(60_000)
      b.edit('b', 'b1\nFROM-B\nb3\n')
      uiRecorder.answerChoice('cancel')
      await b.push()
      await rec.mark(
        'B が b を編集して Push（stale → リモートの metadata.json が壊れている → ダイアログ → キャンセル）'
      )
      expect(world.remote.headOf()).toBe(head)
      expect(dialogOptions()).toEqual([['pull', 'push', 'cancel']])
      expect(b.calls.filter((c) => c.method !== 'GET')).toEqual([])
      expect(b.state().leaves['Work/b'].content).toBe('b1\nFROM-B\nb3\n')
      return rec.finish([a, b])
    },
  },
  {
    id: 'T19-pull-broken',
    title:
      'リモートの metadata.json が（ファイルとして）壊れている → Pull は本文だけ取り込み、構造は手元を引き継いで警告し、次の Push が直す（#394）',
    async run({ world, repoName }) {
      // Priority のバッジを持つ基準（壊れた Pull でもバッジが残ることを見るため）
      const files = appFiles(BASE_NOTES, BASE_LEAVES, 1)
      const m = JSON.parse(files['.agasteer/notes/metadata.json'])
      m.leaves['__priority__'] = {
        id: '__priority__',
        updatedAt: 0,
        order: 0,
        badgeIcon: 'star',
        badgeColor: '#ff0000',
      }
      files['.agasteer/notes/metadata.json'] = JSON.stringify(m, null, 2)
      world.remote.seed([files], 'seed: priority badge')
      const rec = new GoldenRecorder(world, 'T19-pull-broken', 'U05・#332・#394')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      await a.pull()
      await rec.mark('A が Pull')
      const before = a.state()
      const idsBefore = {
        notes: Object.fromEntries(a.stores.notes.value.map((n) => [n.name, n.id])),
        leaves: Object.fromEntries(a.stores.leaves.value.map((l) => [l.title, l.id])),
      }
      expect(a.stores.metadata.value.leaves['__priority__']?.badgeIcon).toBe('star')
      // リモートの本文も動かす（壊れた metadata.json でも、本文はリモートから取り込まれる）
      advanceRemote(
        world,
        {
          '.agasteer/notes/metadata.json': 'not json',
          '.agasteer/notes/Home/c.md': 'c1\nC-REMOTE\nc3\n',
        },
        'broken metadata'
      )
      await a.pull()
      const pullEvents = [...uiRecorder.peek()]
      await rec.mark('A が Pull（リモートの metadata.json が JSON でない）')
      // #394: blob の SHA が tree と一致するのに JSON として読めないとき（ファイル自体が壊れている）、
      // Pull は止めずに成功にする。本文だけをリモートから取り込み、ノート・リーフの ID・order・バッジは
      // 手元のものを引き継ぐ（パスで対応づける）。構造が静かに初期化されることはない
      expect(a.state().lastKnownCommitSha).toBe(world.remote.headOf())
      expect(a.stores.metadata.value.leaves['__priority__']?.badgeIcon).toBe('star')
      expect(a.stores.metadata.value.leaves['__priority__']?.badgeColor).toBe('#ff0000')
      expect(a.state().notes).toEqual(before.notes)
      expect(a.state().leaves['Work/a'].order).toBe(0)
      expect(a.state().leaves['Work/b'].order).toBe(1)
      expect(a.state().leaves['Home/c'].order).toBe(0)
      expect(a.state().leaves['Home/c'].content).toBe('c1\nC-REMOTE\nc3\n')
      expect(Object.keys(a.state().leaves).sort()).toEqual(['Home/c', 'Work/a', 'Work/b'])
      expect({
        notes: Object.fromEntries(a.stores.notes.value.map((n) => [n.name, n.id])),
        leaves: Object.fromEntries(a.stores.leaves.value.map((l) => [l.title, l.id])),
      }).toEqual(idsBefore)
      // 成功トーストの代わりに警告トースト（ダイアログは出さない）
      expect(pullEvents.filter((e) => e.kind === 'toast').map((e) => e.message)).toEqual([
        'toast.pullStart',
        'github.pullMetadataRepaired',
      ])
      expect(pullEvents.some((e) => e.kind === 'toast' && e.variant === 'warning')).toBe(true)
      expect(dialogOptions()).toEqual([])
      // 次の Push が metadata.json を、手元の構造で正しい内容に書き直す
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      await a.push()
      await rec.mark('A が a を編集して Push（metadata.json が手元の構造で書き直される）')
      const repaired = meta(world)
      expect(repaired.leaves['__priority__']).toMatchObject({
        badgeIcon: 'star',
        badgeColor: '#ff0000',
      })
      expect(repaired.notes.Work).toMatchObject({ id: idsBefore.notes.Work, order: 0 })
      expect(repaired.notes.Home).toMatchObject({ id: idsBefore.notes.Home, order: 1 })
      expect(repaired.leaves['Work/a.md']).toMatchObject({ id: idsBefore.leaves.a, order: 0 })
      expect(repaired.leaves['Work/b.md']).toMatchObject({ id: idsBefore.leaves.b, order: 1 })
      expect(repaired.leaves['Home/c.md']).toMatchObject({ id: idsBefore.leaves.c, order: 0 })
      expect(read(world, 'Work/a.md')).toBe('a1\nFROM-A\na3\n')
      return rec.finish([a])
    },
  },
  {
    id: 'T19-pull-unreadable',
    title: 'metadata.json の取得が失敗する → Pull は既定値で成功にせず、手元は不変',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T19-pull-unreadable', 'U05・#332')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      await a.pull()
      await rec.mark('A が Pull')
      const before = a.state()
      advanceRemote(world, { '.agasteer/notes/Home/c.md': 'c1\nC-REMOTE\nc3\n' }, 'remote moves')
      // Pull が最初に読む blob（metadata.json）だけを 500 にする
      world.remote.failNext('getBlob', 500)
      await a.pull()
      await rec.mark('A が Pull（metadata.json の取得が 500）')
      // 配列の並びは問わない（order の値が同じなら同じ）。失敗した Pull は何も変えない
      const sorted = (st: ReturnType<Device['state']>) => ({
        ...st,
        notes: [...st.notes].sort((x, y) => x.order - y.order),
      })
      expect(sorted(a.state())).toEqual(sorted(before))
      return rec.finish([a])
    },
  },
  {
    id: 'T20',
    title: '比較の途中でリモートが進む → changed → stale 判定からやり直して反映',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T20', 'U08')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      await a.push()
      await rec.mark('A が a を編集して Push')
      world.clock.advance(60_000)
      b.edit('b', 'b1\nFROM-B\nb3\n')
      let checks = 0
      const off = onHeadCheck(world, (n) => {
        checks = n
        if (n === 1)
          advanceRemote(
            world,
            { '.agasteer/notes/Home/c.md': 'c1\nC-REMOTE\nc3\n' },
            'remote moves during compare'
          )
      })
      await b.push()
      off()
      await rec.mark(
        'B が b を編集して Push（比較の途中でリモートが進む → やり直して自動マージ → 再 Push）'
      )
      expect(read(world, 'Work/a.md')).toBe('a1\nFROM-A\na3\n')
      expect(read(world, 'Work/b.md')).toBe('b1\nFROM-B\nb3\n')
      // 反映前の確認は 2 回（1 回目はリモートが進んでいて `changed`、2 回目で反映）
      expect(checks).toBe(2)
      expect(read(world, 'Home/c.md')).toBe('c1\nC-REMOTE\nc3\n')
      expect(b.state().leaves['Home/c'].content).toBe('c1\nC-REMOTE\nc3\n')
      expect(dialogOptions()).toEqual([])
      return rec.finish([a, b])
    },
  },
  {
    id: 'T21-5xx',
    title: '反映前の HEAD 確認が 5xx → mergeFailed。ストアも Push も不変',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T21-5xx', 'U10')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      await a.push()
      await rec.mark('A が a を編集して Push')
      const head = world.remote.headOf()
      world.clock.advance(60_000)
      b.edit('b', 'b1\nFROM-B\nb3\n')
      await b.flush()
      const before = b.state()
      const off = onHeadCheck(world, () => world.remote.failNext('getRef', 500))
      await b.push()
      off()
      await rec.mark('B が b を編集して Push（比較のあと HEAD 確認が 500 → 反映せず中止）')
      expect(world.remote.headOf()).toBe(head)
      expect(b.calls.filter((c) => c.method !== 'GET')).toEqual([])
      const { isStale: _s, ...after } = b.state()
      const { isStale: _t, ...was } = before
      expect(after).toEqual(was)
      expect(b.state().lastKnownCommitSha).toBe(before.lastKnownCommitSha)
      return rec.finish([a, b])
    },
  },
  {
    id: 'T21-timeout',
    title: '反映前の HEAD 確認が応答しない（タイムアウト）→ mergeFailed。ストアも Push も不変',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T21-timeout', 'U10')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      await a.push()
      await rec.mark('A が a を編集して Push')
      const head = world.remote.headOf()
      world.clock.advance(60_000)
      b.edit('b', 'b1\nFROM-B\nb3\n')
      await b.flush()
      const before = b.state()
      let fired = false
      const off = onHeadCheck(world, () => {
        fired = true
        world.remote.dropResponse('getRef', 'hang')
      })
      fakeTimeoutTimers()
      try {
        const hung = b.pushStart()
        // 比較が終わって HEAD 確認の応答が止まるまで、0ms の偽タイマーを回す（時刻は進めない）。
        // 回数でなく実時間（`performance.now`。`Date` は偽の時計）で上限を切る
        const startedAt = performance.now()
        while (!fired && performance.now() - startedAt < 30_000) {
          await vi.advanceTimersByTimeAsync(0)
          await settle(1)
        }
        expect(fired).toBe(true)
        await vi.advanceTimersByTimeAsync(MERGE_HEAD_CHECK_TIMEOUT_MS + 1)
        await pump(hung)
      } finally {
        off()
        restoreTimeoutTimers()
      }
      await rec.mark('B が b を編集して Push（比較のあと HEAD 確認が応答しない → 10 秒で中止）')
      expect(world.remote.headOf()).toBe(head)
      expect(b.calls.filter((c) => c.method !== 'GET')).toEqual([])
      expect(b.state().lastKnownCommitSha).toBe(before.lastKnownCommitSha)
      expect(b.state().leaves['Work/b'].content).toBe('b1\nFROM-B\nb3\n')
      return rec.finish([a, b])
    },
  },
  {
    id: 'T22-ok',
    title: '変化し続けるリモート: 2 回変わっても 3 回目の試行で反映できる（上限の手前）',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T22-ok', 'U09')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      await a.push()
      await rec.mark('A が a を編集して Push')
      world.clock.advance(60_000)
      b.edit('b', 'b1\nFROM-B\nb3\n')
      let checks = 0
      const off = onHeadCheck(world, (n) => {
        checks = n
        if (n <= MERGE_MAX_AUTO_ATTEMPTS - 1) {
          advanceRemote(
            world,
            { '.agasteer/notes/Home/c.md': `c1\nC-REMOTE-${n}\nc3\n` },
            `remote moves ${n}`
          )
        }
      })
      await b.push()
      off()
      await rec.mark(
        'B が b を編集して Push（反映前の確認で 2 回リモートが進む → 3 回目で反映 → 再 Push）'
      )
      expect(checks).toBe(MERGE_MAX_AUTO_ATTEMPTS)
      expect(read(world, 'Home/c.md')).toBe('c1\nC-REMOTE-2\nc3\n')
      expect(read(world, 'Work/b.md')).toBe('b1\nFROM-B\nb3\n')
      expect(dialogOptions()).toEqual([])
      return rec.finish([a, b])
    },
  },
  {
    id: 'T22-limit',
    title: '変化し続けるリモート: 試行が上限（3 回）に達すると keepsChanging のダイアログに戻る',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T22-limit', 'U09')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      await a.push()
      await rec.mark('A が a を編集して Push')
      world.clock.advance(60_000)
      b.edit('b', 'b1\nFROM-B\nb3\n')
      await b.flush()
      const before = b.state()
      let checks = 0
      const off = onHeadCheck(world, (n) => {
        checks = n
        advanceRemote(
          world,
          { '.agasteer/notes/Home/c.md': `c1\nC-REMOTE-${n}\nc3\n` },
          `remote moves ${n}`
        )
      })
      uiRecorder.answerChoice('cancel')
      await b.push()
      off()
      await rec.mark(
        'B が b を編集して Push（反映前の確認のたびにリモートが進む → 3 回で諦めてダイアログ → キャンセル）'
      )
      expect(checks).toBe(MERGE_MAX_AUTO_ATTEMPTS)
      expect(dialogOptions()).toEqual([['pull', 'push', 'cancel']])
      expect(b.calls.filter((c) => c.method !== 'GET')).toEqual([])
      expect(b.state().leaves['Work/b'].content).toBe('b1\nFROM-B\nb3\n')
      expect(b.state().lastKnownCommitSha).toBe(before.lastKnownCommitSha)
      return rec.finish([a, b])
    },
  },
]
