/**
 * 実 GitHub の契約テスト T119（#426）: `POST /git/trees` を「`base_tree` ＋差分」で送った結果の tree が、
 * 「全エントリ・`base_tree` なし」（旧方式）で送った結果と一致すること。
 * GitHub の仕様変更と、将来の Push まわりの改修で、差分の組み立て（消す・残す）が壊れたことを検出する。
 *
 * 同じ状態遷移（14 手順）を、新方式（本物の pushAllWithTreeAPI がそのまま送る。使い捨てブランチにだけ着地する）と、
 * 旧方式（同じ Push の中で差分を作る直前の「目標の全エントリ」を捕まえ、`{ tree: 目標 }` を別に POST する。
 * tree オブジェクトを作るだけで、どのブランチも動かさない）の両方で作り、返る tree SHA を比べる。
 * 差分が 422 で拒否され、全エントリの送り直しで通った手順は、差分の検証にならないので失敗にする。
 *
 * 書き込み先は github.contract.ts と同じ安全装置の中だけ（requireGithubEnv の三つ組・使い捨て
 * contract-* ブランチ・既定ブランチの先頭が不変であることの確認・終了時のブランチ削除）。
 */
import 'fake-indexeddb/auto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Leaf, Metadata, Note, Settings } from '../../src/lib/types'
import { requireGithubEnv } from './env'
import {
  createBranchFromDefault,
  deleteBranch,
  getBranchHead,
  getDefaultBranch,
  makeBranchName,
  postFullTree,
  sweepStaleContractBranches,
} from './github-api'

type TreeDiffModule = typeof import('../../src/lib/api/github/tree-diff')
type Plan = ReturnType<TreeDiffModule['planTreeDiff']>
interface Captured {
  target: unknown[]
  plan: Plan
}

// 差分の組み立て（planTreeDiff）の入出力を横取りする。挙動は変えない
// 1 回の Push で planTreeDiff が 1 回だけ呼ばれる前提（呼ばれなければ null のまま。複数回なら最後の呼び出しが残る）
const cap = vi.hoisted(() => ({ last: null as Captured | null }))
vi.mock('../../src/lib/api/github/tree-diff', async (importOriginal) => {
  const m = await importOriginal<TreeDiffModule>()
  return {
    ...m,
    planTreeDiff: (...args: Parameters<TreeDiffModule['planTreeDiff']>) => {
      const plan = m.planTreeDiff(...args)
      cap.last = { target: structuredClone(args[1]), plan }
      return plan
    },
  }
})

// github.ts は stores 経由で localStorage に触れるので、動的 import の前にスタブする（github.contract.ts と同じ）
const storage = new Map<string, string>()
;(globalThis as any).localStorage = {
  getItem: (k: string) => storage.get(k) ?? null,
  setItem: (k: string, v: string) => void storage.set(k, v),
  removeItem: (k: string) => void storage.delete(k),
  clear: () => storage.clear(),
  key: (i: number) => Array.from(storage.keys())[i] ?? null,
  get length() {
    return storage.size
  },
}

const { pushAllWithTreeAPI } = await import('../../src/lib/api/github')
const { setBranchOverrideForTest, getSyncBranch } =
  await import('../../src/lib/api/github/sync-target')

const TIMEOUT = 300_000

interface Row {
  step: string
  plan: string
  sent: number
  deleted: number
  tree422: number
  newSha: string | null
  oldSha: string | null
}

