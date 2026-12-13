// #321: 競合時の3方向比較（analyzeConflictMerge）と反映（applyConflictMerge）。
// GitHub 読み出し（fetchCommitSnapshot / fetchRemoteHeadSha）とストアを差し替え、
// 「比較は読むだけ」「比較後の変化では何も書き換えない」「反映後はベースライン＝リモート」を検証する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Leaf, Note, Metadata } from '../types'
import { FakeRemote } from '../api/__tests__/fake-remote/fake-remote'
import { createGitLabWire } from '../api/__tests__/fake-remote/gitlab-wire'

// 同期先の判別だけ GitLab を認識する版に差し替える（GitLab の入口のテスト用。GitHub の設定はそのまま。PR 12a からは本物も GitLab を認識する）
vi.mock('../sync/sync-target', async (importOriginal) =>
  (await import('../api/__tests__/fake-remote/push-kit-mocks')).gitlabAwareSyncTarget(
    importOriginal
  )
)

const stores = vi.hoisted(() => {
  const s = <T>(value: T) => ({ value })
  return {
    notes: s([] as Note[]),
    leaves: s([] as Leaf[]),
    metadata: s({ version: 1, notes: {}, leaves: {}, pushCount: 3 } as Metadata),
    archiveNotes: s([] as Note[]),
    archiveLeaves: s([] as Leaf[]),
    archiveMetadata: s({ version: 1, notes: {}, leaves: {}, pushCount: 0 } as Metadata),
    isStructureDirty: s(false),
    isArchiveLoaded: s(false),
    lastKnownCommitSha: s<string | null>('base-sha'),
    lastPulledPushCount: s(3),
    isStale: s(true),
    leftNote: s<Note | null>(null),
    leftLeaf: s<Leaf | null>(null),
    rightNote: s<Note | null>(null),
    rightLeaf: s<Leaf | null>(null),
    settings: s({ token: 't', repoName: 'o/r' }),
  }
})

const mocks = vi.hoisted(() => ({
  fetchCommitSnapshot: vi.fn(),
  fetchRemoteHeadSha: vi.fn(),
  setLastPushedSnapshot: vi.fn(),
  getArchiveBaseline: vi.fn((): { notes: Note[]; leaves: Leaf[]; exact: boolean } => ({
    notes: [],
    leaves: [],
    exact: true,
  })),
  setArchiveBaseline: vi.fn(),
  loadArchiveCacheForRepo: vi.fn(),
  refreshDirtyState: vi.fn(),
  syncLeafEditors: vi.fn(),
  getComposingLeafIds: vi.fn((): string[] => []),
  archiveRebuild: vi.fn(),
  rebuildLeafStats: vi.fn(),
  restoreStateFromUrl: vi.fn(async () => {}),
  saveNotes: vi.fn(async (_items?: unknown) => {}),
  saveLeaves: vi.fn(async (_items?: unknown) => {}),
  saveArchiveNotes: vi.fn(async () => {}),
  saveArchiveLeaves: vi.fn(async () => {}),
  loadArchiveNotes: vi.fn(async (): Promise<Note[]> => []),
  loadArchiveLeaves: vi.fn(async (): Promise<Leaf[]> => []),
  setPersistedCacheBroken: vi.fn(),
}))

const appState = vi.hoisted(() => ({
  isFirstPriorityFetched: true,
  loadingLeafIds: new Set<string>(),
}))

vi.mock('../stores', () => ({
  ...stores,
  archiveLeafStatsStore: { rebuild: mocks.archiveRebuild },
  setLastPushedSnapshot: mocks.setLastPushedSnapshot,
  getArchiveBaseline: mocks.getArchiveBaseline,
  setArchiveBaseline: mocks.setArchiveBaseline,
  refreshDirtyState: mocks.refreshDirtyState,
  syncLeafEditors: mocks.syncLeafEditors,
  getComposingLeafIds: mocks.getComposingLeafIds,
}))
// blob SHA の計算は本物の crypto.subtle だと fake timer 下で進み方が読めない（負荷で
// fetchCommitSnapshot の呼び出しが時間を進めた後になり flaky になった）ため、決定的な値に差し替える
vi.mock('../api/github/sha', () => ({
  calculateGitBlobSha: vi.fn(async (content: string) => `sha:${content}`),
}))
vi.mock('../data', () => ({
  saveNotes: mocks.saveNotes,
  saveLeaves: mocks.saveLeaves,
  saveArchiveNotes: mocks.saveArchiveNotes,
  saveArchiveLeaves: mocks.saveArchiveLeaves,
  loadArchiveNotes: mocks.loadArchiveNotes,
  // #332 D: アーカイブのキャッシュ（loadArchiveNotes / loadArchiveLeaves の結果）
  loadArchiveCacheForRepo: mocks.loadArchiveCacheForRepo,
  loadArchiveLeaves: mocks.loadArchiveLeaves,
  setPersistedCacheBroken: mocks.setPersistedCacheBroken,
}))
vi.mock('../api', () => ({
  fetchCommitSnapshot: mocks.fetchCommitSnapshot,
  fetchRemoteHeadSha: mocks.fetchRemoteHeadSha,
}))
vi.mock('../app-state.svelte', () => ({
  appState,
  appActions: {
    rebuildLeafStats: mocks.rebuildLeafStats,
    restoreStateFromUrl: mocks.restoreStateFromUrl,
  },
}))

const { analyzeConflictMerge, applyConflictMerge } = await import('./conflict-merge')
const { resetLocalCompleteness, setLocalCacheBroken } = await import('../stores/local-completeness')

const settings = { token: 't', repoName: 'o/r' } as never
const stale = {
  status: 'stale' as const,
  localCommitSha: 'base-sha',
  remoteCommitSha: 'remote-sha',
}

function note(id: string, name: string): Note {
  return { id, name, order: 0 }
}
function leaf(id: string, noteId: string, title: string, content: string): Leaf {
  return { id, noteId, title, content, updatedAt: 1, order: 0 }
}
const meta = (pushCount: number): Metadata => ({ version: 1, notes: {}, leaves: {}, pushCount })
const world = (notes: Note[], leaves: Leaf[], pushCount = 3) => ({
  notes,
  leaves,
  metadata: meta(pushCount),
})
const snapshot = (sha: string, w: ReturnType<typeof world>, extra = {}) => ({
  status: 'success',
  commitSha: sha,
  home: w,
  hasUntrackedEntries: false,
  ...extra,
})

const baseWorld = () =>
  world(
    [note('n1', 'Work')],
    [leaf('a', 'n1', 'Todo', 'one\ntwo\nthree\nfour'), leaf('b', 'n1', 'Memo', 'memo')]
  )

function setLocal(w: ReturnType<typeof world>) {
  stores.notes.value = JSON.parse(JSON.stringify(w.notes))
  stores.leaves.value = JSON.parse(JSON.stringify(w.leaves))
}

beforeEach(() => {
  vi.clearAllMocks()
  appState.isFirstPriorityFetched = true
  appState.loadingLeafIds = new Set()
  stores.isArchiveLoaded.value = false
  stores.isStructureDirty.value = false
  stores.archiveNotes.value = []
  stores.archiveLeaves.value = []
  mocks.getArchiveBaseline.mockReturnValue({ notes: [], leaves: [], exact: true })
  mocks.loadArchiveCacheForRepo.mockImplementation(async () => ({
    notes: await mocks.loadArchiveNotes(),
    leaves: await mocks.loadArchiveLeaves(),
  }))
  mocks.getComposingLeafIds.mockReturnValue([])
  resetLocalCompleteness({ pulledOnce: true, cacheBroken: false })
  mocks.loadArchiveNotes.mockResolvedValue([])
  mocks.loadArchiveLeaves.mockResolvedValue([])
  stores.lastKnownCommitSha.value = 'base-sha'
  stores.isStale.value = true
  stores.leftNote.value = null
  stores.leftLeaf.value = null
  stores.rightNote.value = null
  stores.rightLeaf.value = null
  stores.metadata.value = meta(3)
})

/** ローカル=Todo の1行目を編集、リモート=Todo の4行目を編集＋リーフ追加 */
function setupMergeable() {
  const local = baseWorld()
  local.leaves[0].content = 'ONE\ntwo\nthree\nfour'
  setLocal(local)
  const remote = baseWorld()
  remote.leaves[0].content = 'one\ntwo\nthree\nFOUR'
  remote.leaves.push(leaf('c', 'n1', 'Added', 'new'))
  remote.metadata = meta(4)
  mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
    sha === 'base-sha' ? snapshot('base-sha', baseWorld()) : snapshot('remote-sha', remote)
  )
  return { local, remote }
}

