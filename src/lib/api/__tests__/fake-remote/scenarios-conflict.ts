/**
 * 通信ゴールデンのシナリオ: 競合（P0）の F 層（#375 / #360 PR 3a-1）
 *
 * test-matrix §4.1 の T02・T04〜T12・T14。`scenarios.ts` と同じ書き方（実物のストア・Push・Pull・競合解決を
 * 2 端末で通し、全リクエストとトースト・ダイアログ・最終状態を `__golden__/<id>.json` と比べる）。
 * 状態は「GitHub で動いている今の挙動が仕様」の特性化。直さない。食い違いはここに書き、PR で報告する。
 */
import { expect } from 'vitest'
import { Device, type World } from './device'
import {
  BASE_LEAVES,
  BASE_NOTES,
  GoldenRecorder,
  TOKENS,
  appFiles,
  seedBase,
  type SeedLeaf,
  type SeedNote,
} from './scenario-kit'
import { uiRecorder } from './ui-recorder'
import type { Scenario } from './scenarios'

/** 2 端末を作り、どちらも Pull して共通の基準にそろえる */
async function twoDevices(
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

const read = (world: World, path: string) => world.remote.fileText(`.agasteer/notes/${path}`)
const meta = (world: World) => JSON.parse(read(world, 'metadata.json')!)

/** 離れた行の編集を作るための 7 行のリーフ */
const LONG = 'l1\nl2\nl3\nl4\nl5\nl6\nl7\n'
const LONG_LEAVES: SeedLeaf[] = [
  { id: 'leaf-a', note: 'Work', title: 'a', content: LONG, order: 0 },
  { id: 'leaf-b', note: 'Work', title: 'b', content: 'b1\nb2\nb3\n', order: 1 },
  { id: 'leaf-c', note: 'Home', title: 'c', content: 'c1\nc2\nc3\n', order: 0 },
]
const THREE_NOTES: SeedNote[] = [...BASE_NOTES, { id: 'note-misc', name: 'Misc', order: 2 }]

/** ダイアログの選択肢（値）の並び */
function dialogOptions(): string[][] {
  return uiRecorder
    .peek()
    .flatMap((e) => (e.kind === 'dialog' && e.fn === 'choiceAsync' ? [e.options] : []))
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
]

export { BASE_LEAVES, seedBase, THREE_NOTES }