describe('契約テスト: github base_tree の同値性', () => {
  const { token, repo } = requireGithubEnv()
  const settings: Settings = {
    token,
    repoName: repo,
    theme: 'yomi',
    toolName: 'Agasteer',
    locale: 'ja',
  }
  const branch = makeBranchName()
  const realFetch: typeof fetch = globalThis.fetch.bind(globalThis)

  let defaultBranch = ''
  let defaultHeadBefore: string | null = null
  /** 直近の Push で POST /git/trees が返した tree SHA（新方式） */
  let lastNewTreeSha: string | null = null
  /** 直近の Push で POST /git/trees が 422 になった回数（差分が拒否され、全エントリで送り直したかの目印） */
  let tree422 = 0

  beforeAll(async () => {
    await sweepStaleContractBranches(token, repo)
    defaultBranch = await getDefaultBranch(token, repo)
    expect(branch, '使い捨てブランチ名が既定ブランチと同じです').not.toBe(defaultBranch)
    defaultHeadBefore = await getBranchHead(token, repo, defaultBranch)
    await createBranchFromDefault(token, repo, branch)
    setBranchOverrideForTest(branch)
    // 最初の書き込みの前に、上書きが効いていることを確かめる（効かなければここで失敗）
    expect(getSyncBranch(defaultBranch), '同期先ブランチの上書きが効いていません').toBe(branch)

    // POST /git/trees の応答（tree SHA・422）を観測する。リクエストは変えない
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await realFetch(input, init)
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if ((init?.method ?? 'GET').toUpperCase() === 'POST' && url.endsWith('/git/trees')) {
        if (res.status === 422) tree422++
        if (res.ok) lastNewTreeSha = ((await res.clone().json()) as { sha: string }).sha
      }
      return res
    }) as typeof fetch
  }, TIMEOUT)

  afterAll(async () => {
    globalThis.fetch = realFetch
    setBranchOverrideForTest(null)
    try {
      // 失敗してもブランチ削除は必ず行う
      const now = await getBranchHead(token, repo, defaultBranch)
      expect(
        now,
        `既定ブランチ ${defaultBranch} の先頭が実行中に変わりました。契約テストが既定ブランチへ書いた可能性があります`
      ).toBe(defaultHeadBefore)
    } finally {
      await deleteBranch(token, repo, branch)
    }
  }, TIMEOUT)

  it(
    'T119 base_tree ＋差分の tree が、全エントリ（base_tree なし）の tree と一致する（14 手順）',
    async () => {
      const metadata: Metadata = { version: 1, notes: {}, leaves: {}, pushCount: 0 }
      const t0 = Date.now()
      let seq = 0
      const uid = (p: string) => `t119-${p}-${t0}-${seq++}`
      const leaf = (
        id: string,
        title: string,
        noteId: string,
        content: string,
        order = 0
      ): Leaf => ({
        id,
        title,
        noteId,
        content,
        updatedAt: Date.now(),
        order,
      })

      // 小さな初期状態: ホームのノート 5 つ（各リーフ 2 枚）＋アーカイブのノート 1 つ（リーフ 2 枚）
      let notes: Note[] = [0, 1, 2, 3, 4].map((i) => ({
        id: `t119-n${i}`,
        name: `g${i}`,
        order: i,
      }))
      let leaves: Leaf[] = notes.flatMap((n) => [
        leaf(`${n.id}-a`, 'a', n.id, `# ${n.name} a\n`),
        leaf(`${n.id}-b`, 'b', n.id, `# ${n.name} b 🍵\n`, 1),
      ])
      let archNotes: Note[] = [{ id: 't119-arch0', name: 'a0', order: 0 }]
      let archLeaves: Leaf[] = [
        leaf('t119-arch0-a', 'old0', 't119-arch0', 'old 0\n'),
        leaf('t119-arch0-b', 'old1', 't119-arch0', 'old 1\n', 1),
      ]

      const rows: Row[] = []
      let called = 0

      /** 手順ごとの期待: 送り方（`diff` か `full(理由)`）と、消す項目が 1 件以上あること（`deletes`） */
      interface Want {
        plan: string
        deletes?: boolean
      }

      async function step(name: string, archiveLoaded: boolean, want: Want): Promise<void> {
        called++
        cap.last = null
        lastNewTreeSha = null
        tree422 = 0
        const r = await pushAllWithTreeAPI({
          leaves,
          notes,
          settings,
          localMetadata: metadata,
          ...(archiveLoaded
            ? { archiveLeaves: archLeaves, archiveNotes: archNotes, isArchiveLoaded: true }
            : { isArchiveLoaded: false }),
        })
        expect(r.success, `Push（${name}）: ${r.message} ${r.errorCode ?? ''}`).toBe(true)
        const c = cap.last
        const row: Row = {
          step: name,
          plan: c ? (c.plan.kind === 'diff' ? 'diff' : `full(${c.plan.reason})`) : '-',
          sent: c ? (c.plan.kind === 'diff' ? c.plan.items.length : c.target.length) : 0,
          deleted:
            c && c.plan.kind === 'diff' ? c.plan.items.filter((i) => i.sha === null).length : 0,
          tree422,
          newSha: lastNewTreeSha,
          oldSha: null,
        }
        // 旧方式: 同じ目標の全エントリを base_tree なしで POST（ブランチは動かさない）
        if (c) row.oldSha = await postFullTree(realFetch, token, repo, c.target)
        rows.push(row)
        // 手順ごとの期待。差分で送られるはずの手順が全エントリで送られていたら、差分の検証になっていない
        expect(row.plan, `${name}: 送り方が期待と違います`).toBe(want.plan)
        if (want.deletes)
          expect(row.deleted, `${name}: 消す項目（sha: null）が送られていません`).toBeGreaterThan(0)
      }

      try {
        await step('初回の Push（アーカイブ読込済み）', true, { plan: 'diff' })

        leaves = leaves.map((l) =>
          l.id === 't119-n0-a'
            ? { ...l, content: `${l.content}\n編集 ${t0}\n`, updatedAt: Date.now() }
            : l
        )
        await step('1 枚編集（アーカイブ未読込）', false, { plan: 'diff' })

        leaves = [...leaves, leaf(uid('add'), 'added', 't119-n0', 'added\n', 9)]
        await step('リーフの追加', false, { plan: 'diff' })

        leaves = leaves.filter((l) => l.id !== 't119-n1-a')
        await step('リーフの削除', false, { plan: 'diff', deletes: true })

        leaves = leaves.map((l) =>
          l.id === 't119-n2-a' ? { ...l, title: 'a-renamed', updatedAt: Date.now() } : l
        )
        await step('リーフのリネーム', false, { plan: 'diff', deletes: true })

        const nn: Note = { id: uid('note'), name: `new-${t0}`, order: 9 }
        notes = [...notes, nn]
        leaves = [...leaves, leaf(uid('in'), 'inside', nn.id, 'in new note\n')]
        await step('ノートの追加', false, { plan: 'diff' })

        leaves = leaves.filter((l) => l.noteId !== nn.id)
        await step('ノートを空にする（.gitkeep だけ残る）', false, { plan: 'diff', deletes: true })

        notes = notes.filter((n) => n.id !== nn.id)
        await step('ノートの削除', false, { plan: 'diff', deletes: true })

        notes = notes.map((n) => (n.id === 't119-n0' ? { ...n, order: 1000 } : n))
        await step('metadata だけ変わる（並び順）', false, { plan: 'diff' })

        const mv = leaves.find((l) => l.id === 't119-n3-a') as Leaf
        const an: Note = { id: uid('arch'), name: `arch-${t0}`, order: 9 }
        archNotes = [...archNotes, an]
        archLeaves = [...archLeaves, { ...mv, noteId: an.id, updatedAt: Date.now() }]
        leaves = leaves.filter((l) => l.id !== mv.id)
        await step('アーカイブへの移動（アーカイブ読込済み）', true, {
          plan: 'diff',
          deletes: true,
        })

        leaves = leaves.filter((l) => l.noteId !== 't119-n4')
        notes = notes.filter((n) => n.id !== 't119-n4')
        await step('既存ノートを中身ごと削除', false, { plan: 'diff', deletes: true })

        const swapLeafId = uid('swap')
        leaves = [...leaves, leaf(swapLeafId, 'swap', 't119-n0', 'as file\n', 8)]
        await step('入れ替えの準備（リーフ swap.md）', false, { plan: 'diff' })

        const swapNote: Note = {
          id: uid('swapdir'),
          name: 'swap.md',
          parentId: 't119-n0',
          order: 0,
        }
        notes = [...notes, swapNote]
        leaves = [
          ...leaves.filter((l) => l.id !== swapLeafId),
          leaf(uid('x'), 'x', swapNote.id, 'as dir\n'),
        ]
        await step('ファイル → ディレクトリ（swap.md）', false, { plan: 'full(type-change)' })

        leaves = leaves.filter((l) => l.noteId !== swapNote.id)
        notes = notes.filter((n) => n.id !== swapNote.id)
        archLeaves = archLeaves.filter((l) => l.noteId !== an.id)
        archNotes = archNotes.filter((n) => n.id !== an.id)
        await step('追加したものを消す（アーカイブ読込済み）', true, {
          plan: 'diff',
          deletes: true,
        })
      } finally {
        // 結果の表（失敗時の切り分け用。PR の本文に貼る）
        console.log(
          [
            '[T119] 手順 | 送り方 | 送った項目 | うち削除 | trees の 422 | 新方式 tree | 旧方式 tree | 一致',
            ...rows.map(
              (r) =>
                `[T119] ${r.step} | ${r.plan} | ${r.sent} | ${r.deleted} | ${r.tree422} | ${r.newSha?.slice(0, 10) ?? '-'} | ${r.oldSha?.slice(0, 10) ?? '-'} | ${r.newSha === r.oldSha ? 'OK' : 'NG'}`
            ),
          ].join('\n')
        )
      }

      expect(rows.length, '呼んだ手順がすべては流れていません').toBe(called)
      expect(
        called,
        '手順が少なすぎます（14 手順のはず。手順を減らすときは、この下限と docs の「14 手順」も直す）'
      ).toBeGreaterThanOrEqual(14)
      for (const r of rows) {
        expect(r.newSha, `${r.step}: 新方式の tree SHA を取れていません`).toBeTruthy()
        expect(
          r.newSha,
          `${r.step}: 新方式（base_tree ＋差分）と旧方式（全エントリ）の tree SHA が違います`
        ).toBe(r.oldSha)
        // 差分が 422 で拒否され、全エントリの送り直しで通った手順は、差分の検証にならない
        expect(
          r.tree422,
          `${r.step}: 差分が 422 で拒否されました（全エントリで通っても検証になりません）`
        ).toBe(0)
      }
    },
    TIMEOUT
  )
})
