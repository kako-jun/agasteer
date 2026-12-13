/**
 * 実機の契約テスト: メディア（画像の添付）（#385 / 設計書 §4.3）。T74。
 *
 * メディアは、ノートのリポとは別の `{リポ}-media` の既定ブランチに置く（同期先ブランチの上書きは効かない。
 * `src/lib/api/remote/sync-branch.ts`）。そのため実行ごとの分離はせず、毎回ちがう内容の小さな画像を上げ、
 * 終わりに `finally` で消す（§4.3）。テスト用リポの `-media` も、中身が消えてよい使い捨てであること。
 * 書き込みの前に、置き場が契約用の `{リポ}-media` と完全に一致することを確かめ、実行中は書き込みの見張り
 * （`write-guard.ts`。ノートのリポへは書かせず、`-media` 以外への書き込みを送る前に止める）を付ける。
 * GitHub の履歴の畳み込みは `-media` の履歴を 1 コミットに置き換える。
 *
 * 通信はアプリのメディアの窓口（`createMediaRemote`。GitHub は `GithubMedia`、GitLab は `GitLabMedia`）をそのまま通す。
 * アップロードの上限と、一覧の件数・時間は記録するだけで、失敗にしない（§4.11・§4.12 の「PR 13 の実測」）。
 *
 * #385: 下書き。書いたが実機では未実行（トークンが来てから流して直す）。
 */
import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { OPTIONAL_ENV, readEnv } from './env'
import { TIMEOUT, loadApp, observe, useWriteGuard } from './harness'
import { HOST_NAMES, createHost } from './hosts'

const app = await loadApp()
// アプリのモジュールは localStorage を置いたあと（harness の読み込みのあと）に読む
const { buildMediaFileName, sha256Hex } = await import('../../src/lib/api/media/naming')
const { parseMediaUrl } = await import('../../src/lib/api/media/media-url')

/** 毎回ちがう内容の小さな「画像」（PNG のシグネチャ＋乱数。アップロードの窓口は中身を検査しない） */
function uniqueImage(size = 64): ArrayBuffer {
  const bytes = new Uint8Array(size)
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10])
  crypto.getRandomValues(bytes.subarray(8))
  return bytes.buffer
}

async function fileNameFor(data: ArrayBuffer, original: string): Promise<string> {
  return buildMediaFileName(new Date(), await sha256Hex(data), original)
}

/** 記録だけ: アップロードできる大きさを、小さい順に試す（最初に失敗した大きさで止める） */
const LIMIT_PROBE_MB = [1, 5, 10, 25, 50, 100]

