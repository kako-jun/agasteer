/**
 * 通信ゴールデンのシナリオ: 競合・復帰まわりの P0（#375 / #360 PR 3a-3）
 *
 * test-matrix §4.1 の T25・T26・T28・T32〜T36。`scenarios-conflict.ts` と同じ書き方で、
 * 状態は「GitHub で動いている今の挙動が仕様」の特性化。直さない。
 */
import { expect, vi } from 'vitest'
import { PUSH_TIMEOUT_MS } from '../../../sync/constants'
import { Device, settle } from './device'
import {
  GoldenRecorder,
  TOKENS,
  fakeTimeoutTimers,
  pump,
  restoreTimeoutTimers,
  seedBase,
} from './scenario-kit'
import { uiRecorder } from './ui-recorder'
import { advanceRemote, dialogOptions, twoDevices } from './scenarios-conflict'
import type { Scenario } from './scenarios'

const nonGet = (d: Device) => d.calls.filter((c) => c.method !== 'GET')

export const RESUME_SCENARIOS: Scenario[] = [
  {
    id: 'T25-stale',
    title: 'stale-push の「Push」（上書き）: 同じダイアログは再び出ない。先行コミットは履歴に残る',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T25-stale', 'S15（G18）')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      await a.push()
      await rec.mark('A が a の 2 行目を編集して Push')
      const aHead = world.remote.headOf()!
      world.clock.advance(60_000)
      b.edit('a', 'a1\nFROM-B\na3\n')
      uiRecorder.answerChoice('push')
      await b.push()
      await rec.mark('B が同じ行を編集して Push（stale → 衝突 → 「Push」→ 上書きで続行）')
      expect(dialogOptions()).toEqual([['pull', 'push', 'cancel']])
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nFROM-B\na3\n')
      expect(world.remote.history()).toContain(aHead)
      expect(b.state().lastKnownCommitSha).toBe(world.remote.headOf())
      return rec.finish([a, b])
    },
  },
  {
    id: 'T25-pull-dirty',
    title:
      'pull-dirty の「Push」: Push 本体の入口の stale-push は聞き直さない（ダイアログは 1 回。#399）。Push のあとの Pull は noRemoteChanges のトーストだけ',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T25-pull-dirty', 'S15（G18）・T101')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      await a.push()
      await rec.mark('A が a の 2 行目を編集して Push')
      world.clock.advance(60_000)
      b.edit('a', 'a1\nFROM-B\na3\n')
      uiRecorder.answerChoice('push')
      await b.pull()
      await rec.mark(
        'B が同じ行を編集して Pull（pull-dirty → 「Push」→ Push 本体は聞き直さず送る → Pull）'
      )
      // pull-dirty（Pull・Push・キャンセル）で「Push」を選ぶと、pushToGitHub に pull-dirty で見たリモート HEAD を渡す。
      // 入口の stale 判定が同じ HEAD で自動マージもできない（同じ行の競合）ときは、選択済みなので stale-push の
      // ダイアログを出さず手元を優先して送る（#399）。そのあとの Pull のやり直しは「リモートに変更なし」のトーストだけ
      expect(dialogOptions()).toEqual([['pull', 'push', 'cancel']])
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nFROM-B\na3\n')
      return rec.finish([a, b])
    },
  },
  {
    id: 'T26',
    title: 'pull-dirty で自動マージ: Pull 完了扱い。Push は走らず、手元の変更は dirty のまま',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T26', 'R4')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      await a.push()
      await rec.mark('A が a を編集して Push')
      const head = world.remote.headOf()
      world.clock.advance(60_000)
      b.edit('b', 'b1\nFROM-B\nb3\n')
      await b.pull()
      await rec.mark('B が b を編集して Pull（pull-dirty → 自動マージ）')
      expect(dialogOptions()).toEqual([])
      expect(nonGet(b)).toEqual([])
      expect(world.remote.headOf()).toBe(head)
      const st = b.state()
      expect(st.leaves['Work/a'].content).toBe('a1\nFROM-A\na3\n')
      expect(st.leaves['Work/b'].content).toBe('b1\nFROM-B\nb3\n')
      expect(st.isDirty).toBe(true)
      expect(st.lastKnownCommitSha).toBe(head)
      return rec.finish([a, b])
    },
  },
  {
    id: 'T28-merge',
    title: 'startup-dirty: dirty な手元で起動 → 自動マージ（ダイアログなし・Push なし）',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T28-merge', 'R5')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      await a.push()
      await rec.mark('A が a を編集して Push')
      world.clock.advance(60_000)
      b.edit('b', 'b1\nFROM-B\nb3\n')
      await b.pullStartup()
      await rec.mark('B（b を編集済みで未 Push）が起動して Pull（startup-dirty → 自動マージ）')
      expect(dialogOptions()).toEqual([])
      expect(nonGet(b)).toEqual([])
      const st = b.state()
      expect(st.leaves['Work/a'].content).toBe('a1\nFROM-A\na3\n')
      expect(st.leaves['Work/b'].content).toBe('b1\nFROM-B\nb3\n')
      expect(st.isDirty).toBe(true)
      return rec.finish([a, b])
    },
  },
  {
    id: 'T28-cancel',
    title:
      'startup-dirty: 衝突 → 2 択（Push first なし）。キャンセルで手元を保持し、onCancel が呼ばれる',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T28-cancel', 'R5')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      await a.push()
      await rec.mark('A が a を編集して Push')
      world.clock.advance(60_000)
      b.edit('a', 'a1\nFROM-B\na3\n')
      let cancelled = 0
      uiRecorder.answerChoice('cancel')
      await b.pullStartup(async () => {
        cancelled++
      })
      await rec.mark('B が同じ行を編集したまま起動して Pull（startup-dirty → 衝突 → キャンセル）')
      expect(dialogOptions()).toEqual([['pull', 'cancel']])
      expect(cancelled).toBe(1)
      expect(nonGet(b)).toEqual([])
      expect(b.state().leaves['Work/a'].content).toBe('a1\nFROM-B\na3\n')
      expect(b.state().isDirty).toBe(true)
      return rec.finish([a, b])
    },
  },
  {
    id: 'T32',
    title:
      'ref の遅延（#316）: Push 成功後の ref 読みが古い親を返しても、コミット取得で自分の Push の実在と親が確認できれば衝突ダイアログは出ず、次の Push は兄弟コミットを作らない',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T32', 'S07・#316')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      await a.pull()
      await rec.mark('A が Pull')
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      // 実機ログ（2026-12-21）の順序: Push 成功 → 直後の ref-verify が古い親を返す →
      // 約 26 秒後の stale 判定でも古い親のまま → 再試行は成功し、その親は自分の Push。
      // ここでは遅延の読み回数を多めにし、stale 判定の時点でも ref が古いままにする
      world.remote.refReadLag(2)
      await a.push()
      await rec.mark('A が Push（直後の ref の読みは 2 回、古い値を返す）')
      const first = world.remote.headOf()!
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\nA3\n')
      await a.push()
      await rec.mark('A がもう一度 Push（stale 判定は古い親を見るが、コミット取得で確認して続行）')
      // #316 修正前はここで衝突ダイアログ（pull / push / cancel）が出た。修正後は出ない
      expect(dialogOptions()).toEqual([])
      expect(world.remote.getCommit(world.remote.headOf()!).parents).toEqual([first])
      expect(a.state().lastKnownCommitSha).toBe(world.remote.headOf())
      expect(a.state().isDirty).toBe(false)
      return rec.finish([a])
    },
  },
  {
    id: 'T32-conflict',
    title:
      'ref の遅延の救済は実競合を省かない（#316）: リモートが別の端末の未知のコミットへ進んでいれば、従来どおり衝突ダイアログが出る',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T32-conflict', 'S07・#316')
      const [a, b] = await twoDevices(world, repoName, rec)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      await a.push()
      await rec.mark('A が Push（この Push 成功が A の保持 SHA の由来になる）')
      world.clock.advance(60_000)
      await b.pull()
      b.edit('a', 'a1\nFROM-B\na3\n')
      await b.push()
      await rec.mark(
        'B が A の Push を取り込んでから同じ行を編集して Push（A にとって未知のコミットへ前進）'
      )
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      uiRecorder.answerChoice('push')
      await a.push()
      await rec.mark('A が同じ行を編集して Push（未知の前進なので確認は省かれない）')
      expect(dialogOptions()).toEqual([['pull', 'push', 'cancel']])
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nFROM-A\na3\n')
      expect(a.state().lastKnownCommitSha).toBe(world.remote.headOf())
      return rec.finish([a, b])
    },
  },
  {
    id: 'T32-poll-catchup',
    title:
      'ref の遅延（#316）: コミット取得で確認できないときはポーリングで ref を読み直し、追いついたら衝突ダイアログなしで Push が通る',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T32-poll-catchup', 'S07・#316')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      await a.pull()
      await rec.mark('A が Pull')
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      // ref の読みは Push 成功後しばらく古い親を返す（読み直しで順に追いつく）
      world.remote.refReadLag(3)
      await a.push()
      await rec.mark('A が Push（直後の ref の読みは古い値を返す）')
      const first = world.remote.headOf()!
      // コミット取得は 1 回失敗させ、別経路の確認では決まらずポーリングに入ることにする
      world.remote.failNext('getCommit', 500)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\nA3\n')
      await a.push()
      await rec.mark('A がもう一度 Push（コミット取得は失敗し、ポーリングで ref が追いついて続行）')
      expect(dialogOptions()).toEqual([])
      expect(world.remote.getCommit(world.remote.headOf()!).parents).toEqual([first])
      expect(a.state().lastKnownCommitSha).toBe(world.remote.headOf())
      expect(a.state().isDirty).toBe(false)
      return rec.finish([a])
    },
  },
  {
    id: 'T32-poll-advanced',
    title:
      'ref の遅延（#316）: ポーリング中にリモートが別の未知コミットへ進んだら従来の stale として扱い、自動マージで取り込んで Push が通る',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T32-poll-advanced', 'S07・#316')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      await a.pull()
      await rec.mark('A が Pull')
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      world.remote.refReadLag(99)
      await a.push()
      await rec.mark('A が Push（ref の読みは古い親を返し続ける）')
      const first = world.remote.headOf()!
      // ポーリング中の ref 読み直し（コミット取得が終わった後の最初の getRef）の直前に、
      // リモートを別のコミットへ進める。遅れの読みもここで解除する
      const baseCommits = world.remote.opCounts.get('getCommit') ?? 0
      let advanced = false
      const off = world.remote.onBefore('getRef', () => {
        if (advanced) return
        if ((world.remote.opCounts.get('getCommit') ?? 0) <= baseCommits) return
        advanced = true
        advanceRemote(
          world,
          { '.agasteer/notes/Home/c.md': 'c1\nFROM-REMOTE\nc3\n' },
          'remote moves'
        )
        world.remote.refReadLag(0)
      })
      world.remote.failNext('getCommit', 500)
      world.clock.advance(60_000)
      a.edit('b', 'b1\nFROM-A\nb3\n')
      await a.push()
      off()
      await rec.mark(
        'A がもう一度 Push（ポーリング中にリモートが進み、stale として自動マージして続行）'
      )
      expect(advanced).toBe(true)
      expect(dialogOptions()).toEqual([])
      // リモートの変更（c）と自分の変更（b）の両方が残る
      expect(world.remote.fileText('.agasteer/notes/Home/c.md')).toBe('c1\nFROM-REMOTE\nc3\n')
      expect(world.remote.fileText('.agasteer/notes/Work/b.md')).toBe('b1\nFROM-A\nb3\n')
      expect(world.remote.getCommit(world.remote.headOf()!).parents).not.toEqual([first])
      expect(a.state().lastKnownCommitSha).toBe(world.remote.headOf())
      return rec.finish([a])
    },
  },
  {
    id: 'T32-poll-unresolved',
    title:
      'ref の遅延（#316）: ポーリングしても予算（40 秒）内に追いつかなければ check_failed で Push を中止し、リモートは変わらない',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T32-poll-unresolved', 'S07・#316')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      await a.pull()
      await rec.mark('A が Pull')
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      world.remote.refReadLag(99)
      await a.push()
      await rec.mark('A が Push（ref の読みは古い親を返し続ける）')
      const first = world.remote.headOf()!
      world.remote.failNext('getCommit', 500)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\nA3\n')
      const baseCommits = world.remote.opCounts.get('getCommit') ?? 0
      const pending = a.pushStart()
      // ポーリングに入った（コミット取得が走った）ことを確認してから、時計を予算の向こうへ進める。
      // 進めるまでは実時間の sleep（2 秒間隔）で読み直しが続く
      for (
        let i = 0;
        i < 200 && (world.remote.opCounts.get('getCommit') ?? 0) <= baseCommits;
        i++
      ) {
        await new Promise((r) => setTimeout(r, 50))
      }
      expect(world.remote.opCounts.get('getCommit') ?? 0).toBeGreaterThan(baseCommits)
      world.clock.advance(41_000)
      await pending
      await rec.mark('A がもう一度 Push（再確認が予算を超え、check_failed で中止）')
      expect(dialogOptions()).toEqual([])
      expect(world.remote.headOf()).toBe(first)
      expect(a.state().lastKnownCommitSha).toBe(first)
      expect(a.state().isDirty).toBe(true)
      return rec.finish([a])
    },
  },
  {
    id: 'T33',
    title:
      'ref の遅延中の連続 Push（Ctrl+S 連打）: 古い ref を親にした Push は 422 で拒否され、再取得→自動マージ→再 Push で通る。各 Push の親は直前のコミット',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T33', 'S07')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      await a.pull()
      await rec.mark('A が Pull')
      const chain = [world.remote.headOf()!]
      world.remote.refReadLag(6)
      for (const n of [1, 2, 3]) {
        world.clock.advance(60_000)
        a.edit('a', `a1\nA${n}\na3\n`)
        // 兄弟コミットにならない根拠は #387（#396）の非 force の ref 更新。古い ref を親に作った Push は PATCH が 422 になり、
        // 再取得 → 自動マージ → 再 Push で 200 になる（2・3 回目とも）。
        // 1 回目は遅延の前。2 回目以降の入口の stale 判定は、#316 の再確認（コミット取得で自分の
        // Push の実在と親を確認）で続行できるため、誤検出のダイアログは出ない。
        // #433: 422 のあとの再実行は、先端が負けた親から動いて見えるまで読み直してから進む
        await a.push()
        chain.push(world.remote.headOf()!)
        await rec.mark(`A が ${n} 回目の Push（ref の遅延中）`)
      }
      for (let i = 1; i < chain.length; i++) {
        expect(world.remote.getCommit(chain[i]).parents).toEqual([chain[i - 1]])
      }
      expect(dialogOptions()).toHaveLength(0)
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nA3\na3\n')
      return rec.finish([a])
    },
  },
  {
    id: 'T34',
    title:
      'orphan: 30 秒超の遅延のあと成功 → 飛行中フラグが自分の印のまま＝そのまま SHA が追従（成功トースト）。次の Push の親は orphan のコミット',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T34', 'S08')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      await a.pull()
      await rec.mark('A が Pull')
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      const gate = world.remote.hold('updateRef')
      fakeTimeoutTimers()
      const hung = a.pushStart()
      await gate.arrived(1)
      await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS + 1)
      await pump(hung)
      restoreTimeoutTimers()
      await rec.mark('A が Push（ref 更新が 30 秒止まってタイムアウト）')
      gate.releaseAll()
      await settle()
      const orphan = world.remote.headOf()!
      await rec.mark('止まっていた ref 更新が遅れて成功する（orphan の追従）')
      expect(a.state().lastKnownCommitSha).toBe(orphan)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\nA3\n')
      await a.push()
      await rec.mark('A がもう一度 Push')
      expect(world.remote.getCommit(world.remote.headOf()!).parents).toEqual([orphan])
      expect(dialogOptions()).toEqual([])
      return rec.finish([a])
    },
  },
  {
    id: 'T34-verify',
    title:
      'orphan が遅れて成功: 飛行中フラグが保存されない端末（設定を保存しない）では「別の Push が挟まった」側に入り、リモート HEAD を確かめて SHA を揃える（verify-align。成功トーストは出ない）',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T34-verify', 'S08')
      const a = await Device.create(world, 'A', TOKENS.A, repoName, false)
      await a.pull()
      await rec.mark('A が Pull')
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      const gate = world.remote.hold('updateRef')
      fakeTimeoutTimers()
      const hung = a.pushStart()
      await gate.arrived(1)
      await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS + 1)
      await pump(hung)
      restoreTimeoutTimers()
      await rec.mark('A が Push（ref 更新が 30 秒止まってタイムアウト）')
      gate.releaseAll()
      await settle()
      const orphan = world.remote.headOf()!
      await rec.mark('止まっていた ref 更新が遅れて成功する（orphan の追従）')
      expect(a.state().lastKnownCommitSha).toBe(orphan)
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\nA3\n')
      await a.push()
      await rec.mark('A がもう一度 Push')
      expect(world.remote.getCommit(world.remote.headOf()!).parents).toEqual([orphan])
      expect(dialogOptions()).toEqual([])
      return rec.finish([a])
    },
  },
  {
    id: 'T35',
    title: 'orphan が残ったまま次の自動 Push: 兄弟コミットを作らない（#346）',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T35', 'S08・#346')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      await a.pull()
      await rec.mark('A が Pull')
      fakeTimeoutTimers()
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      world.remote.dropResponse('updateRef')
      const hung = a.pushStart()
      for (let i = 0; i < 20000 && !world.wire.calls.some((c) => c.method === 'PATCH'); i++) {
        await vi.advanceTimersByTimeAsync(0)
        await settle(1)
      }
      await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS + 1)
      await pump(hung)
      restoreTimeoutTimers()
      await rec.mark(
        'A が Push（ref 更新の応答が来ないまま 30 秒でタイムアウト。リモートは進んでいる）'
      )
      const orphan = world.remote.headOf()!
      a.edit('a', 'a1\nA2\nA3\n')
      await a.push({ unattended: true })
      await rec.mark('A の自動 Push（unattended。stale → 救済 → そのまま続行）')
      expect(world.remote.getCommit(world.remote.headOf()!).parents).toEqual([orphan])
      expect(dialogOptions()).toEqual([])
      expect(a.state().lastKnownCommitSha).toBe(world.remote.headOf())
      return rec.finish([a])
    },
  },
  {
    id: 'T36',
    title: 'オフライン編集 → 復帰: check_failed の間は自動 Push を中止し、復帰後に Push が通る',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T36', 'S10')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      await a.pull()
      await rec.mark('A が Pull')
      const head = world.remote.headOf()!
      world.clock.advance(60_000)
      a.edit('a', 'a1\nOFFLINE\na3\n')
      // stale 判定の getRef が通信エラーになった時点で中止するので、故障は 1 回で足りる
      world.remote.dropResponse('getRef', 'reject')
      await a.push({ unattended: true })
      await rec.mark('オフラインで自動 Push（stale 判定ができず中止）')
      expect(nonGet(a)).toEqual([])
      expect(world.remote.headOf()).toBe(head)
      expect(a.state().isDirty).toBe(true)
      world.remote.clearFaults()
      await a.push({ unattended: true })
      await rec.mark('復帰後の自動 Push')
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nOFFLINE\na3\n')
      expect(a.state().isDirty).toBe(false)
      return rec.finish([a])
    },
  },
]