describe('analyzeConflictMerge', () => {
  it('マージ可能: 結果を返し、ストアは書き換えない', async () => {
    setupMergeable()
    const before = JSON.stringify(stores.leaves.value)

    const analysis = await analyzeConflictMerge(stale, settings)

    expect(analysis.status).toBe('mergeable')
    if (analysis.status !== 'mergeable') return
    expect(analysis.plan.home.merged.leaves.find((l) => l.id === 'a')?.content).toBe(
      'ONE\ntwo\nthree\nFOUR'
    )
    // base と remote を SHA 指定で読む（ブランチ名ではない）
    expect(mocks.fetchCommitSnapshot.mock.calls.map((c) => c[1])).toEqual([
      'base-sha',
      'remote-sha',
    ])
    expect(JSON.stringify(stores.leaves.value)).toBe(before)
    expect(mocks.setLastPushedSnapshot).not.toHaveBeenCalled()
  })

  it('ローカルの本文の blob SHA を取得キャッシュに入れて渡す（変わらない本文は取りに行かない）', async () => {
    setupMergeable()
    await analyzeConflictMerge(stale, settings)
    const cache = mocks.fetchCommitSnapshot.mock.calls[0][2].contentCache as Map<string, string>
    expect([...cache.values()].sort()).toEqual(['ONE\ntwo\nthree\nfour', 'memo'].sort())
  })

  it('競合: 対象と種類を返す', async () => {
    const local = baseWorld()
    local.leaves[1].content = 'local memo'
    setLocal(local)
    const remote = baseWorld()
    remote.leaves[1].content = 'remote memo'
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
      sha === 'base-sha' ? snapshot('base-sha', baseWorld()) : snapshot('remote-sha', remote)
    )
    const analysis = await analyzeConflictMerge(stale, settings)
    expect(analysis.status).toBe('conflicts')
    if (analysis.status !== 'conflicts') return
    expect(analysis.conflicts).toHaveLength(1)
    expect(analysis.conflicts[0]).toMatchObject({
      world: 'home',
      kind: 'content',
      path: 'Work/Memo',
    })
  })

  it('stale でない（check_failed 等）なら比較せず「リモートの状態不明」', async () => {
    const analysis = await analyzeConflictMerge(
      { status: 'check_failed', reason: { status: 'network_error' } },
      settings
    )
    expect(analysis).toEqual({ status: 'unavailable', reason: 'remoteStateUnknown' })
    expect(mocks.fetchCommitSnapshot).not.toHaveBeenCalled()
  })

  it('共通の基準が取得できない（コミットが無い）なら判定不能', async () => {
    setLocal(baseWorld())
    mocks.fetchCommitSnapshot.mockResolvedValue({ status: 'error', reason: 'notFound' })
    expect(await analyzeConflictMerge(stale, settings)).toEqual({
      status: 'unavailable',
      reason: 'baseUnavailable',
    })
  })

  it('base に ID の記録が無いファイルがあれば判定不能（対応づけられない）', async () => {
    setLocal(baseWorld())
    mocks.fetchCommitSnapshot.mockResolvedValue(
      snapshot('base-sha', baseWorld(), { hasUntrackedEntries: true })
    )
    expect(await analyzeConflictMerge(stale, settings)).toEqual({
      status: 'unavailable',
      reason: 'untracked',
    })
  })

  it('リモートの読み出し失敗は判定不能（大きすぎる tree / 利用上限は理由を分ける）', async () => {
    setLocal(baseWorld())
    for (const [reason, expected] of [
      ['network', 'remoteUnavailable'],
      ['truncated', 'tooLarge'],
      ['rateLimited', 'rateLimited'],
    ]) {
      mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
        sha === 'base-sha' ? snapshot('base-sha', baseWorld()) : { status: 'error', reason }
      )
      expect(await analyzeConflictMerge(stale, settings)).toEqual({
        status: 'unavailable',
        reason: expected,
      })
    }
  })

  it('ローカルの読み込み途中なら判定不能（欠けたリーフを削除と誤認しない）', async () => {
    appState.loadingLeafIds = new Set(['a'])
    expect(await analyzeConflictMerge(stale, settings)).toEqual({
      status: 'unavailable',
      reason: 'localIncomplete',
    })
    expect(mocks.fetchCommitSnapshot).not.toHaveBeenCalled()
  })

  it('予期しない例外は判定不能（failed）', async () => {
    setLocal(baseWorld())
    mocks.fetchCommitSnapshot.mockRejectedValue(new Error('boom'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await analyzeConflictMerge(stale, settings)).toEqual({
      status: 'unavailable',
      reason: 'failed',
    })
    spy.mockRestore()
  })
})

describe('applyConflictMerge', () => {
  async function mergeablePlan() {
    const ctx = setupMergeable()
    const analysis = await analyzeConflictMerge(stale, settings)
    if (analysis.status !== 'mergeable') throw new Error('expected mergeable')
    return { ...ctx, plan: analysis.plan }
  }

  it('反映: ローカル=マージ結果、ベースライン=リモート、SHA=リモート、保存まで行う', async () => {
    const { plan, remote } = await mergeablePlan()
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'remote-sha' })
    stores.leftNote.value = stores.notes.value[0]
    stores.leftLeaf.value = stores.leaves.value[0]

    const result = await applyConflictMerge(plan, settings)

    expect(result).toEqual({ status: 'applied' })
    const byId = new Map(stores.leaves.value.map((l) => [l.id, l]))
    expect(byId.get('a')?.content).toBe('ONE\ntwo\nthree\nFOUR')
    expect(byId.get('c')?.content).toBe('new')
    expect(mocks.setLastPushedSnapshot).toHaveBeenCalledWith(
      remote.notes,
      remote.leaves,
      undefined,
      undefined
    )
    expect(stores.lastKnownCommitSha.value).toBe('remote-sha')
    expect(stores.lastPulledPushCount.value).toBe(4)
    expect(stores.isStale.value).toBe(false)
    expect(mocks.refreshDirtyState).toHaveBeenCalled()
    expect(mocks.saveLeaves).toHaveBeenCalledWith(stores.leaves.value)
    // 開いていたリーフの参照は新しいオブジェクトに差し替わり、エディタへ本文を流す
    expect(stores.leftLeaf.value?.content).toBe('ONE\ntwo\nthree\nFOUR')
    // 聞かずに反映するので、エディタの取り消しの対象にしない
    expect(mocks.syncLeafEditors).toHaveBeenCalledWith('a', 'ONE\ntwo\nthree\nFOUR', undefined, {
      undoable: false,
    })
  })

  it('比較後にリモートが進んでいたら何も書き換えずに changed(remote)', async () => {
    const { plan } = await mergeablePlan()
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'newer-sha' })
    const before = JSON.stringify(stores.leaves.value)

    expect(await applyConflictMerge(plan, settings)).toEqual({ status: 'changed', side: 'remote' })
    expect(JSON.stringify(stores.leaves.value)).toBe(before)
    expect(stores.lastKnownCommitSha.value).toBe('base-sha')
    expect(mocks.setLastPushedSnapshot).not.toHaveBeenCalled()
    expect(mocks.saveLeaves).not.toHaveBeenCalled()
  })

  it('比較後にローカルが変わっていたら何も書き換えずに changed(local)', async () => {
    const { plan } = await mergeablePlan()
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'remote-sha' })
    stores.leaves.value[1].content = 'typed after compare'

    expect(await applyConflictMerge(plan, settings)).toEqual({ status: 'changed', side: 'local' })
    expect(stores.leaves.value[1].content).toBe('typed after compare')
    expect(stores.lastKnownCommitSha.value).toBe('base-sha')
    expect(mocks.setLastPushedSnapshot).not.toHaveBeenCalled()
  })

  it('リモートの状態を確認できなければ何も書き換えずに failed', async () => {
    const { plan } = await mergeablePlan()
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'network_error' })
    const before = JSON.stringify(stores.leaves.value)

    expect(await applyConflictMerge(plan, settings)).toEqual({ status: 'failed', reason: 'remote' })
    expect(JSON.stringify(stores.leaves.value)).toBe(before)
    expect(stores.lastKnownCommitSha.value).toBe('base-sha')
  })

  it('S4: 反映前のリモート確認が返らなくても時間上限で failed(remote) になる（ロックを残さない）', async () => {
    const { plan } = await mergeablePlan()
    vi.useFakeTimers()
    try {
      mocks.fetchRemoteHeadSha.mockReturnValue(new Promise(() => {}))
      const pending = applyConflictMerge(plan, settings)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await pending).toEqual({ status: 'failed', reason: 'remote' })
      expect(stores.lastKnownCommitSha.value).toBe('base-sha')
    } finally {
      vi.useRealTimers()
    }
  })

  it('S2: IndexedDB への保存を SHA・ベースラインより先に行う', async () => {
    const { plan } = await mergeablePlan()
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'remote-sha' })
    const shaAtSave: (string | null)[] = []
    mocks.saveLeaves.mockImplementationOnce(async () => {
      shaAtSave.push(stores.lastKnownCommitSha.value)
      expect(mocks.setLastPushedSnapshot).not.toHaveBeenCalled()
    })

    expect(await applyConflictMerge(plan, settings)).toEqual({ status: 'applied' })
    expect(shaAtSave).toEqual(['base-sha'])
    expect(stores.lastKnownCommitSha.value).toBe('remote-sha')
  })

  it('S2: 保存に失敗したら SHA・ベースライン・ストアを進めずに failed(save)', async () => {
    const { plan } = await mergeablePlan()
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'remote-sha' })
    mocks.saveLeaves.mockRejectedValueOnce(new Error('quota'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const before = JSON.stringify(stores.leaves.value)

    expect(await applyConflictMerge(plan, settings)).toEqual({ status: 'failed', reason: 'save' })
    expect(JSON.stringify(stores.leaves.value)).toBe(before)
    expect(stores.lastKnownCommitSha.value).toBe('base-sha')
    expect(stores.isStale.value).toBe(true)
    expect(mocks.setLastPushedSnapshot).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('保存対象外（仮想ノート配下）のローカル項目はそのまま残す', async () => {
    const { plan } = await mergeablePlan()
    const virtualNote = note('__offline__', 'Offline')
    const virtualLeaf = leaf('__offline_leaf__', '__offline__', 'Offline', 'keep')
    // 比較時の内容（保存対象だけ）には影響しないので fingerprint は変わらない
    stores.notes.value = [...stores.notes.value, virtualNote]
    stores.leaves.value = [...stores.leaves.value, virtualLeaf]
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'remote-sha' })

    expect(await applyConflictMerge(plan, settings)).toEqual({ status: 'applied' })
    expect(stores.notes.value.some((n) => n.id === '__offline__')).toBe(true)
    expect(stores.leaves.value.find((l) => l.id === '__offline_leaf__')?.content).toBe('keep')
  })

  it('開いていたリーフがマージで消えたら、ペインを空にして URL から復元する', async () => {
    // ローカルは Memo を未変更、リモートが Memo を削除 → マージで消える
    setLocal(baseWorld())
    const remote = baseWorld()
    remote.leaves = remote.leaves.filter((l) => l.id !== 'b')
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
      sha === 'base-sha' ? snapshot('base-sha', baseWorld()) : snapshot('remote-sha', remote)
    )
    const analysis = await analyzeConflictMerge(stale, settings)
    if (analysis.status !== 'mergeable') throw new Error('expected mergeable')
    stores.leftLeaf.value = stores.leaves.value[1]
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'remote-sha' })

    await applyConflictMerge(analysis.plan, settings)

    expect(stores.leftLeaf.value).toBeNull()
    expect(mocks.restoreStateFromUrl).toHaveBeenCalled()
  })
})

