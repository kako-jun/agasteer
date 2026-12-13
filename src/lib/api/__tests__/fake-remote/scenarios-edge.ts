/**
 * 通信ゴールデンのシナリオ: 競合まわりの端・故障の P0（#375 / #360 PR 3a-4）
 *
 * test-matrix §4.1 の T30・T40〜T43。`scenarios-resume.ts` と同じ書き方で、
 * 状態は「GitHub で動いている今の挙動が仕様」の特性化。直さない。
 */
import { expect, vi } from 'vitest'
import { PUSH_TIMEOUT_MS } from '../../../sync/constants'
import { getSyncTarget } from '../../../sync/sync-target'
import { Device, settle } from './device'
import {
  BASE_NOTES,
  GoldenRecorder,
  TOKENS,
  appFiles,
  fakeTimeoutTimers,
  pump,
  restoreTimeoutTimers,
  seedBase,
} from './scenario-kit'
import { uiRecorder } from './ui-recorder'
import { LONG_LEAVES, advanceRemote, dialogOptions, twoDevices } from './scenarios-conflict'
import type { Scenario } from './scenarios'

const nonGet = (d: Device) => d.calls.filter((c) => c.method !== 'GET')

export const EDGE_SCENARIOS: Scenario[] = [
  {
    id: 'T30',
    title: 'push-hang: Push は実は失敗＋リモートが先行 → 比較 → 自動マージ → 無人で再 Push',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T30', 'R6')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      await a.pull()
      await rec.mark('A が Pull')
      world.clock.advance(60_000)
      a.edit('b', 'b1\nFROM-A\nb3\n')
      // ref の更新が門で止まったまま、30 秒でタイムアウトする（更新は届かない＝実は失敗）
      const gate = world.remote.hold('updateRef')
      fakeTimeoutTimers()
      const hung = a.pushStart()
      await gate.arrived(1)
      await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS + 1)
      await pump(hung)
      restoreTimeoutTimers()
      await rec.mark('A が Push（ref の更新が止まってタイムアウト。リモートは動かない）')
      const base = world.remote.headOf()!
      advanceRemote(
        world,
        { '.agasteer/notes/Home/c.md': 'c1\nC-REMOTE\nc3\n' },
        'other device edits c'
      )
      const ahead = world.remote.headOf()!
      expect(ahead).not.toBe(base)
      // 止まっていた ref の更新が遅れて届く。リモートが先に進んでいるので 422 で拒否される（orphan の失敗。
      // 飛行中フラグは解除される）。復帰時の stale 判定は、救済されず stale・dirty のまま
      gate.releaseAll()
      await settle()
      const outcome = await a.recoverPushHang()
      await rec.mark('復帰（stale・dirty → push-hang の競合解決 → 自動マージ → 無人で再 Push）')
      expect(outcome).toBe('stale-dirty:merged')
      expect(dialogOptions()).toEqual([])
      expect(world.remote.fileText('.agasteer/notes/Work/b.md')).toBe('b1\nFROM-A\nb3\n')
      expect(world.remote.fileText('.agasteer/notes/Home/c.md')).toBe('c1\nC-REMOTE\nc3\n')
      expect(world.remote.getCommit(world.remote.headOf()!).parents).toEqual([ahead])
      expect(a.state().isDirty).toBe(false)
      return rec.finish([a])
    },
  },
  {
    id: 'T34-late-fail',
    title:
      'orphan の遅延失敗（422）: 基準の SHA は動かさず、飛行中フラグだけ解除。次の自動 Push は stale → 自動マージ → 再 Push',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T34-late-fail', 'S08・#387')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      await a.pull()
      await rec.mark('A が Pull')
      const base = world.remote.headOf()!
      world.clock.advance(60_000)
      a.edit('b', 'b1\nFROM-A\nb3\n')
      const gate = world.remote.hold('updateRef')
      fakeTimeoutTimers()
      const hung = a.pushStart()
      await gate.arrived(1)
      await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS + 1)
      await pump(hung)
      restoreTimeoutTimers()
      await rec.mark('A が Push（ref 更新が 30 秒止まってタイムアウト）')
      // その間に別の端末が先に着地する。止まっていた更新は遅れて届くが、非 fast-forward なので 422 で拒否される
      advanceRemote(
        world,
        { '.agasteer/notes/Home/c.md': 'c1\nC-REMOTE\nc3\n' },
        'other device edits c'
      )
      const ahead = world.remote.headOf()!
      gate.releaseAll()
      await settle()
      await rec.mark('止まっていた ref 更新が遅れて届き、422 で拒否される（orphan の遅延失敗）')
      expect(world.remote.headOf()).toBe(ahead)
      // 遅れて届いた更新の結果は、止まっていたリクエストの記録に残る（ゴールデンはリクエストだけを記録し、応答のステータスは出ないので、ここで確かめる）
      const patches = a.calls.filter((c) => c.method === 'PATCH')
      expect(patches.map((c) => c.status)).toEqual([422])
      expect(a.state().lastKnownCommitSha).toBe(base)
      expect(a.state().isDirty).toBe(true)
      await a.push({ unattended: true })
      await rec.mark('A の自動 Push（フラグは解除済み＝救済なし。stale → 自動マージ → 再 Push）')
      expect(dialogOptions()).toEqual([])
      expect(world.remote.fileText('.agasteer/notes/Work/b.md')).toBe('b1\nFROM-A\nb3\n')
      expect(world.remote.fileText('.agasteer/notes/Home/c.md')).toBe('c1\nC-REMOTE\nc3\n')
      expect(world.remote.getCommit(world.remote.headOf()!).parents).toEqual([ahead])
      return rec.finish([a])
    },
  },
  {
    id: 'T40-pull',
    title: 'tree が truncated（大規模）の Pull → treeTruncated で中止。端末には何も入らない',
    async run({ world, repoName }) {
      seedBase(world)
      world.remote.treeEntryLimit = 2
      const rec = new GoldenRecorder(world, 'T40-pull', 'U07')
      uiRecorder.recordDetails()
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      await a.pull()
      await rec.mark('A が Pull（tree が打ち切られる）')
      expect(nonGet(a)).toEqual([])
      expect(Object.keys(a.state().leaves)).toEqual([])
      return rec.finish([a])
    },
  },
  {
    id: 'T40-push',
    title: 'tree が truncated の Push（リモートが先行）→ 比較できず中止。何も書かない',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T40-push', 'U07')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      await a.push()
      await rec.mark('A が a を編集して Push')
      const head = world.remote.headOf()
      world.remote.treeEntryLimit = 2
      world.clock.advance(60_000)
      b.edit('b', 'b1\nFROM-B\nb3\n')
      uiRecorder.answerChoice('cancel')
      await b.push()
      await rec.mark('B が b を編集して Push（tree が打ち切られる）')
      expect(nonGet(b)).toEqual([])
      expect(world.remote.headOf()).toBe(head)
      expect(b.state().leaves['Work/b'].content).toBe('b1\nFROM-B\nb3\n')
      expect(b.state().isDirty).toBe(true)
      return rec.finish([a, b])
    },
  },
  {
    id: 'T41-stale',
    title: 'レート制限（stale 判定の段階）: 理由つきで中止し、解除後の Push は通る',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T41-stale', 'U07')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      await a.pull()
      await rec.mark('A が Pull')
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      world.remote.rateLimit('getRef', 1)
      await a.push()
      await rec.mark('A が Push（stale 判定の ref 取得がレート制限）')
      expect(nonGet(a)).toEqual([])
      expect(a.state().isDirty).toBe(true)
      await a.push()
      await rec.mark('A がもう一度 Push（解除後）')
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nA2\na3\n')
      expect(a.state().isDirty).toBe(false)
      return rec.finish([a])
    },
  },
  {
    id: 'T41-compare',
    title: 'レート制限（比較の段階）: 書き込みなしで止まり、解除後の Push は自動マージで通る',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T41-compare', 'U07')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      await a.push()
      await rec.mark('A が a を編集して Push')
      world.clock.advance(60_000)
      b.edit('b', 'b1\nFROM-B\nb3\n')
      world.remote.rateLimit('getTree', 1)
      uiRecorder.answerChoice('cancel')
      await b.push()
      await rec.mark('B が b を編集して Push（比較の tree 取得がレート制限）')
      expect(nonGet(b)).toEqual([])
      expect(b.state().isDirty).toBe(true)
      await b.push()
      await rec.mark('B がもう一度 Push（解除後。自動マージ → 再 Push）')
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nFROM-A\na3\n')
      expect(world.remote.fileText('.agasteer/notes/Work/b.md')).toBe('b1\nFROM-B\nb3\n')
      return rec.finish([a, b])
    },
  },
  {
    id: 'T41-push',
    title: 'レート制限（Push の書き込みの段階）: 失敗を知らせ dirty のまま。解除後の Push は通る',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T41-push', 'U07')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      await a.pull()
      await rec.mark('A が Pull')
      const head = world.remote.headOf()
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      world.remote.rateLimit('createTree', 1)
      await a.push()
      await rec.mark('A が Push（tree の作成がレート制限）')
      expect(world.remote.headOf()).toBe(head)
      expect(a.state().isDirty).toBe(true)
      await a.push()
      await rec.mark('A がもう一度 Push（解除後）')
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nA2\na3\n')
      expect(a.state().isDirty).toBe(false)
      return rec.finish([a])
    },
  },
  {
    id: 'T42',
    title: 'IndexedDB の保存失敗中のマージ → failed(save)。SHA・ベースライン・リモートは不変',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T42', 'U10')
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
      b.failLeafSaves(true)
      await b.push()
      b.failLeafSaves(false)
      await rec.mark('B が b を編集して Push（マージの保存が失敗）')
      expect(nonGet(b)).toEqual([])
      expect(world.remote.headOf()).toBe(head)
      expect(b.state().lastKnownCommitSha).toBe(before.lastKnownCommitSha)
      expect(b.state().leaves['Work/a'].content).toBe('a1\na2\na3\n')
      expect(b.state().isDirty).toBe(true)
      // 保存の失敗で、永続化側のキャッシュの記録は「欠けうる」のまま残る（次の起動で正常扱いにしない）
      b.enter()
      const persisted = JSON.parse(localStorage.getItem('agasteer') ?? '{}')
      // 永続化のキーは保存キー（GitHub は `owner/repo`、GitLab はホストつき。#384）
      expect(persisted.byRepo?.[getSyncTarget({ repoName }).key!]?.cacheBroken).toBe(true)
      return rec.finish([a, b])
    },
  },
  {
    id: 'T43',
    title: 'IME 変換中のリーフにはマージ結果を反映しない',
    async run({ world, repoName }) {
      world.remote.seed([appFiles(BASE_NOTES, LONG_LEAVES, 1)], 'seed: long leaf')
      const rec = new GoldenRecorder(world, 'T43', 'U11')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.edit('a', 'A1\nl2\nl3\nl4\nl5\nl6\nl7\n')
      await a.push()
      await rec.mark('A が a を編集して Push')
      const head = world.remote.headOf()
      world.clock.advance(60_000)
      b.edit('a', 'l1\nl2\nl3\nl4\nl5\nl6\nB7\n')
      b.startComposing('a')
      uiRecorder.answerChoice('cancel')
      await b.push()
      await rec.mark('B が同じリーフの別の行を編集し、変換中のまま Push')
      expect(world.remote.headOf()).toBe(head)
      expect(b.state().leaves['Work/a'].content).toBe('l1\nl2\nl3\nl4\nl5\nl6\nB7\n')
      return rec.finish([a, b])
    },
  },
]
