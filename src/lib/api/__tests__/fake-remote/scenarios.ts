/**
 * 通信ゴールデンのシナリオ（#374 / #360 PR 2）
 *
 * （競合 P0 の T02・T04〜T12・T14 は `scenarios-conflict.ts`。#375）
 * test-matrix §4 の F 層・P0 から、T01・T03・T13・T23・T24・T27・T29・T31・T37・T38 の 10 本
 * （T38 は空のリモートの分を足して 11 本の流れ）。それぞれが 2 端末の流れを、実物のストア・
 * 実物の Push/Pull/競合解決で通し、全リクエスト（メソッド・URL・ヘッダ・本文・順序）と
 * トースト・ダイアログ・最終状態を `Golden` として返す。ゴールデンは `__golden__/<id>.json`。
 *
 * 各シナリオは `repoName`（`settings.repoName` に入れる保存値）を受け取る。保存値が
 * `owner/repo` のときと URL のときで、同じシナリオが 1 バイトも違わない、を確かめるため
 * （設計書 §4.2）。どの形でも、同じ `__golden__/<id>.json` と比べる。
 *
 * 状態は「GitHub で動いている今の挙動が仕様」の特性化（test-matrix §4）。直さない。
 * 食い違いを見つけたら、ここで直さずに報告する（T31 の末尾を参照）。
 */
import { expect, vi } from 'vitest'
import { PUSH_TIMEOUT_MS } from '../../../sync/constants'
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
  type Golden,
} from './scenario-kit'
import { uiRecorder } from './ui-recorder'
import { CONFLICT_SCENARIOS } from './scenarios-conflict'
import { RESUME_SCENARIOS } from './scenarios-resume'
import { EDGE_SCENARIOS } from './scenarios-edge'

export interface ScenarioEnv {
  world: World
  /** `settings.repoName` に入れる保存値 */
  repoName: string
}

export interface Scenario {
  /** ゴールデンのファイル名（`__golden__/<id>.json`） */
  id: string
  title: string
  run(env: ScenarioEnv): Promise<Golden>
}

/** ref 更新（PATCH）が止め門に着いた端末の順。入れ替わったら、あとの待ちがハングする前にここで落とす */
const arrivalOrder = (world: World): string[] =>
  world.wire.calls.filter((c) => c.method === 'PATCH').map((c) => c.device)