describe('analyzeConflictMerge（レビュー指摘の追加分）', () => {
  it('S4: 比較の通信が返らなくても時間上限で timeout（理由つきで従来の選択肢へ）', async () => {
    setLocal(baseWorld())
    vi.useFakeTimers()
    try {
      let signal: AbortSignal | undefined
      mocks.fetchCommitSnapshot.mockImplementation(
        (_s: unknown, _sha: string, opts: { signal: AbortSignal }) => {
          signal = opts.signal
          return new Promise(() => {})
        }
      )
      const pending = analyzeConflictMerge(stale, settings)
      // 時間を進める前に、比較が通信（fetchCommitSnapshot）まで到達したことを待つ
      await vi.waitFor(() => expect(mocks.fetchCommitSnapshot).toHaveBeenCalled())
      await vi.advanceTimersByTimeAsync(20_000)
      expect(await pending).toEqual({ status: 'unavailable', reason: 'timeout' })
      expect(signal?.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('metadata.json の破損は専用の理由（基準・リモートの取得失敗と分ける）', async () => {
    setLocal(baseWorld())
    mocks.fetchCommitSnapshot.mockResolvedValue({ status: 'error', reason: 'metadataInvalid' })
    expect(await analyzeConflictMerge(stale, settings)).toEqual({
      status: 'unavailable',
      reason: 'metadataInvalid',
    })
  })

  it('M2: アーカイブを base より新しいコミットから読んでいたら判定不能（他端末の削除を復活させない）', async () => {
    // C1(base): アーカイブ空 → 他端末が C2 で X を追加 → 自分は C2 の時点でアーカイブを読込
    // → 他端末が C3 で X を削除。ローカルのアーカイブには X があるが、base(C1) には無いので
    // そのまま比べると「ローカルで追加」と誤認して X を復活させてしまう
    setLocal(baseWorld())
    stores.isArchiveLoaded.value = true
    const x = leaf('x', 'o1', 'X', 'archived')
    stores.archiveNotes.value = [note('o1', 'Old')]
    stores.archiveLeaves.value = [x]
    mocks.getArchiveBaseline.mockReturnValue({
      notes: [note('o1', 'Old')],
      leaves: [x],
      exact: true,
    })
    const emptyArchive = world([note('o1', 'Old')], [])
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
      snapshot(sha, baseWorld(), { archive: emptyArchive })
    )

    expect(await analyzeConflictMerge(stale, settings)).toEqual({
      status: 'unavailable',
      reason: 'archiveOutOfDate',
    })
  })

  it('M2: アーカイブのベースラインが base と一致すれば、アーカイブも含めてマージできる', async () => {
    setLocal(baseWorld())
    stores.isArchiveLoaded.value = true
    const x = leaf('x', 'o1', 'X', 'archived')
    stores.archiveNotes.value = [note('o1', 'Old')]
    stores.archiveLeaves.value = [{ ...x, content: 'archived local' }]
    mocks.getArchiveBaseline.mockReturnValue({
      notes: [note('o1', 'Old')],
      leaves: [x],
      exact: true,
    })
    const archiveAt = world([note('o1', 'Old')], [x])
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
      snapshot(sha, baseWorld(), { archive: archiveAt })
    )

    const analysis = await analyzeConflictMerge(stale, settings)
    expect(analysis.status).toBe('mergeable')
    if (analysis.status !== 'mergeable') return
    expect(analysis.plan.archive?.merged.leaves[0].content).toBe('archived local')
  })

  it('Priority バッジを双方が別々に変えたら競合', async () => {
    setLocal(baseWorld())
    const withPriority = (icon: string): Metadata => ({
      ...meta(3),
      leaves: { __priority__: { id: '__priority__', updatedAt: 0, order: 0, badgeIcon: icon } },
    })
    stores.metadata.value = withPriority('local-icon')
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) => {
      const w = baseWorld()
      w.metadata = sha === 'base-sha' ? meta(3) : withPriority('remote-icon')
      return snapshot(sha, w)
    })

    const analysis = await analyzeConflictMerge(stale, settings)
    expect(analysis.status).toBe('conflicts')
    if (analysis.status !== 'conflicts') return
    expect(analysis.conflicts).toEqual([
      { world: 'home', kind: 'attribute', target: 'leaf', path: 'Priority', field: 'badge' },
    ])
  })
})

