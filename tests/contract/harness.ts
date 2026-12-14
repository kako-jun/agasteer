/**
 * 契約テストの共通部品（#376・#385 / 設計書 §4.3）。
 *
 * - localStorage のスタブ（アプリのモジュールは stores 経由で localStorage に触れるので、アプリを読み込む前に置く。
 *   このファイルを各 `*.contract.ts` の先頭で静的に import し、アプリは `loadApp()` で動的に読み込む）
 * - 実行ごとの分離（`useIsolatedBranch`）: 既定ブランチから `contract-<日時>-<乱数>` を作り、GitLab では保護してから、
 *   同期先ブランチの上書き（`src/lib/api/remote/sync-branch.ts`）でそこへ向ける。終わりに `afterAll` の `finally` で
 *   保護を外して消す。既定ブランチの先頭が実行の前後で変わらないことを確かめる。実行中は書き込みの見張り
 *   （`write-guard.ts`）で fetch を包み、契約用ブランチ以外へ向いた書き込みを送る前に止める
 * - 観測（失敗にしない値の記録）と、通信の数え上げ（fetch を包んで URL の種類と HTTP ステータスだけを数える。
 *   通信の中身・宛先は変えない。トークンはヘッダにだけあり、記録しない）
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'vitest'
import type { Leaf, Metadata, Note } from '../../src/lib/types'
import { getSyncBranch, setBranchOverrideForTest } from '../../src/lib/api/remote/sync-branch'
import { makeBranchName } from './branch-name'
import type { ContractHost } from './hosts'
import { installWriteGuard, type InstalledWriteGuard, type WriteGuardScope } from './write-guard'

// ---------------------------------------------------------------------------
// localStorage（端末ローカルの保存値）
// ---------------------------------------------------------------------------

let storage = new Map<string, string>()
;(globalThis as { localStorage?: Storage }).localStorage = {
  getItem: (k: string) => storage.get(k) ?? null,
  setItem: (k: string, v: string) => void storage.set(k, v),
  removeItem: (k: string) => void storage.delete(k),
  clear: () => storage.clear(),
  key: (i: number) => Array.from(storage.keys())[i] ?? null,
  get length() {
    return storage.size
  },
} as Storage

/** 別端末の再現: 端末ローカルの保存値を空にする */
export function switchToFreshDevice(): void {
  storage = new Map()
}

// ---------------------------------------------------------------------------
// アプリのコード（動的に読み込む。上の localStorage を置いたあと）
// ---------------------------------------------------------------------------

export async function loadApp() {
  const github = await import('../../src/lib/api/github')
  const sync = await import('../../src/lib/api/sync')
  const snapshot = await import('../../src/lib/api/github/snapshot')
  const merge = await import('../../src/lib/sync/three-way-merge')
  const media = await import('../../src/lib/api/remote/media-remote')
  return {
    pushAllWithTreeAPI: github.pushAllWithTreeAPI,
    pullFromGitHub: github.pullFromGitHub,
    pullArchive: github.pullArchive,
    fetchRemoteHeadSha: github.fetchRemoteHeadSha,
    checkStaleStatus: sync.checkStaleStatus,
    fetchCommitSnapshot: snapshot.fetchCommitSnapshot,
    mergeWorld: merge.mergeWorld,
    createMediaRemote: media.createMediaRemote,
  }
}

export type App = Awaited<ReturnType<typeof loadApp>>

export const TIMEOUT = 120_000

/**
 * GitLab（gitlab.com の無料プラン）の利用者ごとの短時間上限は 1 分 100 件（実機 2026-12-14。応答ヘッダ
 * `ratelimit-name: burst_traffic_per_user_free_plan`・`Retry-After` 約 57 秒）。競合のシナリオは 1 本で
 * 50〜60 件使うので、シナリオの前に窓が空くまで待つ。`AGASTEER_CONTRACT_GITLAB_PACE_MS` で変えられる（0 で待たない）
 */
const GITLAB_PACE_MS = Number(process.env.AGASTEER_CONTRACT_GITLAB_PACE_MS ?? 62_000)

// ---------------------------------------------------------------------------
// 手元の状態の組み立て
// ---------------------------------------------------------------------------

export interface LocalState {
  leaves: Leaf[]
  notes: Note[]
  metadata: Metadata
}

export function emptyMetadata(): Metadata {
  return { version: 1, notes: {}, leaves: {}, pushCount: 0 }
}