export const BASE_SCENARIOS: Scenario[] = [
  {
    id: 'T01',
    title: '別ファイルを双方が編集 → 自動マージ（聞かずに反映・再 Push）',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T01', 'C01・S02')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      const b = await Device.create(world, 'B', TOKENS.B, repoName)
      await a.pull()
      await b.pull()
      await rec.mark('A・B が Pull（共通の基準）')
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      await a.push()
      await rec.mark('A が a を編集して Push')
      const aHead = world.remote.headOf()
      world.clock.advance(60_000)
      b.edit('b', 'b1\nB2\nb3\n')
      await b.push()
      await rec.mark('B が b を編集して Push（stale → 自動マージ → 再 Push）')
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nA2\na3\n')
      expect(world.remote.fileText('.agasteer/notes/Work/b.md')).toBe('b1\nB2\nb3\n')
      const head = world.remote.headOf()!
      expect(world.remote.getCommit(head).parents).toEqual([aHead])
      return rec.finish([a, b])
    },
  },
  {
    id: 'T03',
    title: '同じ行の編集 → ダイアログ。選ぶ前はストア・リモート・IndexedDB が不変',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T03', 'C03')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      const b = await Device.create(world, 'B', TOKENS.B, repoName)
      await a.pull()
      await b.pull()
      await rec.mark('A・B が Pull')
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      await a.push()
      await rec.mark('A が a の 2 行目を編集して Push')
      const remoteHead = world.remote.headOf()
      world.clock.advance(60_000)
      b.edit('a', 'a1\nFROM-B\na3\n')
      await b.flush()
      // isStale は「リモートが進んだ」という表示用の旗で、検知した時点で立つ。内容の不変とは別に見る
      const content = () => {
        const { isStale, ...rest } = b.state()
        return rest
      }
      const before = { state: content(), persisted: await b.persistedLeaves() }
      let atDialog: unknown = null
      uiRecorder.answerChoice(async () => {
        atDialog = {
          state: content(),
          persisted: await b.persistedLeaves(),
          head: world.remote.headOf(),
        }
        return 'cancel'
      })
      await b.push()
      await rec.mark('B が同じ行を編集して Push（stale → 競合 → ダイアログ → キャンセル）')
      expect(atDialog).toEqual({
        state: before.state,
        persisted: before.persisted,
        head: remoteHead,
      })
      // キャンセル後も同じ。リモートへの書き込みは B から 1 回も出ていない
      expect(content()).toEqual(before.state)
      expect(await b.persistedLeaves()).toEqual(before.persisted)
      expect(b.state().isStale).toBe(true)
      expect(world.remote.headOf()).toBe(remoteHead)
      expect(b.calls.filter((c) => c.method !== 'GET')).toEqual([])
      return rec.finish([a, b])
    },
  },
  {
    id: 'T13',
    title: '双方が order を変える → 手元が並べ替えた親は手元の順（metadata.json だけが変わる）',
    async run({ world, repoName }) {
      const leaves = [
        { id: 'leaf-a', note: 'Work', title: 'a', content: 'a1\n', order: 0 },
        { id: 'leaf-b', note: 'Work', title: 'b', content: 'b1\n', order: 1 },
        { id: 'leaf-x', note: 'Work', title: 'x', content: 'x1\n', order: 2 },
        { id: 'leaf-c', note: 'Home', title: 'c', content: 'c1\n', order: 0 },
      ]
      world.remote.seed([appFiles(BASE_NOTES, leaves, 1)], 'seed: three leaves')
      const rec = new GoldenRecorder(world, 'T13', 'C18・G17')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      const b = await Device.create(world, 'B', TOKENS.B, repoName)
      await a.pull()
      await b.pull()
      await rec.mark('A・B が Pull')
      world.clock.advance(60_000)
      a.reorderLeaves('Work', ['b', 'x', 'a'])
      await a.push()
      await rec.mark('A が Work を b, x, a の順に並べ替えて Push')
      world.clock.advance(60_000)
      b.reorderLeaves('Work', ['x', 'a', 'b'])
      await b.push()
      await rec.mark(
        'B が Work を x, a, b の順に並べ替えて Push（stale → 手元の順で自動マージ → 再 Push）'
      )
      const meta = JSON.parse(world.remote.fileText('.agasteer/notes/metadata.json')!)
      expect(meta.leaves['Work/x.md'].order).toBe(0)
      expect(meta.leaves['Work/a.md'].order).toBe(1)
      expect(meta.leaves['Work/b.md'].order).toBe(2)
      // 並べ替えだけの Push: tree に本文（content）で載るのは metadata.json だけ
      const lastTree = b.calls
        .filter((c) => c.method === 'POST' && c.url.endsWith('/git/trees'))
        .at(-1)!
      const inline = (lastTree.body as { tree: { path: string; content?: string }[] }).tree
        .filter((t) => t.content !== undefined)
        .map((t) => t.path)
      expect(inline).toEqual(['.agasteer/notes/metadata.json'])
      return rec.finish([a, b])
    },
  },
  {
    id: 'T23',
    title: 'マージ後の Push 成功: リモート tree＝マージ結果・親＝比較時の HEAD・pushCount +1',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T23', 'S02')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      const b = await Device.create(world, 'B', TOKENS.B, repoName)
      await a.pull()
      await b.pull()
      await rec.mark('A・B が Pull')
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      a.addLeaf('Home', 'd', 'd-from-A\n', 'leaf-d')
      await a.push()
      await rec.mark('A が a を編集し d を追加して Push')
      const aHead = world.remote.headOf()!
      world.clock.advance(60_000)
      b.edit('b', 'b1\nB2\nb3\n')
      b.edit('c', 'c1\nC2\nc3\n')
      await b.push()
      await rec.mark('B が b・c を編集して Push（自動マージ → 再 Push）')
      const head = world.remote.headOf()!
      const commit = world.remote.getCommit(head)
      expect(commit.parents).toEqual([aHead])
      const read = (p: string) => world.remote.fileText(`.agasteer/notes/${p}`)
      expect(read('Work/a.md')).toBe('a1\nA2\na3\n')
      expect(read('Work/b.md')).toBe('b1\nB2\nb3\n')
      expect(read('Home/c.md')).toBe('c1\nC2\nc3\n')
      expect(read('Home/d.md')).toBe('d-from-A\n')
      expect(JSON.parse(read('metadata.json')!).pushCount).toBe(3)
      // B の手元はリモートの tree と一致（dirty なし）
      expect(b.state().isDirty).toBe(false)
      expect(b.state().lastKnownCommitSha).toBe(head)
      expect(b.state().pushCount).toBe(3)
      return rec.finish([a, b])
    },
  },
  {
    id: 'T24',
    title: 'Pull first: 競合ダイアログで Pull → 再 Push の結果がリモートと一致する',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T24', 'S14')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      const b = await Device.create(world, 'B', TOKENS.B, repoName)
      await a.pull()
      await b.pull()
      await rec.mark('A・B が Pull')
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      await a.push()
      await rec.mark('A が a を編集して Push')
      world.clock.advance(60_000)
      b.edit('a', 'a1\nFROM-B\na3\n')
      uiRecorder.answerChoice('pull', 'pull')
      await b.push()
      await rec.mark(
        'B が同じ行を編集して Push（ダイアログ「Pull first」→ Pull の上書き確認 → 再 Push）'
      )
      const head = world.remote.headOf()!
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nFROM-A\na3\n')
      expect(b.state().leaves['Work/a'].content).toBe('a1\nFROM-A\na3\n')
      expect(b.state().lastKnownCommitSha).toBe(head)
      expect(b.state().isDirty).toBe(false)
      expect(uiRecorder.pending()).toEqual({ choices: 0, confirms: 0 })
      return rec.finish([a, b])
    },
  },
  {
    id: 'T27',
    title: 'Pull で上書き: 衝突したリーフだけがリモートになり、他の手元の変更は dirty のまま残る',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T27', 'R4')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      const b = await Device.create(world, 'B', TOKENS.B, repoName)
      await a.pull()
      await b.pull()
      await rec.mark('A・B が Pull')
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      await a.push()
      await rec.mark('A が a を編集して Push')
      world.clock.advance(60_000)
      b.edit('a', 'a1\nFROM-B\na3\n')
      b.edit('c', 'c1\nC-B\nc3\n')
      uiRecorder.answerChoice('pull')
      await b.pull()
      await rec.mark(
        'B が a（衝突）と c（衝突しない）を編集して Pull（ダイアログ「Pull で上書き」）'
      )
      const st = b.state()
      expect(st.leaves['Work/a'].content).toBe('a1\nFROM-A\na3\n')
      expect(st.leaves['Home/c'].content).toBe('c1\nC-B\nc3\n')
      expect(st.isDirty).toBe(true)
      expect(st.lastKnownCommitSha).toBe(world.remote.headOf())
      return rec.finish([a, b])
    },
  },
  {
    id: 'T29',
    title: 'push-hang: 応答が返らない Push が実は成功していた → 救済でダイアログなし',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T29', 'R6・S08・54')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      await a.pull()
      await rec.mark('A が Pull')
      fakeTimeoutTimers()
      world.clock.advance(60_000)
      const base = world.remote.headOf()!
      a.edit('a', 'a1\nA2\na3\n')
      world.remote.dropResponse('updateRef')
      const hung = a.pushStart()
      // ref の更新（応答だけ返らない）まで進める
      for (let i = 0; i < 20000 && !world.wire.calls.some((c) => c.method === 'PATCH'); i++) {
        await vi.advanceTimersByTimeAsync(0)
        await settle(1)
      }
      expect(world.wire.calls.some((c) => c.method === 'PATCH')).toBe(true)
      await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS + 1)
      await pump(hung)
      restoreTimeoutTimers()
      await rec.mark('A が Push（ref 更新の応答が来ないまま 30 秒でタイムアウト）')
      // リモートは進んでいる（Push は成功していた）が、A はそれを知らない
      const orphanHead = world.remote.headOf()!
      expect(orphanHead).not.toBe(base)
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nA2\na3\n')
      expect(a.state().lastKnownCommitSha).toBe(base)
      await a.push()
      await rec.mark('A がもう一度 Push（stale → 救済 → ダイアログなしで続行）')
      expect(uiRecorder.pending()).toEqual({ choices: 0, confirms: 0 })
      expect(a.state().lastKnownCommitSha).toBe(orphanHead)
      // 入口の救済で SHA だけ揃えた Push は「変更なし」（リモートと同じ内容）で終わる。そのとき固定 snapshot で
      // ベースラインを揃えるので、dirty は解除される（修正済み。#400。以前は orphan の Push が早期 return で
      // ベースラインを更新しておらず、dirty が残っていた）
      expect(a.state().isDirty).toBe(false)
      // 2 回目の Push は新しいコミットを作らない
      expect(world.remote.headOf()).toBe(orphanHead)
      return rec.finish([a])
    },
  },
  {
    id: 'T31',
    title:
      '同時 Push: 先着が着地し、後着の ref 更新は 422 で拒否される → 後着が取り込み直して再 Push（先着の編集が残る・#387）',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T31', 'S06・29・44')
      const a = await Device.create(world, 'A', TOKENS.A, repoName, false)
      const b = await Device.create(world, 'B', TOKENS.B, repoName, false)
      await a.pull()
      await b.pull()
      await rec.mark('A・B が Pull')
      const base = world.remote.headOf()!
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      b.edit('b', 'b1\nFROM-B\nb3\n')
      // どちらも同じ親（base）から送る。ref の更新を 1 件ずつ通して、順序を決める
      const gate = world.remote.hold('updateRef')
      // 1 台ずつ始め、ref の更新の門に着いてから次の端末を始める（着く順を A・B に固定する。同時に始めると、
      // 着く順がまれに入れ替わり、先着の端末が変わる）
      const pa = a.pushStart()
      await gate.arrived(1)
      const pb = b.pushStart()
      await gate.arrived(2)
      const order = arrivalOrder(world)
      expect(order).toEqual(['A', 'B'])
      gate.releaseNext()
      await settle()
      const aCommit = world.remote.headOf()!
      // 先着（A）の ref 更新が通った。後着（B）の更新は非 fast-forward として 422 になり、
      // B は取得し直して再マージ → 再 Push する（再 Push の ref 更新は門を開けて通す）
      gate.releaseNext()
      gate.releaseAll()
      await Promise.all([pa, pb])
      await settle()
      await rec.mark('A・B が同じ親から同時に Push（A が先着・B は 422 → 取り込み直して再 Push）')
      expect(order.length).toBe(2)
      // 先着の A のコミットはブランチの履歴に残り、B の最終コミットはその子（#387 修正済み）
      expect(world.remote.history()).toContain(aCommit)
      expect(world.remote.getCommit(aCommit).parents).toEqual([base])
      const head = world.remote.headOf()!
      expect(world.remote.getCommit(head).parents).toContain(aCommit)
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nFROM-A\na3\n')
      expect(world.remote.fileText('.agasteer/notes/Work/b.md')).toBe('b1\nFROM-B\nb3\n')
      expect(b.state().lastKnownCommitSha).toBe(head)
      // 先着だった A は、次の Push で stale と判定され、リモートの内容（自分の編集も B の編集も含む）を取り込む
      await a.push()
      await rec.mark('先着だった A がもう一度 Push（編集は消えていない）')
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nFROM-A\na3\n')
      expect(a.state().leaves['Work/a'].content).toBe('a1\nFROM-A\na3\n')
      expect(a.state().leaves['Work/b'].content).toBe('b1\nFROM-B\nb3\n')
      return rec.finish([a, b])
    },
  },
  {
    id: 'T31-3dev',
    title:
      '同時 Push（3 台）: 先着だけが着地し、残りは 422 → 取り込み直して再 Push を繰り返して全員の編集が残る（#387）',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T31-3dev', 'S06・29・44')
      const a = await Device.create(world, 'A', TOKENS.A, repoName, false)
      const b = await Device.create(world, 'B', TOKENS.B, repoName, false)
      const c = await Device.create(world, 'C', TOKENS.C, repoName, false)
      await a.pull()
      await b.pull()
      await c.pull()
      await rec.mark('A・B・C が Pull')
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      b.edit('b', 'b1\nFROM-B\nb3\n')
      c.edit('c', 'c1\nFROM-C\nc3\n')
      const gate = world.remote.hold('updateRef')
      // 1 台ずつ始めて着く順を A・B・C に固定する（理由は T31 のコメント）
      const pa = a.pushStart()
      await gate.arrived(1)
      const pb = b.pushStart()
      await gate.arrived(2)
      const pc = c.pushStart()
      await gate.arrived(3)
      expect(arrivalOrder(world)).toEqual(['A', 'B', 'C'])
      // ref の更新を 1 件ずつ通して、順序を決める（待ち行列の順は A・B・C）
      gate.releaseNext() // A が着地する
      await settle()
      gate.releaseNext() // B は 422 → 取り込み直して再 Push（待ち行列は C・B'）
      await gate.arrived(2)
      gate.releaseNext() // C も 422 → 取り込み直して再 Push（待ち行列は B'・C'）
      await gate.arrived(2)
      gate.releaseNext() // B' が着地する
      await settle()
      gate.releaseNext() // C' は B' の前の先端が親なので、もう一度 422（待ち行列は C''）
      await gate.arrived(1)
      gate.releaseAll() // C'' が着地して収束する
      await Promise.all([pa, pb, pc])
      await settle()
      await rec.mark('3 台が同じ親から同時に Push（先着以外は 422 → 取り込み直して再 Push）')
      const patches = world.wire.calls.filter((cl) => cl.method === 'PATCH')
      expect(patches.filter((cl) => cl.status === 422).length).toBeGreaterThanOrEqual(2)
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nFROM-A\na3\n')
      expect(world.remote.fileText('.agasteer/notes/Work/b.md')).toBe('b1\nFROM-B\nb3\n')
      expect(world.remote.fileText('.agasteer/notes/Home/c.md')).toBe('c1\nFROM-C\nc3\n')
      // 全員のコミットがブランチの履歴に残る（誰の編集も履歴から外れない）
      const history = world.remote.history()
      for (const d of [a, b, c]) expect(history).toContain(d.state().lastKnownCommitSha)
      expect(uiRecorder.pending()).toEqual({ choices: 0, confirms: 0 })
      return rec.finish([a, b, c])
    },
  },
  {
    id: 'T31-conflict',
    title:
      '同時 Push で同じ行を編集: 後着は 422 → 取り込み直し → マージ不能で 3 択ダイアログ。「Push」を選ぶと fast-forward で通る（#387）',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T31-conflict', 'S06・C03')
      const a = await Device.create(world, 'A', TOKENS.A, repoName, false)
      const b = await Device.create(world, 'B', TOKENS.B, repoName, false)
      await a.pull()
      await b.pull()
      await rec.mark('A・B が Pull')
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      b.edit('a', 'a1\nFROM-B\na3\n')
      const gate = world.remote.hold('updateRef')
      // 1 台ずつ始めて着く順を A・B に固定する（理由は T31 のコメント）
      const pa = a.pushStart()
      await gate.arrived(1)
      const pb = b.pushStart()
      await gate.arrived(2)
      expect(arrivalOrder(world)).toEqual(['A', 'B'])
      gate.releaseNext()
      await settle()
      const aCommit = world.remote.headOf()!
      uiRecorder.answerChoice('push')
      gate.releaseNext()
      gate.releaseAll()
      await Promise.all([pa, pb])
      await settle()
      await rec.mark('同じ行を同時に編集して Push（B は 422 → 競合 → ダイアログ「Push」）')
      // 先着の A のコミットは履歴に残り、B の上書き（利用者が選んだ）はその子として fast-forward で着地する
      const head = world.remote.headOf()!
      expect(world.remote.history()).toContain(aCommit)
      expect(world.remote.getCommit(head).parents).toEqual([aCommit])
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nFROM-B\na3\n')
      expect(
        world.wire.calls.filter((cl) => cl.method === 'PATCH' && cl.status === 422).length
      ).toBe(1)
      expect(uiRecorder.pending()).toEqual({ choices: 0, confirms: 0 })
      return rec.finish([a, b])
    },
  },
  {
    id: 'T31-auto',
    title:
      '自動 Push（無人）の同時衝突: 別ファイルなら 422 → 黙って自動マージして再 Push。ダイアログは出ない（#387）',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T31-auto', 'S06・S12')
      const a = await Device.create(world, 'A', TOKENS.A, repoName, false)
      const b = await Device.create(world, 'B', TOKENS.B, repoName, false)
      await a.pull()
      await b.pull()
      await rec.mark('A・B が Pull')
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      b.edit('b', 'b1\nFROM-B\nb3\n')
      const gate = world.remote.hold('updateRef')
      // 1 台ずつ始めて着く順を A・B に固定する（理由は T31 のコメント）
      const pa = a.pushStart({ unattended: true })
      await gate.arrived(1)
      const pb = b.pushStart({ unattended: true })
      await gate.arrived(2)
      expect(arrivalOrder(world)).toEqual(['A', 'B'])
      gate.releaseNext()
      await settle()
      const aCommit = world.remote.headOf()!
      gate.releaseNext()
      gate.releaseAll()
      await Promise.all([pa, pb])
      await settle()
      await rec.mark('2 台の自動 Push が同時に着地（後着は 422 → 自動マージ → 再 Push）')
      const head = world.remote.headOf()!
      expect(world.remote.getCommit(head).parents).toContain(aCommit)
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nFROM-A\na3\n')
      expect(world.remote.fileText('.agasteer/notes/Work/b.md')).toBe('b1\nFROM-B\nb3\n')
      expect(uiRecorder.pending()).toEqual({ choices: 0, confirms: 0 })
      return rec.finish([a, b])
    },
  },
  {
    id: 'T31-other422',
    title:
      'ref 更新の 422 が競合以外（本文が fast forward でなく、先端も動かない）: 本文では見分けず競合候補として取得し直すが、再試行の上限で止まり、従来どおり E-1016 の失敗（#387・#422）',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T31-other422', 'F04・T56')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      await a.pull()
      await rec.mark('A が Pull')
      world.clock.advance(60_000)
      const base = world.remote.headOf()!
      a.edit('a', 'a1\nFROM-A\na3\n')
      world.remote.failAlways('updateRef', 422, 'Reference does not exist')
      await a.push()
      await rec.mark('ref 更新が 422（Reference does not exist）で失敗する Push')
      // 最初の 1 回 + 再試行 3 回 = 4 回で止まる（#422 前は再試行せず 1 回）。リモートは動かず、手元は dirty のまま・基準は据え置き
      expect(world.wire.calls.filter((cl) => cl.method === 'PATCH').length).toBe(4)
      expect(world.remote.headOf()).toBe(base)
      expect(a.state().isDirty).toBe(true)
      expect(a.state().lastKnownCommitSha).toBe(base)
      return rec.finish([a])
    },
  },
  {
    id: 'T31-cap',
    title:
      '競合の 422（fast forward）が解消しない場合: 再 Push は MERGE_MAX_AUTO_ATTEMPTS 回で止まり、E-1016 の失敗になる（無限ループしない・#387）。競合でない 422 の扱いは T31-other422 が受け持つ',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T31-cap', 'S06')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      await a.pull()
      await rec.mark('A が Pull')
      world.clock.advance(60_000)
      const base = world.remote.headOf()!
      a.edit('a', 'a1\nFROM-A\na3\n')
      world.remote.failAlways('updateRef', 422, 'Update is not a fast forward')
      await a.push()
      await rec.mark('ref 更新が常に 422（fast forward）になる Push')
      // 最初の 1 回 + 再試行 3 回 = 4 回で止まる
      expect(world.wire.calls.filter((cl) => cl.method === 'PATCH').length).toBe(4)
      expect(world.remote.headOf()).toBe(base)
      expect(a.state().isDirty).toBe(true)
      expect(a.state().lastKnownCommitSha).toBe(base)
      return rec.finish([a])
    },
  },
  {
    id: 'T31-ref-cannot-update',
    title:
      '同時に 2 本が届いたときの 422（本文 Reference cannot be updated。Update is not a fast forward 以外の文言）でも、先端が動いていれば競合として取得し直して比較・マージし、再 Push できる（先着の編集が残る・#422）。文言ごとの判定はユニットテスト（it.each の 3 種類の本文）が受け持つ',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T31-ref-cannot-update', 'S06・29・44')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      await a.pull()
      await rec.mark('A が Pull')
      world.clock.advance(60_000)
      a.edit('a', 'a1\nFROM-A\na3\n')
      // A の ref 更新が届く直前に、他の端末が先に着地する。A の更新は GitHub が本文 `Reference cannot be updated` の 422 で拒否する
      let landed = false
      const off = world.remote.onBefore('updateRef', () => {
        if (landed) return
        landed = true
        const otherLeaves = BASE_LEAVES.map((l) =>
          l.title === 'b' ? { ...l, content: 'b1\nFROM-B\nb3\n' } : l
        )
        world.remote.seed([appFiles(BASE_NOTES, otherLeaves, 2)], 'other device')
      })
      world.remote.failNext('updateRef', 422, 'Reference cannot be updated')
      await a.push()
      off()
      await rec.mark(
        'ref 更新が 422（Reference cannot be updated）で拒否される Push（取得し直して再 Push）'
      )
      // 1 回目（422）+ 再 Push（成功）。先着（他端末）の編集も A の編集も残る
      expect(world.wire.calls.filter((cl) => cl.method === 'PATCH').length).toBe(2)
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nFROM-A\na3\n')
      expect(world.remote.fileText('.agasteer/notes/Work/b.md')).toBe('b1\nFROM-B\nb3\n')
      expect(a.state().lastKnownCommitSha).toBe(world.remote.headOf())
      return rec.finish([a])
    },
  },
  {
    id: 'T31-orphan',
    title:
      'orphan（タイムアウト後）の ref 更新が遅れて 422: 基準の SHA を動かさず、フラグだけ解除。先着の編集は残る（#387）',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T31-orphan', 'S06・R6・54')
      const b = await Device.create(world, 'B', TOKENS.B, repoName)
      await b.pull()
      await rec.mark('B が Pull')
      const base = world.remote.headOf()!
      world.clock.advance(60_000)
      b.edit('b', 'b1\nFROM-B\nb3\n')
      // B の ref 更新を門で止めたまま、30 秒でタイムアウトさせる（B は orphan になる）
      const gate = world.remote.hold('updateRef')
      fakeTimeoutTimers()
      const hung = b.pushStart()
      await gate.arrived(1)
      await vi.advanceTimersByTimeAsync(PUSH_TIMEOUT_MS + 1)
      await pump(hung)
      restoreTimeoutTimers()
      await rec.mark('B が Push（ref 更新が門で止まったまま 30 秒でタイムアウト）')
      // その間に、別の端末が先に着地する（アプリを通さず、リモートに直接コミットを足す）
      const otherLeaves = BASE_LEAVES.map((l) =>
        l.title === 'a' ? { ...l, content: 'a1\nFROM-A\na3\n' } : l
      )
      const [aCommit] = world.remote.seed([appFiles(BASE_NOTES, otherLeaves, 2)], 'other device')
      expect(world.remote.getCommit(aCommit).parents).toEqual([base])
      gate.releaseAll()
      await settle()
      await rec.mark('別の端末が先に着地したあと、止まっていた B の ref 更新が遅れて 422 になる')
      // 遅れた 422 は失敗として扱うだけ: 基準は動かさず（先着のコミットを基準に誤信しない）、リモートも動かない
      expect(world.remote.headOf()).toBe(aCommit)
      expect(b.state().lastKnownCommitSha).toBe(base)
      expect(b.state().isDirty).toBe(true)
      await b.push()
      await rec.mark('B がもう一度 Push（stale → 自動マージ → 再 Push。先着の編集が残る）')
      expect(world.remote.history()).toContain(aCommit)
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nFROM-A\na3\n')
      expect(world.remote.fileText('.agasteer/notes/Work/b.md')).toBe('b1\nFROM-B\nb3\n')
      expect(b.state().lastKnownCommitSha).toBe(world.remote.headOf())
      return rec.finish([b])
    },
  },
  {
    id: 'T37',
    title: 'オフライン編集→復帰: 手動 Push は check_failed なら中止し、force を呼ばない',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T37', 'S11・R10')
      const a = await Device.create(world, 'A', TOKENS.A, repoName)
      await a.pull()
      await rec.mark('A が Pull')
      world.clock.advance(60_000)
      a.edit('a', 'a1\nA2\na3\n')
      const head = world.remote.headOf()
      world.remote.failNext('getRepo', 500)
      await a.push()
      await rec.mark('リポ取得が 500 のとき Push（中止）')
      world.remote.failNext('getRepo', 401, 'Bad credentials')
      await a.push()
      await rec.mark('リポ取得が 401 のとき Push（中止）')
      expect(a.calls.filter((c) => c.method !== 'GET')).toEqual([])
      expect(world.remote.headOf()).toBe(head)
      expect(a.state().isDirty).toBe(true)
      await a.push()
      await rec.mark('復帰後の Push（成功）')
      expect(world.remote.fileText('.agasteer/notes/Work/a.md')).toBe('a1\nA2\na3\n')
      return rec.finish([a])
    },
  },
  {
    id: 'T38',
    title: '一度も同期していない端末は、中身のあるリモートへ Push させない',
    async run({ world, repoName }) {
      seedBase(world)
      const rec = new GoldenRecorder(world, 'T38', 'S13・R11')
      const head = world.remote.headOf()
      const b = await Device.create(world, 'B', TOKENS.B, repoName)
      b.addNote('Mine', 'note-mine')
      b.addLeaf('Mine', 'z', 'z1\n', 'leaf-z')
      uiRecorder.answerChoice('cancel')
      await b.push()
      const dialogs = uiRecorder.peek().filter((e) => e.kind === 'dialog')
      // 「Push で上書き」は出ない（Pull かキャンセルのみ）
      expect(
        dialogs.map((d) => (d.kind === 'dialog' && d.fn === 'choiceAsync' ? d.options : []))
      ).toEqual([['pull', 'cancel']])
      await rec.mark(
        '未同期の B が Push（stale → ダイアログ「Pull かキャンセルのみ」→ キャンセル）'
      )
      expect(world.remote.headOf()).toBe(head)
      expect(b.calls.filter((c) => c.method !== 'GET')).toEqual([])
      return rec.finish([b])
    },
  },
  {
    id: 'T38-empty',
    title: 'リモートが空なら、最初の Push は通る（.gitkeep で初期化）',
    async run({ world, repoName }) {
      const rec = new GoldenRecorder(world, 'T38-empty', 'S13・R11・22・32')
      const b = await Device.create(world, 'B', TOKENS.B, repoName)
      await b.pull()
      await rec.mark('B が空のリモートを Pull（空の成功）')
      b.addNote('Mine', 'note-mine')
      b.addLeaf('Mine', 'z', 'z1\n', 'leaf-z')
      await b.push()
      await rec.mark('B が空のリモートへ最初の Push（成功。.gitkeep で初期化）')
      expect(world.remote.fileText('.agasteer/notes/Mine/z.md')).toBe('z1\n')
      expect(b.state().lastKnownCommitSha).toBe(world.remote.headOf())
      return rec.finish([b])
    },
  },
]

/** 通信ゴールデンの全シナリオ（基盤の 10 本＋競合 P0。競合 P0 は `scenarios-conflict.ts`） */
export const SCENARIOS: Scenario[] = [
  ...BASE_SCENARIOS,
  ...CONFLICT_SCENARIOS,
  ...RESUME_SCENARIOS,
  ...EDGE_SCENARIOS,
]