describe('全経路対応・保存の整合（追加分）', () => {
  // #360 T38: 基準が無い（一度も同期していない）stale は、手元が完全でないなら判定不能
  it.each([
    ['欠けうる', { pulledOnce: true, cacheBroken: true }],
    ['記録なし', { pulledOnce: false, cacheBroken: false }],
  ])('基準 SHA が null の stale × %s: baseUnavailable', async (_n, state) => {
    resetLocalCompleteness(state)
    setLocal(baseWorld())
    expect(await analyzeConflictMerge({ ...stale, localCommitSha: null }, settings)).toEqual({
      status: 'unavailable',
      reason: 'baseUnavailable',
    })
    expect(mocks.fetchCommitSnapshot).not.toHaveBeenCalled()
  })

  describe('一度も同期していない（基準 SHA が null）が、手元が完全（空のリモートを Pull 済み）(#360 T38)', () => {
    const neverSynced = { ...stale, localCommitSha: null }
    const emptyWorld = () => world([], [], 0)

    it('基準を「空」として比べる: 基準のコミットは取りに行かず、双方が足したものは両方残る', async () => {
      const local = world([note('n1', 'Mine')], [leaf('a', 'n1', 'Todo', 'mine')])
      setLocal(local)
      const remote = world([note('n2', 'Theirs')], [leaf('b', 'n2', 'Memo', 'theirs')], 1)
      mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
        snapshot(sha, remote)
      )

      const analysis = await analyzeConflictMerge(neverSynced, settings)

      expect(mocks.fetchCommitSnapshot.mock.calls.map((c) => c[1])).toEqual(['remote-sha'])
      expect(analysis.status).toBe('mergeable')
      if (analysis.status !== 'mergeable') return
      expect(analysis.plan.baseSha).toBeNull()
      expect(analysis.plan.remoteSha).toBe('remote-sha')
      expect(analysis.plan.home.merged.notes.map((n) => n.name).sort()).toEqual(['Mine', 'Theirs'])
      expect(analysis.plan.home.merged.leaves.map((l) => l.id).sort()).toEqual(['a', 'b'])
      expect(analysis.plan.changesLocal).toBe(true)
    })

    it('同じ名前のノートを双方が足したら競合', async () => {
      setLocal(world([note('n1', 'Work')], [leaf('a', 'n1', 'Todo', 'mine')]))
      const remote = world([note('n2', 'Work')], [leaf('b', 'n2', 'Memo', 'theirs')], 1)
      mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
        snapshot(sha, remote)
      )
      expect((await analyzeConflictMerge(neverSynced, settings)).status).toBe('conflicts')
    })

    it('手元が空でも、リモートの中身を取り込める（localEmpty にならない）', async () => {
      setLocal(emptyWorld())
      const remote = world([note('n2', 'Theirs')], [leaf('b', 'n2', 'Memo', 'theirs')], 1)
      mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
        snapshot(sha, remote)
      )
      const analysis = await analyzeConflictMerge(neverSynced, settings)
      expect(analysis.status).toBe('mergeable')
      if (analysis.status !== 'mergeable') return
      expect(analysis.plan.home.merged.notes.map((n) => n.id)).toEqual(['n2'])
    })

    it('前提が破れて基準が実は空でなくても、手元の項目は消えない（リモートの削除が反映されないだけ）', async () => {
      // 手元に X がある。リモートに X は無い（本来なら削除かもしれないが、空基準では手元の追加に見える）
      setLocal(world([note('n1', 'X')], [leaf('a', 'n1', 'Todo', 'mine')]))
      const remote = world([note('n2', 'Y')], [leaf('b', 'n2', 'Memo', 'theirs')], 1)
      mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
        snapshot(sha, remote)
      )
      const analysis = await analyzeConflictMerge(neverSynced, settings)
      expect(analysis.status).toBe('mergeable')
      if (analysis.status !== 'mergeable') return
      expect(analysis.plan.home.merged.notes.map((n) => n.name).sort()).toEqual(['X', 'Y'])
    })

    it('リモートの読み出し失敗は判定不能（remoteUnavailable）', async () => {
      setLocal(baseWorld())
      mocks.fetchCommitSnapshot.mockResolvedValue({ status: 'error', reason: 'notFound' })
      expect(await analyzeConflictMerge(neverSynced, settings)).toEqual({
        status: 'unavailable',
        reason: 'remoteUnavailable',
      })
    })

    it('Pull の途中（先読み前）なら localIncomplete（完全でも読み込み中は比べない）', async () => {
      setLocal(baseWorld())
      appState.isFirstPriorityFetched = false
      expect(await analyzeConflictMerge(neverSynced, settings)).toEqual({
        status: 'unavailable',
        reason: 'localIncomplete',
      })
    })

    it('up_to_date（リモートが空など）で SHA が null のままなら、今までどおり判定不能', async () => {
      stores.lastKnownCommitSha.value = null
      expect(await analyzeConflictMerge({ status: 'up_to_date' }, settings)).toEqual({
        status: 'unavailable',
        reason: 'baseUnavailable',
      })
    })
  })

  it('up_to_date（起動時の未 Push 確認など）は最後に同期したコミットを base とリモートの両方に使う', async () => {
    const local = baseWorld()
    local.leaves[1].content = 'local only'
    setLocal(local)
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
      snapshot(sha, baseWorld())
    )

    const analysis = await analyzeConflictMerge({ status: 'up_to_date' }, settings)

    // N2: base とリモートが同じコミットなので読み出しは1回だけ（使い回す）
    expect(mocks.fetchCommitSnapshot.mock.calls.map((c) => c[1])).toEqual(['base-sha'])
    expect(analysis.status).toBe('mergeable')
    if (analysis.status !== 'mergeable') return
    expect(analysis.plan.remoteSha).toBe('base-sha')
    expect(analysis.plan.home.merged.leaves.find((l) => l.id === 'b')?.content).toBe('local only')
  })

  it('up_to_date でも最後に同期したコミットが無ければ判定不能', async () => {
    stores.lastKnownCommitSha.value = null
    expect(await analyzeConflictMerge({ status: 'up_to_date' }, settings)).toEqual({
      status: 'unavailable',
      reason: 'baseUnavailable',
    })
  })

  async function mergeablePlan2() {
    setupMergeable()
    const analysis = await analyzeConflictMerge(stale, settings)
    if (analysis.status !== 'mergeable') throw new Error('expected mergeable')
    return analysis.plan
  }

  it('should-2: 保存が一部だけ失敗したら、IndexedDB を現在のメモリの内容で保存し直す', async () => {
    const plan = await mergeablePlan2()
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'remote-sha' })
    mocks.saveLeaves.mockRejectedValueOnce(new Error('quota'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const memoryLeaves = JSON.parse(JSON.stringify(stores.leaves.value))

    expect(await applyConflictMerge(plan, settings)).toEqual({ status: 'failed', reason: 'save' })
    // 1回目: マージ結果（notes は成功・leaves は失敗）、2回目: メモリの内容で保存し直し
    expect(mocks.saveNotes).toHaveBeenCalledTimes(2)
    expect(mocks.saveLeaves).toHaveBeenCalledTimes(2)
    expect(mocks.saveNotes.mock.calls[1][0]).toEqual(stores.notes.value)
    expect(mocks.saveLeaves.mock.calls[1][0]).toEqual(memoryLeaves)
    spy.mockRestore()
  })

  it('should-2: 保存の後でローカルが変わっていたら、反映せずメモリの内容で保存し直す', async () => {
    const plan = await mergeablePlan2()
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'remote-sha' })
    mocks.saveLeaves.mockImplementationOnce(async () => {
      stores.leaves.value[1].content = 'typed during save'
    })

    expect(await applyConflictMerge(plan, settings)).toEqual({ status: 'changed', side: 'local' })
    expect(stores.lastKnownCommitSha.value).toBe('base-sha')
    const lastSaved = mocks.saveLeaves.mock.calls.at(-1)![0] as Leaf[]
    expect(lastSaved.find((l) => l.id === 'b')?.content).toBe('typed during save')
  })

  it('nit: 反映前の HEAD 確認は時間上限で通信も打ち切る（signal を渡す）', async () => {
    const plan = await mergeablePlan2()
    vi.useFakeTimers()
    try {
      let signal: AbortSignal | undefined
      mocks.fetchRemoteHeadSha.mockImplementation((_s: unknown, sig: AbortSignal) => {
        signal = sig
        return new Promise(() => {})
      })
      const pending = applyConflictMerge(plan, settings)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await pending).toEqual({ status: 'failed', reason: 'remote' })
      expect(signal?.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('should-1: アーカイブのタイトルを Push の正規化で比べる（11/25 memo・90文字・空白2つ が読み戻しと一致）', async () => {
    setLocal(baseWorld())
    stores.isArchiveLoaded.value = true
    const long = 'x'.repeat(90)
    const raw = [
      leaf('p', 'o1', '11/25 memo', 'p'),
      leaf('q', 'o1', long, 'q'),
      leaf('r', 'o1', 'a  b', 'r'),
    ]
    stores.archiveNotes.value = [note('o1', 'Old')]
    stores.archiveLeaves.value = raw
    mocks.getArchiveBaseline.mockReturnValue({
      notes: [note('o1', 'Old')],
      leaves: raw,
      exact: true,
    })
    // tree から読み戻すとファイル名（サニタイズ後）がタイトルになる
    const readBack = world(
      [note('o1', 'Old')],
      [
        leaf('p', 'o1', '11-25 memo', 'p'),
        leaf('q', 'o1', 'x'.repeat(80), 'q'),
        leaf('r', 'o1', 'a b', 'r'),
      ]
    )
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
      snapshot(sha, baseWorld(), { archive: readBack })
    )

    const analysis = await analyzeConflictMerge(stale, settings)
    expect(analysis.status).toBe('mergeable')
  })
})

