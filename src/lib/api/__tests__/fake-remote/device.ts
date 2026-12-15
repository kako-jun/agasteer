/**
 * 端末（Device）: 実物のストア・実物の Push/Pull/競合解決を、偽リモートにつないで動かす（#374）
 *
 * test-matrix §5.2 の `Device`。端末ごとに**モジュールの読み込みを作り直し**（`vi.resetModules`）、
 * ストア・IndexedDB（`fake-indexeddb` の別インスタンス）・localStorage の中身を別々に持つ。
 * 動かすのは本物の `pushToGitHub` / `pullFromGitHub`（`actions/`）で、通信は `fetch` を
 * `GitHubWire` に差し替えて偽リモートへ向ける。差し替えるのは次の 3 つだけ:
 * - `../ui`（トースト・ダイアログ → `ui-recorder.ts` に記録。ダイアログの答えは台本）
 * - `../i18n` の `_`（キーをそのまま返す）
 * - `main.ts`（Svelte のマウントを避ける）
 *
 * 端末の操作は逐次（同時に 2 端末は動かさない）。操作の前に `enter()` で、その端末の
 * IndexedDB と localStorage をグローバルに据える。2 端末が同時に Push する場面（T31）は、
 * `a.pushStart()` と `b.pushStart()`（どちらも実物の `pushToGitHub`＝ストア経由）を待たずに 2 本走らせ、
 * `remote.hold('updateRef')` で ref の更新を 1 件ずつ通して作る。
 *
 * 注意: `pushStart()` は呼ぶたびに `enter()` するので、先に始めた端末の Push が後から IndexedDB・
 * localStorage に書くと、あとから `enter()` した端末のほうへ入りうる（test-matrix §5.4 の既知の限界①）。
 */
import { getSyncTarget, type RepoKey } from '../../../sync/sync-target'
import { IDBFactory } from 'fake-indexeddb'
import { vi } from 'vitest'
import type { Leaf, Note } from '../../../types'
import { type WireCall, type GitHubWire } from './github-wire'
import type { GitLabWire } from './gitlab-wire'
import type { FakeRemote } from './fake-remote'

type Mods = {
  stores: typeof import('../../../stores')
  data: typeof import('../../../data')
  push: typeof import('../../../actions/git-push')
  pull: typeof import('../../../actions/git-pull')
  appState: typeof import('../../../app-state.svelte')
  mutations: typeof import('../../../stores/store-mutations')
  completeness: typeof import('../../../stores/local-completeness')
  crud: typeof import('../../../actions/crud')
  move: typeof import('../../../actions/move')
  registry: typeof import('../../../stores/editor-registry')
  resolve: typeof import('../../../actions/conflict-resolve')
}

export interface World {
  remote: FakeRemote
  /** GitHub 形式か GitLab 形式（同じ形 `{ fetch, calls, resetCalls }`。#384 で GitLab の通しシナリオ） */
  wire: GitHubWire | GitLabWire
  repo: string
  /** 全端末で共有する固定の時計 */
  clock: { now(): number; set(ms: number): void; advance(ms: number): void }
}

let current: Device | null = null

/** `await settle()` で、`void` のまま走っている後続（ref の再検証・保存）を流し切る */
export async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((r) => setImmediate(r))
  }
}

export class Device {
  private mods!: Mods
  private readonly idb = new IDBFactory()
  private storage: Record<string, string> = {}

  private constructor(
    readonly name: string,
    readonly token: string,
    readonly world: World,
    /** `settings.repoName` に入れる保存値（`owner/repo` か URL） */
    readonly repoName: string
  ) {}