describe.each(HOST_NAMES)('契約テスト（メディア）: %s', (name) => {
  const host = createHost(name)
  const settings = host.settings()
  useWriteGuard({ host: name, target: host.target, branch: null })

  /** メディアの窓口を作り、置き場が契約用の `-media` と完全に一致することを書き込みの前に確かめる */
  function mediaRemote() {
    const media = app.createMediaRemote(settings)
    expect(media.repoPath, 'メディアの置き場が契約用の -media ではありません').toBe(
      `${host.target}-media`
    )
    return media
  }

  it(
    'T74 画像添付 → 別端末で表示 → 削除 →（GitHub のみ）履歴の畳み込み',
    async () => {
      const media = mediaRemote()
      const repoPath = media.repoPath

      const ensured = await media.ensureRepo(repoPath)
      expect(ensured, 'メディアリポの確保（無ければ作る）').toEqual({ kind: 'ok' })

      const data = uniqueImage()
      const fileName = await fileNameFor(data, 'contract.png')
      const file = { repoPath, path: fileName }
      let uploaded = false
      try {
        const up = await media.upload(file, { fileName, data })
        expect(up.kind, 'アップロード').toBe('ok')
        uploaded = true
        expect(await media.exists(file)).toEqual({ kind: 'present' })

        // 別端末で表示: 本文に入る URL から置き場を読み、その同期先の窓口で取得する（設定のリポを持たない窓口）
        const url = media.buildUrl(fileName)
        const location = parseMediaUrl(url)
        expect(location, `URL を読めない: ${url}`).not.toBeNull()
        expect(location!.provider).toBe(name)
        const viewer = app.createMediaRemote(settings, location!.provider)
        const fetched = await viewer.fetchFile(location!)
        expect(fetched.kind, '表示のための取得').toBe('ok')
        if (fetched.kind === 'ok') {
          expect(new Uint8Array(fetched.data)).toEqual(new Uint8Array(data))
        }

        // 一覧（件数と時間は記録だけ）
        const listedAt = Date.now()
        const list = await media.list(repoPath)
        const listMs = Date.now() - listedAt
        expect(list.kind, '一覧').toBe('ok')
        const entry = list.kind === 'ok' ? list.entries.find((e) => e.path === fileName) : undefined
        expect(entry, '上げたファイルが一覧に無い').toBeDefined()
        observe(
          'T74',
          name,
          `一覧 ${list.kind === 'ok' ? list.entries.length : 0} 件・${listMs}ms` +
            (list.kind === 'ok' && list.truncated ? '（途中で切れた）' : '')
        )

        // 削除
        const removed = await media.remove(file, entry!.sha)
        expect(removed.kind, '削除').toBe('ok')
        uploaded = false
        expect(await media.exists(file)).toEqual({ kind: 'absent' })

        // 履歴の畳み込み（GitHub のみ。GitLab は原理的にできない＝unsupported。E-1）
        const mutation = removed.kind === 'ok' ? removed.mutation : null
        if (name === 'github') {
          expect(mutation, '削除のコミットを読めない').not.toBeNull()
          const collapsed = await media.collapseHistory(repoPath, mutation!)
          expect(['collapsed', 'skipped_head_moved']).toContain(collapsed)
          observe('T74', name, `履歴の畳み込み: ${collapsed}`)
        } else if (mutation) {
          expect(await media.collapseHistory(repoPath, mutation)).toBe('unsupported')
        }
      } finally {
        if (uploaded) await removeIfPresent(media, repoPath, fileName)
      }
    },
    TIMEOUT
  )

  if (readEnv(OPTIONAL_ENV.measureMediaLimit) !== '1') {
    it.todo(
      `T74 記録: アップロードの上限（未実行: ${OPTIONAL_ENV.measureMediaLimit}=1 のときだけ測る）`
    )
  } else {
    it(
      'T74 記録: アップロードの上限（失敗にしない）',
      async () => {
        const media = mediaRemote()
        const repoPath = media.repoPath
        const results: string[] = []
        const uploaded: string[] = []
        try {
          for (const mb of LIMIT_PROBE_MB) {
            const data = uniqueImage(mb * 1024 * 1024)
            const fileName = await fileNameFor(data, `limit-${mb}mb.png`)
            const startedAt = Date.now()
            const up = await media
              .upload({ repoPath, path: fileName }, { fileName, data })
              .catch((e: unknown) => ({ kind: 'thrown', error: String(e) }))
            const ms = Date.now() - startedAt
            const status = up.kind === 'failed' && 'httpStatus' in up ? ` ${up.httpStatus}` : ''
            results.push(`${mb}MB=${up.kind}${status}（${ms}ms）`)
            if (up.kind !== 'ok') break
            uploaded.push(fileName)
          }
        } finally {
          for (const f of uploaded) await removeIfPresent(media, repoPath, f)
        }
        observe('T74', name, `アップロードの上限の試し: ${results.join('・')}`)
      },
      TIMEOUT * 5
    )
  }
})

/** 後始末: 一覧で blob SHA を引いて消す（失敗しても投げない。残ったら手で消す） */
async function removeIfPresent(
  media: ReturnType<typeof app.createMediaRemote>,
  repoPath: string,
  fileName: string
): Promise<void> {
  try {
    const list = await media.list(repoPath)
    const entry = list.kind === 'ok' ? list.entries.find((e) => e.path === fileName) : undefined
    if (entry) await media.remove({ repoPath, path: fileName }, entry.sha)
  } catch (e) {
    console.warn(`[T74] ${fileName} を消せませんでした。手で消してください:`, e)
  }
}