describe('聞かずに反映するための保護 (#321)', () => {
  async function plan() {
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'remote-sha' })
    const analysis = await analyzeConflictMerge(stale, settings)
    if (analysis.status !== 'mergeable') throw new Error(analysis.status)
    return analysis.plan
  }

  it('比較後に Priority バッジが変わったら反映しない', async () => {
    setupMergeable()
    const p = await plan()
    stores.metadata.value = {
      ...meta(3),
      leaves: { __priority__: { badgeIcon: 'star', badgeColor: 'red' } as never },
    }
    expect(await applyConflictMerge(p, settings)).toEqual({ status: 'changed', side: 'local' })
    expect(mocks.setLastPushedSnapshot).not.toHaveBeenCalled()
  })

  it('反映で本文が変わるリーフを IME 変換中なら反映しない', async () => {
    setupMergeable()
    const p = await plan()
    mocks.getComposingLeafIds.mockReturnValue(['a'])
    expect(await applyConflictMerge(p, settings)).toEqual({ status: 'changed', side: 'local' })
    expect(mocks.setLastPushedSnapshot).not.toHaveBeenCalled()
    expect(mocks.saveLeaves).not.toHaveBeenCalled()
    expect(stores.lastKnownCommitSha.value).toBe('base-sha')
  })

  it('保存を待つ間に変換が始まっても反映せず、保存をメモリの内容に戻す', async () => {
    setupMergeable()
    const p = await plan()
    mocks.saveLeaves.mockImplementationOnce(async () => {
      mocks.getComposingLeafIds.mockReturnValue(['a'])
    })
    expect(await applyConflictMerge(p, settings)).toEqual({ status: 'changed', side: 'local' })
    expect(mocks.saveLeaves).toHaveBeenLastCalledWith(stores.leaves.value)
    expect(mocks.setLastPushedSnapshot).not.toHaveBeenCalled()
  })

  it('本文が変わらないリーフや同期対象外の変換中は反映を止めない', async () => {
    setupMergeable()
    const p = await plan()
    mocks.getComposingLeafIds.mockReturnValue(['b', '__offline__'])
    expect(await applyConflictMerge(p, settings)).toEqual({ status: 'applied' })
  })
})

// 聞かずに反映すると、手元の欠けはそのままリモートの変更になる (#321)
describe('手元の削除と、欠けた内容', () => {
  async function mergeable() {
    const analysis = await analyzeConflictMerge(stale, settings)
    if (analysis.status !== 'mergeable') throw new Error(JSON.stringify(analysis))
    return analysis.plan
  }

  it('手元の削除は、競合が無ければ他の変更と同じくマージする', async () => {
    const { local } = setupMergeable()
    setLocal({ ...local, leaves: local.leaves.filter((l) => l.id !== 'b') })
    const plan = await mergeable()
    expect(plan.home.merged.leaves.map((l) => l.id).sort()).toEqual(['a', 'c'])
  })

  // IndexedDB の読み出し失敗は空配列になる。全削除として反映しない
  it.each([
    ['ノートもリーフも空', world([], [])],
    ['リーフだけが空', world([note('n1', 'Work')], [])],
    ['ノートだけが空', world([], baseWorld().leaves)],
  ])('手元が%sで基準にはあるなら、マージしない', async (_label, local) => {
    setupMergeable()
    setLocal(local)
    expect(await analyzeConflictMerge(stale, settings)).toEqual({
      status: 'unavailable',
      reason: 'localEmpty',
    })
  })

  it('手元がそろっている記録の無いキャッシュは、通信せずにマージしないと判定する', async () => {
    setupMergeable()
    resetLocalCompleteness({ pulledOnce: false, cacheBroken: false })
    expect(await analyzeConflictMerge(stale, settings)).toEqual({
      status: 'unavailable',
      reason: 'completenessUnknown',
    })
    expect(mocks.fetchCommitSnapshot).not.toHaveBeenCalled()
  })

  it('未 Push のアーカイブ移動（アーカイブ未ロードで、消えるリーフがアーカイブのキャッシュにある）は、キャッシュを読んでアーカイブも含めてマージする（#332 D）', async () => {
    const { local } = setupMergeable()
    setLocal({ ...local, leaves: local.leaves.filter((l) => l.id !== 'b') })
    // 端末のキャッシュ: 移動先のアーカイブに b がある（base のアーカイブは空）
    const archivedNote = note('o1', 'Old')
    const moved = leaf('b', 'o1', 'Memo', 'memo')
    mocks.loadArchiveNotes.mockResolvedValue([archivedNote])
    mocks.loadArchiveLeaves.mockResolvedValue([moved])
    const emptyArchive = world([], [])
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
      sha === 'base-sha'
        ? snapshot('base-sha', baseWorld(), { archive: emptyArchive })
        : snapshot(
            'remote-sha',
            { ...baseWorld(), leaves: [...baseWorld().leaves, leaf('c', 'n1', 'Added', 'new')] },
            { archive: emptyArchive }
          )
    )
    // キャッシュから読んだアーカイブのベースラインは exact でない（未 Push の編集が入っている）
    mocks.getArchiveBaseline.mockReturnValue({
      notes: [archivedNote],
      leaves: [moved],
      exact: false,
    })

    const analysis = await analyzeConflictMerge(stale, settings)
    expect(analysis.status).toBe('mergeable')
    if (analysis.status !== 'mergeable') return
    expect(stores.isArchiveLoaded.value).toBe(true)
    expect(mocks.setArchiveBaseline).toHaveBeenCalledWith([archivedNote], [moved], false)
    expect(mocks.fetchCommitSnapshot.mock.calls[0][2]).toMatchObject({ includeArchive: true })
    // 移動先のアーカイブに b が残る。home からは消えたまま
    expect(analysis.plan.archive?.merged.leaves.map((l) => l.id)).toEqual(['b'])
    expect(analysis.plan.home.merged.leaves.map((l) => l.id).sort()).toEqual(['a', 'c'])
  })

  it('アーカイブのキャッシュを読めない（リポ切替の保留中など）なら、比較しない（別リポの内容を使わない）', async () => {
    setupMergeable()
    mocks.loadArchiveCacheForRepo.mockResolvedValue(null)
    expect(await analyzeConflictMerge(stale, settings)).toEqual({
      status: 'unavailable',
      reason: 'failed',
    })
    expect(mocks.fetchCommitSnapshot).not.toHaveBeenCalled()
    expect(stores.isArchiveLoaded.value).toBe(false)
  })

  it('アーカイブのキャッシュが空（アーカイブを使っていない端末）なら、アーカイブを含めずに従来どおりマージする', async () => {
    setupMergeable()
    const analysis = await analyzeConflictMerge(stale, settings)
    expect(analysis.status).toBe('mergeable')
    expect(stores.isArchiveLoaded.value).toBe(false)
    expect(mocks.fetchCommitSnapshot.mock.calls[0][2]).toMatchObject({ includeArchive: false })
  })

  it('キャッシュから読んだアーカイブ（exact でない）は、ベースラインが base と違っても判定不能にしない', async () => {
    const { remote } = setupMergeable()
    const x = leaf('x', 'o1', 'X', 'archived')
    mocks.loadArchiveNotes.mockResolvedValue([note('o1', 'Old')])
    mocks.loadArchiveLeaves.mockResolvedValue([{ ...x, content: 'edited on this device' }])
    mocks.getArchiveBaseline.mockReturnValue({
      notes: [note('o1', 'Old')],
      leaves: [{ ...x, content: 'edited on this device' }],
      exact: false,
    })
    const archiveAt = world([note('o1', 'Old')], [x])
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
      snapshot(sha, sha === 'base-sha' ? baseWorld() : remote, { archive: archiveAt })
    )
    const analysis = await analyzeConflictMerge(stale, settings)
    expect(analysis.status).toBe('mergeable')
    if (analysis.status !== 'mergeable') return
    expect(analysis.plan.archive?.merged.leaves[0].content).toBe('edited on this device')
  })

  it('ロード済みのアーカイブが一部欠けていれば、base と一致しないので比較しない', async () => {
    setupMergeable()
    const archived = world([note('z', 'Old')], [leaf('y', 'z', 'Y', 'y'), leaf('x', 'z', 'X', 'x')])
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
      snapshot(sha, baseWorld(), { archive: archived })
    )
    stores.isArchiveLoaded.value = true
    const partial = { notes: archived.notes, leaves: [archived.leaves[0]] }
    stores.archiveNotes.value = partial.notes
    stores.archiveLeaves.value = partial.leaves
    mocks.getArchiveBaseline.mockReturnValue({ ...partial, exact: true })
    expect(await analyzeConflictMerge(stale, settings)).toEqual({
      status: 'unavailable',
      reason: 'archiveOutOfDate',
    })
  })

  // 削除以外の欠け方: 途中で終わった Pull のキャッシュには、基準より新しい時点の本文が混ざる
  it('別の時点の本文が混ざると、削除が無くてもマージはリモートを巻き戻せる。未完了の内容はマージしない', async () => {
    // 基準=C1。手元は途中の Pull で取った C2 の本文。リモート HEAD は C1 の本文に戻っている
    const mixed = baseWorld()
    mixed.leaves[1].content = 'from C2'
    setLocal(mixed)
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
      snapshot(sha, baseWorld())
    )
    const unguarded = await mergeable()
    expect(unguarded.home.merged.leaves.find((l) => l.id === 'b')?.content).toBe('from C2')

    setLocalCacheBroken(true)
    expect(await analyzeConflictMerge(stale, settings)).toEqual({
      status: 'unavailable',
      reason: 'localIncomplete',
    })
  })
})