  /** 端末を作る。ストアは空・IndexedDB は空・一度も同期していない状態 */
  static async create(
    world: World,
    name: string,
    token: string,
    repoName: string = world.repo,
    /**
     * 設定（リポ名）を localStorage にも保存するか（既定 true。本番は設定の変更が保存される）。
     * false にすると、あとの保存（dirty フラグなど）で「現在リポ名の控え」が空になり、Push 飛行中フラグなどが
     * 保存されない（本番と別の分岐に入る）。その分岐を特性化したいシナリオと、2 端末が同時に動く T31 系（限界①: 保存すると端末間で localStorage の読み書きが混ざり、まれに結果が揺れる）が false にする
     */
    persistSettings = true
  ): Promise<Device> {
    const d = new Device(name, token, world, repoName)
    d.enter()
    vi.resetModules()
    d.mods = {
      stores: await import('../../../stores'),
      data: await import('../../../data'),
      push: await import('../../../actions/git-push'),
      pull: await import('../../../actions/git-pull'),
      appState: await import('../../../app-state.svelte'),
      mutations: await import('../../../stores/store-mutations'),
      completeness: await import('../../../stores/local-completeness'),
      crud: await import('../../../actions/crud'),
      move: await import('../../../actions/move'),
      registry: await import('../../../stores/editor-registry'),
      resolve: await import('../../../actions/conflict-resolve'),
    }
    const { appState, push, pull, stores } = d.mods
    appState.registerAppActions(
      new Proxy(
        {
          pushToGitHub: (o?: Parameters<typeof push.pushToGitHub>[0]) => push.pushToGitHub(o),
          pullFromGitHub: pull.pullFromGitHub,
          restoreStateFromUrl: async () => {},
        } as Record<string, unknown>,
        {
          get: (t, p: string) => (p in t ? t[p] : () => {}),
        }
      ) as never
    )
    // 保存値が URL でも、手元の保存キーは getSyncTarget の key（`owner/repo`）。本番の起動と同じ
    const target = getSyncTarget({ repoName })
    await d.mods.data.setCurrentRepo(target.key as RepoKey)
    // トークンは同期先ごとの欄に入れる（GitLab は gitlabToken。GitHub のトークンは空のまま。#384）
    const tokens = target.provider === 'gitlab' ? { token: '', gitlabToken: token } : { token }
    stores.settings.value = { ...stores.settings.value, ...tokens, repoName }
    // トークンは保存しない（保存すると非同期の暗号化が後から localStorage に書き込み、端末の切り替えやテスト終了と競合する。
    // 端末はトークンをストアから使う）。リポ名の控えが空にならないことだけが目的
    if (persistSettings) {
      const unsaved = target.provider === 'gitlab' ? { token: '', gitlabToken: '' } : { token: '' }
      d.mods.data.saveSettings({ ...stores.settings.value, ...unsaved })
    }
    d.leave()
    return d
  }

  /** この端末の IndexedDB・localStorage を据える（他端末のものは退避） */
  enter(): void {
    if (current === this) return
    current?.leave()
    ;(globalThis as { indexedDB: IDBFactory }).indexedDB = this.idb
    localStorage.clear()
    for (const [k, v] of Object.entries(this.storage)) localStorage.setItem(k, v)
    current = this
  }