/** ノート 2 つ（ルートとサブ）・リーフ 2 つ（日本語と絵文字を含む） */
export function baseState(tag: string): LocalState {
  const note: Note = { id: 'c-note-1', name: 'Contract', order: 0 }
  const sub: Note = { id: 'c-note-2', name: 'sub 🦀', parentId: note.id, order: 0 }
  const leaves: Leaf[] = [
    {
      id: 'c-leaf-1',
      title: 'memo',
      noteId: note.id,
      content: `# memo\n\n${tag}\n日本語と絵文字 🍵\n`,
      updatedAt: 1_700_000_000_001,
      order: 0,
    },
    {
      id: 'c-leaf-2',
      title: 'inner',
      noteId: sub.id,
      content: `inner ${tag}\n`,
      updatedAt: 1_700_000_000_002,
      order: 0,
    },
  ]
  return { leaves, notes: [note, sub], metadata: emptyMetadata() }
}

/** リーフのタイトル → 本文 */
export function contentByTitle(leaves: Leaf[]): Map<string, string> {
  return new Map(leaves.map((l) => [l.title, l.content]))
}

/** そのタイトルのリーフだけ本文を変える */
export function editLeaf(leaves: Leaf[], title: string, content: (old: string) => string): Leaf[] {
  return leaves.map((l) => (l.title === title ? { ...l, content: content(l.content) } : l))
}

/** 失敗のときに中身を読めるよう、結果の要点を文にする（トークンは含まれない） */
export function why(r: { message: string; errorCode?: string; httpStatus?: number }): string {
  return `${r.message} ${r.errorCode ?? ''} ${r.httpStatus ?? ''}`.trim()
}

// ---------------------------------------------------------------------------
// 観測（失敗にしない値の記録。PR の本文に貼る）
// ---------------------------------------------------------------------------

export function observe(id: string, host: string, text: string): void {
  console.log(`[${id}] ${host}: ${text}`)
}

export interface RequestRecord {
  method: string
  /** クエリを除いた URL（パスの種類を数える用） */
  path: string
  status: number | null
}

/** `fn` の間に出た通信を数える（中身・宛先は変えない） */
export async function countRequests<T>(
  fn: () => Promise<T>
): Promise<{ result: T; requests: RequestRecord[] }> {
  const original = globalThis.fetch
  const requests: RequestRecord[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const rec: RequestRecord = {
      method: init?.method ?? 'GET',
      path: url.split('?')[0],
      status: null,
    }
    requests.push(rec)
    const res = await original(input, init)
    rec.status = res.status
    return res
  }) as typeof fetch
  try {
    return { result: await fn(), requests }
  } finally {
    globalThis.fetch = original
  }
}

/** 通信の記録のうち、パスが pattern に合うものの数（観測の行に出す） */
export function countMatching(requests: RequestRecord[], pattern: RegExp): number {
  return requests.filter((r) => pattern.test(r.path)).length
}

// ---------------------------------------------------------------------------
// 実行ごとの分離
// ---------------------------------------------------------------------------

export interface IsolatedBranch {
  /** 使い捨てブランチの名前 */
  readonly branch: string
  /** 既定ブランチの名前（beforeAll のあとで入る） */
  defaultBranch: string
  /** 既定ブランチの先頭が実行前と同じことを確かめる */
  expectDefaultBranchUntouched(): Promise<void>
}

/** 見張りが止めた書き込みが無いこと（アプリが例外を握りつぶして「失敗」に読み替えた場合も、ここで失敗にする） */
function expectNoBlockedWrites(guard: InstalledWriteGuard | null): void {
  if (!guard) return
  const blocked = guard.violations.splice(0)
  expect(blocked, '契約テストの見張りが、契約用ブランチ以外への書き込みを止めました').toEqual([])
}

/**
 * describe の中で呼ぶ。書き込みの見張り（`write-guard.ts`）だけを付ける（使い捨てブランチを作らないテスト用。
 * `branch: null` ならノートのリポへの書き込みをすべて止める）。beforeAll で付け、各テストの後に止めた書き込みが
 * 無いことを確かめ、afterAll で外す
 */
export function useWriteGuard(scope: WriteGuardScope): void {
  let guard: InstalledWriteGuard | null = null
  beforeAll(() => {
    guard = installWriteGuard(scope)
  })
  afterEach(() => expectNoBlockedWrites(guard))
  afterAll(() => {
    try {
      expectNoBlockedWrites(guard)
    } finally {
      guard?.uninstall()
      guard = null
    }
  })
}