describe('反映で手元が変わるか（通知の条件、#321）', () => {
  async function changesLocal() {
    const analysis = await analyzeConflictMerge(stale, settings)
    if (analysis.status !== 'mergeable') throw new Error(analysis.status)
    return analysis.plan.changesLocal
  }

  it('リモートの変更を取り込むなら true', async () => {
    setupMergeable()
    expect(await changesLocal()).toBe(true)
  })

  it('手元だけが変わっていて取り込むものが無いなら false', async () => {
    const local = baseWorld()
    local.leaves[0].content = 'ONE'
    setLocal(local)
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
      snapshot(sha, baseWorld())
    )
    expect(await changesLocal()).toBe(false)
  })

  it('リモートの Priority バッジだけを取り込む場合も true', async () => {
    setLocal(baseWorld())
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
      sha === 'base-sha'
        ? snapshot('base-sha', baseWorld())
        : snapshot('remote-sha', {
            ...baseWorld(),
            metadata: {
              ...meta(4),
              leaves: { __priority__: { badgeIcon: 'star', badgeColor: 'red' } as never },
            },
          })
    )
    expect(await changesLocal()).toBe(true)
  })
})

// 背景化・離脱時の保存（#325）や自動保存は、反映がマージ結果の保存を待つ間にも走る
describe('反映中に別の保存が割り込んでも、キャッシュは古いままにならない (#321 / #325)', () => {
  it('割り込んだ反映前の内容より後に、マージ結果を保存する', async () => {
    setupMergeable()
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'remote-sha' })
    const analysis = await analyzeConflictMerge(stale, settings)
    if (analysis.status !== 'mergeable') throw new Error(analysis.status)
    // IndexedDB は最後に始めた書き込みが残る
    let persisted: unknown
    mocks.saveLeaves.mockImplementation(async (items?: unknown) => {
      persisted = items
    })
    mocks.saveNotes.mockImplementationOnce(async () => {
      // マージ結果の書き込みを始めた後、完了を待つ間に、反映前のメモリの保存が走る
      await Promise.resolve()
      await mocks.saveLeaves(stores.leaves.value)
    })

    expect(await applyConflictMerge(analysis.plan, settings)).toEqual({ status: 'applied' })

    expect(persisted).toBe(stores.leaves.value)
    expect(stores.leaves.value.find((l) => l.id === 'a')?.content).toBe('ONE\ntwo\nthree\nFOUR')
    mocks.saveLeaves.mockReset()
    mocks.saveNotes.mockReset()
  })
})

// 反映は IndexedDB・メモリ・最後の同期コミットを順に進める。どこかで失敗・終了しても、
// 中身とコミットが食い違うキャッシュを、次の起動で正常扱いにしない (#321)
describe('反映中のキャッシュの記録', () => {
  const records = () => mocks.setPersistedCacheBroken.mock.calls
  async function plan() {
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'remote-sha' })
    const analysis = await analyzeConflictMerge(stale, settings)
    if (analysis.status !== 'mergeable') throw new Error(analysis.status)
    return analysis.plan
  }
  beforeEach(() => {
    mocks.saveNotes.mockReset().mockResolvedValue(undefined)
    mocks.saveLeaves.mockReset().mockResolvedValue(undefined)
  })

  it('書き始める前に「欠けうる」と記録し、反映後の保存まで済んだら解く', async () => {
    setupMergeable()
    expect(await applyConflictMerge(await plan(), settings)).toEqual({ status: 'applied' })
    expect(records()).toEqual([
      ['o/r', true],
      ['o/r', false],
    ])
    const order = mocks.setPersistedCacheBroken.mock.invocationCallOrder
    expect(order[0]).toBeLessThan(mocks.saveNotes.mock.invocationCallOrder[0])
    expect(order[1]).toBeGreaterThan(mocks.saveLeaves.mock.invocationCallOrder.at(-1)!)
  })

  it('反映後の保存し直しに失敗したら、記録を残す', async () => {
    setupMergeable()
    const p = await plan()
    mocks.saveLeaves.mockResolvedValueOnce(undefined).mockRejectedValue(new Error('quota'))
    expect(await applyConflictMerge(p, settings)).toEqual({ status: 'applied' })
    expect(records()).toEqual([['o/r', true]])
  })

  it.each([
    [
      '戻せたら解く',
      false,
      [
        ['o/r', true],
        ['o/r', false],
      ],
    ],
    ['戻せなければ残す', true, [['o/r', true]]],
  ])('マージ結果の保存に失敗し、元の内容を%s', async (_label, restoreFails, expected) => {
    setupMergeable()
    const p = await plan()
    mocks.saveLeaves.mockRejectedValueOnce(new Error('quota'))
    if (restoreFails) mocks.saveLeaves.mockRejectedValue(new Error('quota'))
    expect(await applyConflictMerge(p, settings)).toEqual({ status: 'failed', reason: 'save' })
    expect(records()).toEqual(expected)
  })

  it('何も書かずに終わる場合は、記録に触れない', async () => {
    setupMergeable()
    const p = await plan()
    stores.leaves.value[0].content = 'changed'
    await applyConflictMerge(p, settings)
    expect(records()).toEqual([])
  })
})