  private leave(): void {
    const snap: Record<string, string> = {}
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)!
      snap[k] = localStorage.getItem(k)!
    }
    this.storage = snap
    if (current === this) current = null
  }

  // ------------------------------------------------------------------
  // 操作（本物のアクションを呼ぶ）
  // ------------------------------------------------------------------

  async pull(): Promise<void> {
    this.enter()
    await this.mods.pull.pullFromGitHub(false)
    await settle()
  }

  /** 起動時の Pull（`pullFromGitHub(true)`）。dirty な手元があれば startup-dirty になる。`onCancel` は起動時のキャンセル処理。
   * ストアに直接 dirty を作った端末で呼ぶので、本番の `initApp` が先にやる「事前のキャッシュ読み込み（`applyPersistedStartupCache`）」と、
   * 先に計算した stale 結果（`precomputedStale`）の受け渡しは通らない（E 層・U 層） */
  async pullStartup(onCancel?: () => Promise<void>): Promise<void> {
    this.enter()
    await this.mods.pull.pullFromGitHub(true, onCancel)
    await settle()
  }

  async push(options?: Parameters<Mods['push']['pushToGitHub']>[0]): Promise<void> {
    this.enter()
    await this.mods.push.pushToGitHub(options)
    await settle()
  }

  /** 押して、完了を待たずに Promise を返す（ハング・同時 Push の再現用） */
  pushStart(options?: Parameters<Mods['push']['pushToGitHub']>[0]): Promise<void> {
    this.enter()
    return this.mods.push.pushToGitHub(options)
  }

  /** そのリーフを IME 変換中のエディタが開いている状態にする（実物の `editor-registry` に登録する） */
  startComposing(title: string): void {
    this.enter()
    const l = this.leaf(title)
    this.mods.registry.registerLeafEditorSync(l.id, 'left', {
      applyExternalContent: () => {},
      isComposing: () => true,
    })
  }

  /** IndexedDB へのリーフの保存を失敗させる／戻す（`saveLeaves` を差し替える。戻すのは `vi.restoreAllMocks` でも） */
  failLeafSaves(on: boolean): void {
    this.enter()
    if (on) {
      vi.spyOn(this.mods.data, 'saveLeaves').mockRejectedValue(new Error('quota exceeded (fake)'))
    } else {
      vi.mocked(this.mods.data.saveLeaves).mockRestore()
    }
  }

  /**
   * push-hang の復旧（`app-state.svelte.ts` の `promptPushHangRecovery` の中身）。復帰時の stale 判定が
   * 「救済できない stale・dirty」になったとき、`resolveConflict('push-hang')` で解決し、
   * 自動マージできたら無人で再 Push する。呼び出し側（visibilitychange → `initApp` の閉じた関数）は
   * ここでは通さない（E 層）。ロックの扱い・分岐は本物と同じ
   */
  async recoverPushHang(): Promise<string> {
    this.enter()
    const { stores, resolve, push, pull } = this.mods
    const staleResult = await stores.executeStaleCheck(
      stores.settings.value,
      stores.lastKnownCommitSha.value
    )
    const outcome = stores.applyStaleResult(staleResult, 'Push hang resume')
    if (outcome !== 'stale-dirty') {
      await settle()
      return outcome
    }
    stores.isPushing.value = true
    let resolution
    const attempts = { used: 0 }
    try {
      resolution = await resolve.resolveConflict({
        kind: 'push-hang',
        staleResult,
        localPushCount: stores.metadata.value.pushCount,
        settings: stores.settings.value,
        attempts,
      })
    } finally {
      stores.isPushing.value = false
    }
    if (resolution === 'pull') await pull.pullFromGitHub(false)
    else if (resolution === 'push') await push.pushToGitHub()
    else if (resolution === 'merged') {
      await push.pushToGitHub({ unattended: true, autoMergeCount: attempts.used })
    }
    await settle()
    return `${outcome}:${resolution}`
  }

  /** 保留中の自動保存（IndexedDB への書き込み）を流す */
  async flush(): Promise<void> {
    this.enter()
    await this.mods.stores.flushPendingSaves()
    await settle()
  }

  // ------------------------------------------------------------------
  // 編集（UI が呼ぶストア操作と同じ）
  // ------------------------------------------------------------------

  leaf(title: string): Leaf {
    const l = this.mods.stores.leaves.value.find((x) => x.title === title)
    if (!l) throw new Error(`[device ${this.name}] no leaf titled ${title}`)
    return l
  }

  rootNote(name: string): Note {
    const n = this.mods.stores.notes.value.find((x) => x.name === name && !x.parentId)
    if (!n) throw new Error(`[device ${this.name}] no note named ${name}`)
    return n
  }

  /** リーフの本文を書き換える（`updatedAt` は固定時計の現在時刻） */
  edit(title: string, content: string): void {
    this.enter()
    const l = this.leaf(title)
    this.mods.mutations.mutateLeavesItem(l.id, { content, updatedAt: this.world.clock.now() })
  }

  /** 新しいリーフを足す。id は呼び出し側が決める（乱数に頼らない） */
  addLeaf(noteName: string, title: string, content: string, id: string): void {
    this.enter()
    const note = this.rootNote(noteName)
    const { leaves } = this.mods.stores
    const order = leaves.value.filter((l) => l.noteId === note.id).length
    this.mods.mutations.updateLeaves([
      ...leaves.value,
      { id, title, noteId: note.id, content, updatedAt: this.world.clock.now(), order },
    ])
  }

  /** ルートのノートを足す（まだ一度も同期していない端末が、手元で作る場面用） */
  addNote(name: string, id: string): void {
    this.enter()
    const { notes } = this.mods.stores
    this.mods.mutations.updateNotes([...notes.value, { id, name, order: notes.value.length }])
  }

  /** リーフを削除する（確認ダイアログの後の処理と同じ: `updateLeaves` で配列から外す） */
  deleteLeaf(title: string): void {
    this.enter()
    const l = this.leaf(title)
    this.mods.mutations.updateLeaves(this.mods.stores.leaves.value.filter((x) => x.id !== l.id))
  }

  /** リーフ名を変える（パンくずの改名 `saveEditBreadcrumb` と同じ: title と updatedAt を更新） */
  renameLeaf(title: string, newTitle: string): void {
    this.enter()
    const l = this.leaf(title)
    this.mods.mutations.updateLeaves(
      this.mods.stores.leaves.value.map((x) =>
        x.id === l.id ? { ...x, title: newTitle, updatedAt: this.world.clock.now() } : x
      )
    )
  }

  /** リーフを別のルートノートへ移す（移動モーダルの `moveLeafTo` ＝ `data` の実物） */
  moveLeaf(title: string, destNoteName: string): void {
    this.enter()
    const l = this.leaf(title)
    const dest = this.rootNote(destNoteName)
    const r = this.mods.data.moveLeafTo(l, dest.id, (k: string) => k)
    if (!r.success) throw new Error(`[device ${this.name}] move failed: ${title}`)
  }

  /** リーフをアーカイブへ移す（実物の `moveLeafToWorld`。アーカイブが未ロードなら実物が読み込む） */
  async archiveLeaf(title: string): Promise<void> {
    this.enter()
    const l = this.leaf(title)
    await this.mods.move.moveLeafToWorld(l, 'archive', 'left')
    await this.flush()
  }

  /** アーカイブ側のリーフ（ID でなく `ノート名/タイトル` → 本文） */
  archiveState(): Record<string, string> {
    this.enter()
    const { stores } = this.mods
    const name = (id: string) => stores.archiveNotes.value.find((n) => n.id === id)?.name ?? id
    return Object.fromEntries(
      stores.archiveLeaves.value
        .map((l) => [`${name(l.noteId)}/${l.title}`, l.content] as const)
        .sort(([a], [b]) => (a < b ? -1 : 1))
    )
  }

  /** Priority（仮想リーフ）のバッジを変える（実物の `updatePriorityBadge`） */
  setPriorityBadge(icon: string, color: string): void {
    this.enter()
    this.mods.crud.updatePriorityBadge(icon, color)
  }

  /** ノート内のリーフの並びを `titles` の順に変える（order の振り直し） */
  reorderLeaves(noteName: string, titles: string[]): void {
    this.enter()
    const note = this.rootNote(noteName)
    const next = this.mods.stores.leaves.value.map((l) => {
      if (l.noteId !== note.id) return l
      const idx = titles.indexOf(l.title)
      return idx >= 0 ? { ...l, order: idx } : l
    })
    this.mods.mutations.updateLeaves(next)
    this.mods.mutations.updateNotes([...this.mods.stores.notes.value])
    this.mods.stores.isStructureDirty.value = true
  }

  /** IndexedDB に保存されているリーフ（リーフ ID → 本文）。ストアと別に、永続の側を見る */
  async persistedLeaves(): Promise<Record<string, string>> {
    this.enter()
    const saved = await this.mods.data.loadLeaves()
    return Object.fromEntries(
      saved.map((l) => [l.id, l.content] as const).sort(([a], [b]) => (a < b ? -1 : 1))
    )
  }

  // ------------------------------------------------------------------
  // 状態の観測（アサーション・ゴールデン用）
  // ------------------------------------------------------------------

  state() {
    this.enter()
    const { stores, completeness } = this.mods
    const notes = stores.notes.value
    const noteName = (id: string) => notes.find((n) => n.id === id)?.name ?? id
    return {
      lastKnownCommitSha: stores.lastKnownCommitSha.value,
      isDirty: stores.isDirty.value,
      isStale: stores.isStale.value,
      completeness: completeness.getLocalCompleteness(),
      pushCount: stores.metadata.value.pushCount,
      notes: notes.map((n) => ({ name: n.name, order: n.order })),
      leaves: Object.fromEntries(
        stores.leaves.value
          .map(
            (l) =>
              [`${noteName(l.noteId)}/${l.title}`, { order: l.order, content: l.content }] as const
          )
          .sort(([a], [b]) => (a < b ? -1 : 1))
      ),
    }
  }

  get stores() {
    this.enter()
    return this.mods.stores
  }

  /** この端末の `data`（localStorage の飛行中フラグなど。#433） */
  get data() {
    this.enter()
    return this.mods.data
  }

  get calls(): WireCall[] {
    return this.world.wire.calls.filter((c) => c.device === this.name)
  }
}