/**
 * describe の中で呼ぶ。beforeAll で使い捨てブランチを作って向け先を切り替え、afterAll で必ず後始末する。
 * 最初の書き込みの前に、上書きが読み取りに効いていることを確かめる（効かなければ書く前に失敗）。
 * 書き込みは、準備・後始末を含めて見張り（`write-guard.ts`）を通し、契約用ブランチ以外へ向いたものは送る前に止める
 */
export function useIsolatedBranch(host: ContractHost, app: () => App): IsolatedBranch {
  const branch = makeBranchName()
  let defaultHeadBefore: string | null = null
  let created = false
  let guard: InstalledWriteGuard | null = null
  const ctx: IsolatedBranch = {
    branch,
    defaultBranch: '',
    async expectDefaultBranchUntouched() {
      const now = await host.getBranchHead(ctx.defaultBranch)
      expect(
        now,
        `既定ブランチ ${ctx.defaultBranch} の先頭が実行中に変わりました。契約テストが既定ブランチへ書いた可能性があります`
      ).toBe(defaultHeadBefore)
    },
  }

  beforeAll(async () => {
    // 同じファイルの前の suite（別の同期先）が残した端末ローカルの保存値を持ち込まない
    switchToFreshDevice()
    // 最初の通信（古いブランチの掃除）より前に見張りを付ける
    guard = installWriteGuard({ host: host.name, target: host.target, branch })
    // 中断で残った古い contract-* ブランチを掃除（contract- で始まるものだけ。既定ブランチは消さない）
    await host.sweepStaleBranches()
    ctx.defaultBranch = await host.getDefaultBranch()
    expect(branch, '使い捨てブランチ名が既定ブランチと同じです').not.toBe(ctx.defaultBranch)
    defaultHeadBefore = await host.getBranchHead(ctx.defaultBranch)
    await host.createBranchFromDefault(branch)
    created = true
    await host.protectBranch(branch)
    setBranchOverrideForTest(branch)
    await expectOverrideEffective(host, app(), ctx)
  }, TIMEOUT)

  beforeEach(async () => {
    if (host.name === 'gitlab' && GITLAB_PACE_MS > 0) {
      await new Promise((resolve) => setTimeout(resolve, GITLAB_PACE_MS))
    }
  }, TIMEOUT)

  afterEach(() => expectNoBlockedWrites(guard))

  afterAll(async () => {
    setBranchOverrideForTest(null)
    try {
      if (created) {
        try {
          // 失敗してもブランチの後始末は必ず行う
          await ctx.expectDefaultBranchUntouched()
          expectNoBlockedWrites(guard)
        } finally {
          await host.cleanupBranch(branch)
        }
      }
    } finally {
      // 後始末の書き込みも見張りを通してから外す
      guard?.uninstall()
      guard = null
    }
  }, TIMEOUT)

  return ctx
}

async function expectOverrideEffective(
  host: ContractHost,
  app: App,
  ctx: IsolatedBranch
): Promise<void> {
  const settings = host.settings()
  expect(getSyncBranch(ctx.defaultBranch), '同期先ブランチの上書きが効いていません').toBe(
    ctx.branch
  )
  // 読み取りの経路も使い捨てブランチを向いていること。存在しないブランチへ向けると、既定ブランチを
  // 読んでいれば success になるはず（GitHub は ref 無し＝empty_repository、GitLab は 404 の失敗）
  setBranchOverrideForTest(`${ctx.branch}-probe-none`)
  let probe: Awaited<ReturnType<App['fetchRemoteHeadSha']>>
  try {
    probe = await app.fetchRemoteHeadSha(settings)
  } finally {
    // 読み取りが投げても、上書きを必ず使い捨てブランチへ戻す（存在しないブランチを向いたまま書かせない）
    setBranchOverrideForTest(ctx.branch)
  }
  expect(probe.status, '読み取りが同期先の上書きに従っていません').toBe(
    host.missingBranchHead.status
  )
  if (host.missingBranchHead.httpStatus !== undefined) {
    expect('httpStatus' in probe ? probe.httpStatus : undefined).toBe(
      host.missingBranchHead.httpStatus
    )
  }
  const head = await app.fetchRemoteHeadSha(settings)
  expect(head.status).toBe('success')
  expect(head.status === 'success' ? head.commitSha : null).toBe(
    await host.getBranchHead(ctx.branch)
  )
  const readPull = await app.pullFromGitHub(settings)
  expect(readPull.success, `書き込み前の Pull: ${why(readPull)}`).toBe(true)
}