describe('並べ替えだけの違いと isStructureDirty（#360 T13）', () => {
  async function run(local: ReturnType<typeof baseWorld>, remote: ReturnType<typeof baseWorld>) {
    setLocal(local)
    remote.metadata = meta(4)
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
      sha === 'base-sha' ? snapshot('base-sha', baseWorld()) : snapshot('remote-sha', remote)
    )
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'remote-sha' })
    const analysis = await analyzeConflictMerge(stale, settings)
    if (analysis.status !== 'mergeable') throw new Error('expected mergeable')
    expect(await applyConflictMerge(analysis.plan, settings)).toEqual({ status: 'applied' })
  }
  const reordered = () => {
    const w = baseWorld()
    w.leaves[0].order = 1
    w.leaves[1].order = 0
    return w
  }

  it('手元が並べ替えただけ、リモートが別リーフの本文だけ → 手元の順が残り isStructureDirty が立つ', async () => {
    const remote = baseWorld()
    remote.leaves[1].content = 'memo2'
    await run(reordered(), remote)
    expect(stores.leaves.value.map((l) => l.id)).toEqual(['b', 'a'])
    expect(stores.isStructureDirty.value).toBe(true)
  })

  it('手元が並べ替えていなければ isStructureDirty は立たない', async () => {
    const remote = baseWorld()
    remote.leaves[1].content = 'memo2'
    await run(baseWorld(), remote)
    expect(stores.isStructureDirty.value).toBe(false)
  })

  it('plan.home.remote の order は反映の前後で変わらない', async () => {
    const remote = baseWorld()
    remote.leaves[1].content = 'memo2'
    setLocal(reordered())
    remote.metadata = meta(4)
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
      sha === 'base-sha' ? snapshot('base-sha', baseWorld()) : snapshot('remote-sha', remote)
    )
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'remote-sha' })
    const analysis = await analyzeConflictMerge(stale, settings)
    if (analysis.status !== 'mergeable') throw new Error('expected mergeable')
    const before = JSON.stringify(analysis.plan.home.remote)
    await applyConflictMerge(analysis.plan, settings)
    expect(JSON.stringify(analysis.plan.home.remote)).toBe(before)
    expect(analysis.plan.home.remote.leaves.map((l) => l.order)).toEqual([0, 0])
  })

  it('Push 後の再 Pull（リモートが手元と同じ並び）では dirty を立てない', async () => {
    const remote = reordered()
    remote.leaves[1].content = 'memo2'
    await run(reordered(), remote)
    expect(stores.isStructureDirty.value).toBe(false)
  })

  it('ノート階層・リモートの追加と削除を含んでも、手元の並びが残り dirty が立つ', async () => {
    const mk = (extra: (w: ReturnType<typeof baseWorld>) => void) => {
      const w = world(
        [note('n1', 'Work'), { ...note('n2', 'Sub'), parentId: 'n1', order: 1 }],
        [
          leaf('a', 'n1', 'A', '1'),
          { ...leaf('b', 'n1', 'B', '2'), order: 1 },
          { ...leaf('c', 'n1', 'C', '3'), order: 2 },
        ]
      )
      extra(w)
      return w
    }
    const local = mk((w) => {
      w.leaves = [w.leaves[2], w.leaves[0], w.leaves[1]].map((l, i) => ({ ...l, order: i }))
    })
    const remote = mk((w) => {
      w.leaves = w.leaves.filter((l) => l.id !== 'b') // リモートで b を削除
      w.leaves.push({ ...leaf('d', 'n1', 'D', '4'), order: 2 })
    })
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
      sha === 'base-sha'
        ? snapshot(
            'base-sha',
            mk(() => {})
          )
        : snapshot('remote-sha', remote)
    )
    setLocal(local)
    remote.metadata = meta(4)
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'remote-sha' })
    const analysis = await analyzeConflictMerge(stale, settings)
    if (analysis.status !== 'mergeable') throw new Error('expected mergeable')
    await applyConflictMerge(analysis.plan, settings)
    expect(stores.leaves.value.map((l) => l.id)).toEqual(['c', 'a', 'd'])
    expect(stores.leaves.value.map((l) => l.order)).toEqual([0, 1, 2])
    expect(stores.isStructureDirty.value).toBe(true)
  })

  it('アーカイブ側だけを手元で並べ替えていても dirty が立つ', async () => {
    setLocal(baseWorld())
    stores.isArchiveLoaded.value = true
    const x = { ...leaf('x', 'o1', 'X', 'x'), order: 0 }
    const y = { ...leaf('y', 'o1', 'Y', 'y'), order: 1 }
    const arch = [note('o1', 'Old')]
    stores.archiveNotes.value = arch
    stores.archiveLeaves.value = [
      { ...x, order: 1 },
      { ...y, order: 0 },
    ]
    mocks.getArchiveBaseline.mockReturnValue({ notes: arch, leaves: [x, y], exact: true })
    const remote = baseWorld()
    remote.leaves[1].content = 'memo2'
    remote.metadata = meta(4)
    const archiveAt = world(arch, [x, y])
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
      snapshot(sha, sha === 'base-sha' ? baseWorld() : remote, { archive: archiveAt })
    )
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'remote-sha' })
    const analysis = await analyzeConflictMerge(stale, settings)
    if (analysis.status !== 'mergeable') throw new Error('expected mergeable')
    await applyConflictMerge(analysis.plan, settings)
    expect(stores.archiveLeaves.value.map((l) => l.id)).toEqual(['y', 'x'])
    expect(stores.isStructureDirty.value).toBe(true)
  })
})

// #360 T27: 「Pull で上書き」。衝突した最小範囲だけをリモートにし、他の手元の変更は残す
describe('analyzeConflictMerge: preferRemote（Pull で上書き, #360 T27）', () => {
  /** Todo(a) は双方が全行を別の内容に編集（衝突）、Memo(b) は手元だけ編集、d は手元で追加 */
  function setupConflicting() {
    const local = baseWorld()
    local.leaves[0].content = 'L1\nL2\nL3\nL4'
    local.leaves[1].content = 'memo local'
    local.leaves.push(leaf('d', 'n1', 'Mine', 'added locally'))
    setLocal(local)
    const remote = baseWorld()
    remote.leaves[0].content = 'R1\nR2\nR3\nR4'
    remote.metadata = meta(4)
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
      sha === 'base-sha' ? snapshot('base-sha', baseWorld()) : snapshot('remote-sha', remote)
    )
    return { local, remote }
  }

  it('既定（指定なし）は従来どおり競合として返す', async () => {
    setupConflicting()
    expect((await analyzeConflictMerge(stale, settings)).status).toBe('conflicts')
  })

  it('衝突したリーフだけリモートの版になり、衝突していない手元の編集・追加は残る', async () => {
    setupConflicting()
    const analysis = await analyzeConflictMerge(stale, settings, { preferRemote: true })
    expect(analysis.status).toBe('mergeable')
    if (analysis.status !== 'mergeable') return
    const byId = new Map(analysis.plan.home.merged.leaves.map((l) => [l.id, l]))
    expect(byId.get('a')?.content).toBe('R1\nR2\nR3\nR4')
    expect(byId.get('b')?.content).toBe('memo local')
    expect(byId.get('d')?.content).toBe('added locally')
    expect(analysis.plan.overwritten).toBe(1)
    expect(analysis.plan.changesLocal).toBe(true)
  })

  it('ストアは書き換えない（比較は読むだけ）', async () => {
    setupConflicting()
    const before = JSON.stringify(stores.leaves.value)
    await analyzeConflictMerge(stale, settings, { preferRemote: true })
    expect(JSON.stringify(stores.leaves.value)).toBe(before)
  })

  it('衝突が無ければ overwritten は 0', async () => {
    setupMergeable()
    const analysis = await analyzeConflictMerge(stale, settings, { preferRemote: true })
    expect(analysis.status === 'mergeable' && analysis.plan.overwritten).toBe(0)
  })

  it('Priority バッジの衝突はリモートの値になる', async () => {
    setLocal(baseWorld())
    const withPriority = (icon: string): Metadata => ({
      ...meta(3),
      leaves: { __priority__: { id: '__priority__', updatedAt: 0, order: 0, badgeIcon: icon } },
    })
    stores.metadata.value = withPriority('local-icon')
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) => {
      const w = baseWorld()
      w.metadata = sha === 'base-sha' ? meta(3) : withPriority('remote-icon')
      return snapshot(sha, w)
    })
    const analysis = await analyzeConflictMerge(stale, settings, { preferRemote: true })
    expect(analysis.status).toBe('mergeable')
    if (analysis.status !== 'mergeable') return
    expect(analysis.plan.metadata.leaves.__priority__?.badgeIcon).toBe('remote-icon')
    expect(analysis.plan.overwritten).toBe(1)
  })

  it('一度も同期していない（基準 null・手元 complete）でも通る: 手元だけの追加は残り、リモートだけの追加は入り、同名の衝突は衝突分だけリモート側', async () => {
    setLocal(
      world(
        [note('n1', 'Work'), note('n3', 'Mine')],
        [leaf('a', 'n1', 'Todo', 'local todo'), leaf('c', 'n3', 'Own', 'only local')]
      )
    )
    const remote = world(
      [note('n2', 'Work'), note('n4', 'Theirs')],
      [leaf('b', 'n2', 'Memo', 'remote memo'), leaf('d', 'n4', 'New', 'only remote')],
      1
    )
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
      snapshot(sha, remote)
    )

    const analysis = await analyzeConflictMerge({ ...stale, localCommitSha: null }, settings, {
      preferRemote: true,
    })

    expect(mocks.fetchCommitSnapshot.mock.calls.map((c) => c[1])).toEqual(['remote-sha'])
    expect(analysis.status).toBe('mergeable')
    if (analysis.status !== 'mergeable') return
    const merged = analysis.plan.home.merged
    expect(analysis.plan.baseSha).toBeNull()
    // 手元だけ・リモートだけの追加は両方ある
    expect(merged.notes.map((n) => n.name).sort()).toEqual(['Mine', 'Theirs', 'Work'])
    expect(merged.leaves.find((l) => l.id === 'c')?.content).toBe('only local')
    expect(merged.leaves.find((l) => l.id === 'd')?.content).toBe('only remote')
    // 同名（Work）の衝突は、リモート側の note・leaf になる
    expect(merged.notes.some((n) => n.id === 'n2')).toBe(true)
    expect(merged.notes.some((n) => n.id === 'n1')).toBe(false)
    expect(merged.leaves.find((l) => l.id === 'b')?.content).toBe('remote memo')
    expect(analysis.plan.overwritten).toBeGreaterThan(0)
  })

  it('比較できないとき（基準が取れない）は preferRemote でも判定不能のまま', async () => {
    setLocal(baseWorld())
    mocks.fetchCommitSnapshot.mockResolvedValue({ status: 'error', reason: 'notFound' })
    expect(await analyzeConflictMerge(stale, settings, { preferRemote: true })).toEqual({
      status: 'unavailable',
      reason: 'baseUnavailable',
    })
  })

  it('手元が欠けうる・空のときも判定不能のまま（部分的に残さない）', async () => {
    setupConflicting()
    resetLocalCompleteness({ pulledOnce: true, cacheBroken: true })
    expect((await analyzeConflictMerge(stale, settings, { preferRemote: true })).status).toBe(
      'unavailable'
    )
  })

  it('反映すると、衝突した分だけリモート・手元の編集は dirty のまま残る', async () => {
    setupConflicting()
    const analysis = await analyzeConflictMerge(stale, settings, { preferRemote: true })
    if (analysis.status !== 'mergeable') throw new Error('expected mergeable')
    mocks.fetchRemoteHeadSha.mockResolvedValue({ status: 'success', commitSha: 'remote-sha' })
    expect(await applyConflictMerge(analysis.plan, settings)).toEqual({ status: 'applied' })
    const byId = new Map(stores.leaves.value.map((l) => [l.id, l]))
    expect(byId.get('a')?.content).toBe('R1\nR2\nR3\nR4')
    expect(byId.get('b')?.content).toBe('memo local')
    expect(byId.get('d')?.content).toBe('added locally')
    expect(stores.lastKnownCommitSha.value).toBe('remote-sha')
  })
})

describe('analyzeConflictMerge: preferRemote とアーカイブ・不整合なリモート (#360 T27 レビュー)', () => {
  const o1 = () => note('o1', 'Old')
  const archBase = () => world([o1()], [leaf('x', 'o1', 'X', 'a\nb'), leaf('y', 'o1', 'Y', 'y0')])

  function setupArchive(remoteArchive: ReturnType<typeof world>) {
    const local = [leaf('x', 'o1', 'X', 'L1\nL2'), leaf('y', 'o1', 'Y', 'y local')]
    mocks.loadArchiveNotes.mockResolvedValue([o1()])
    mocks.loadArchiveLeaves.mockResolvedValue(local)
    mocks.getArchiveBaseline.mockReturnValue({ notes: [o1()], leaves: local, exact: false })
    setLocal(baseWorld())
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
      snapshot(sha, baseWorld(), { archive: sha === 'base-sha' ? archBase() : remoteArchive })
    )
  }

  it('アーカイブの衝突もリーフ単位でリモートに、衝突していないアーカイブの編集は残る', async () => {
    setupArchive(world([o1()], [leaf('x', 'o1', 'X', 'R1\nR2'), leaf('y', 'o1', 'Y', 'y0')]))
    const analysis = await analyzeConflictMerge(stale, settings, { preferRemote: true })
    expect(analysis.status).toBe('mergeable')
    if (analysis.status !== 'mergeable') return
    const byId = new Map(analysis.plan.archive?.merged.leaves.map((l) => [l.id, l]))
    expect(byId.get('x')?.content).toBe('R1\nR2')
    expect(byId.get('y')?.content).toBe('y local')
    expect(analysis.plan.overwritten).toBe(1)
  })

  it('リモートのアーカイブが構造不整合なら、手元を残して判定不能（failed）', async () => {
    setupArchive(
      world(
        [o1()],
        [leaf('x', 'o1', 'X', 'R1\nR2'), leaf('y', 'o1', 'Y', 'y0'), leaf('z', 'ghost', 'Z', 'z')]
      )
    )
    expect(await analyzeConflictMerge(stale, settings, { preferRemote: true })).toEqual({
      status: 'unavailable',
      reason: 'failed',
    })
  })

  it('リモートの home が構造不整合（深さ3）でも終わり、判定不能（failed）', async () => {
    setLocal(baseWorld())
    const remote = baseWorld()
    remote.notes.push({ ...note('p', 'P'), parentId: 'n1' }, { ...note('q', 'Q'), parentId: 'p' })
    mocks.fetchCommitSnapshot.mockImplementation(async (_s: unknown, sha: string) =>
      sha === 'base-sha' ? snapshot('base-sha', baseWorld()) : snapshot('remote-sha', remote)
    )
    expect(await analyzeConflictMerge(stale, settings, { preferRemote: true })).toEqual({
      status: 'unavailable',
      reason: 'failed',
    })
  })
})

describe('analyzeConflictMerge: GitLab の本物のスナップショットで 429（#382）', () => {
  // 偽のタイマー（`vi.useFakeTimers`）に差し替えられる前の、実時間のタイマー
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const PROJECT = 'group/sub/project'
  const TOKEN = 'tok'
  const gitlabSettings = {
    repoName: `https://gitlab.com/${PROJECT}`,
    token: '',
    gitlabToken: TOKEN,
  } as never

  /** 偽のタイマーを進めずに、実時間 `ms` 以内に終わること（60 秒待つなら終わらないので失敗） */
  async function settles<T>(p: Promise<T>, ms = 3000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = realSetTimeout(
        () => reject(new Error(`偽のタイマーを進めずに ${ms}ms 以内に終わらなかった`)),
        ms
      )
    })
    try {
      return await Promise.race([p, timeout])
    } finally {
      realClearTimeout(timer)
    }
  }

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    // 本物の実装を後ろのテストへ持ち越さない（clearAllMocks は実装を戻さない。呼ばれずに残った Once も捨てる）
    mocks.fetchCommitSnapshot.mockReset()
  })

  it('基準の本文の 429: 比較の 20 秒の上限に負けず、待たずに rateLimited（timeout にならない）', async () => {
    const actual =
      await vi.importActual<typeof import('../api/github/snapshot')>('../api/github/snapshot')
    // 呼ばれるのは基準側の 1 回だけ（下で toHaveBeenCalledTimes(1) を確かめる）
    mocks.fetchCommitSnapshot.mockImplementationOnce(actual.fetchCommitSnapshot)
    setLocal(baseWorld())
    const fake = new FakeRemote({ now: () => Date.UTC(2026, 0, 1), tokens: [TOKEN] })
    const wire = createGitLabWire({ remote: fake, project: PROJECT })
    vi.stubGlobal('fetch', wire.fetch)
    // metadata.json は置かない（最初の getBlob がリーフの本文の取得になる）
    const [baseSha, remoteSha] = fake.seed([
      { '.agasteer/notes/Work/Todo.md': 'one\n' },
      { '.agasteer/notes/Work/Todo.md': 'two\n' },
    ])
    fake.rateLimit('getBlob')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const analysis = await settles(
      analyzeConflictMerge(
        { status: 'stale', localCommitSha: baseSha, remoteCommitSha: remoteSha },
        gitlabSettings
      )
    )

    expect(analysis).toEqual({ status: 'unavailable', reason: 'rateLimited' })
    // 本文は 1 回だけ読み（取り直さない）、リモート側のスナップショットは読まない
    expect(wire.calls.filter((c) => /\/repository\/blobs\/[^/]+\/raw$/.test(c.url))).toHaveLength(1)
    expect(mocks.fetchCommitSnapshot).toHaveBeenCalledTimes(1)
    // 比較の時間上限のタイマーは片づき、待ちのタイマーも残らない
    expect(vi.getTimerCount()).toBe(0)
  })
})
