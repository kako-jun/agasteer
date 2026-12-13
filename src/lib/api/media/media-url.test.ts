/**
 * メディア URL の形式（`media-url.ts`）の GitLab 形式の受け入れ・拒否（#383 PR 11b、設計書 §1.7 E-2・§4.12）
 *
 * GitLab の URL は認証付き fetch の宛先を決めるので、組み立てる形だけを受ける。GitHub の形式の正規表現は
 * `naming.ts` のまま 1 文字も変えていない（GitHub の受け入れ・拒否は `naming.test.ts` が固定）。
 */
import { describe, expect, it } from 'vitest'
import { collectMediaReferenceUrls } from './library'
import { GITHUB_MEDIA_URL_FORMAT, GITLAB_MEDIA_URL_FORMAT, parseMediaUrl } from './media-url'
import { buildRawMediaUrl } from './naming'

const FILE = '20261201-abcdef12-photo.png'

describe('GitLab の形式の組み立てと読み取り', () => {
  it.each([['group/notes-media'], ['group/sub/notes-media'], ['a/b/c/d/my.notes_1-media']])(
    '%s は組み立てた URL から同じ置き場に戻る',
    (repoPath) => {
      const url = GITLAB_MEDIA_URL_FORMAT.build(repoPath, FILE)
      expect(url).toBe(`https://gitlab.com/${repoPath}/-/raw/main/${FILE}`)
      expect(parseMediaUrl(url)).toEqual({ provider: 'gitlab', repoPath, path: FILE })
    }
  )

  it.each([
    ['別ホスト', `https://gitlab.example.com/g/p-media/-/raw/main/${FILE}`],
    ['http', `http://gitlab.com/g/p-media/-/raw/main/${FILE}`],
    ['-media でない', `https://gitlab.com/g/p/-/raw/main/${FILE}`],
    ['namespace なし', `https://gitlab.com/p-media/-/raw/main/${FILE}`],
    ['main 以外のブランチ', `https://gitlab.com/g/p-media/-/raw/dev/${FILE}`],
    ['ファイルが 2 段', `https://gitlab.com/g/p-media/-/raw/main/sub/${FILE}`],
    ['クエリ', `https://gitlab.com/g/p-media/-/raw/main/${FILE}?inline=false`],
    ['フラグメント', `https://gitlab.com/g/p-media/-/raw/main/${FILE}#x`],
    ['点だけの段', `https://gitlab.com/g/../p-media/-/raw/main/${FILE}`],
    ['. の段', `https://gitlab.com/./p-media/-/raw/main/${FILE}`],
    ['- だけの段', `https://gitlab.com/g/-/p-media/-/raw/main/${FILE}`],
    ['点だけのファイル', 'https://gitlab.com/g/p-media/-/raw/main/..'],
    ['blob の URL', `https://gitlab.com/g/p-media/-/blob/main/${FILE}`],
    ['API の URL', `https://gitlab.com/api/v4/projects/g%2Fp-media/repository/files/${FILE}/raw`],
    ['許さない文字', `https://gitlab.com/g/p%20q-media/-/raw/main/${FILE}`],
  ])('%s は受けない', (_label, url) => {
    expect(GITLAB_MEDIA_URL_FORMAT.parse(url)).toBeNull()
    expect(parseMediaUrl(url)).toBeNull()
  })

  it.each([
    ['大文字のホスト', `https://GitLab.com/g/p-media/-/raw/main/${FILE}`],
    ['既定のポートの明示', `https://gitlab.com:443/g/p-media/-/raw/main/${FILE}`],
    ['userinfo', `https://u@gitlab.com/g/p-media/-/raw/main/${FILE}`],
    ['userinfo（パスワードつき）', `https://u:p@gitlab.com/g/p-media/-/raw/main/${FILE}`],
    ['末尾の改行', `https://gitlab.com/g/p-media/-/raw/main/${FILE}\n`],
    ['末尾の空白', `https://gitlab.com/g/p-media/-/raw/main/${FILE} `],
    ['先頭の空白', ` https://gitlab.com/g/p-media/-/raw/main/${FILE}`],
    ['... のファイル名', 'https://gitlab.com/g/p-media/-/raw/main/...'],
    ['... の段', `https://gitlab.com/g/.../p-media/-/raw/main/${FILE}`],
    ['-media だけの段', `https://gitlab.com/g/-media/-/raw/main/${FILE}`],
    ['%2e%2e の段', `https://gitlab.com/g/%2e%2e/p-media/-/raw/main/${FILE}`],
  ])('書き方の揺れ・パスの移動: %s は受けない', (_label, url) => {
    expect(GITLAB_MEDIA_URL_FORMAT.parse(url)).toBeNull()
    expect(parseMediaUrl(url)).toBeNull()
  })

  it('GitHub の URL は GitHub の形式だけが受け、GitLab の URL は GitLab の形式だけが受ける', () => {
    const github = buildRawMediaUrl('owner/repo-media', FILE)
    const gitlab = GITLAB_MEDIA_URL_FORMAT.build('g/p-media', FILE)
    expect(GITLAB_MEDIA_URL_FORMAT.parse(github)).toBeNull()
    expect(GITHUB_MEDIA_URL_FORMAT.parse(gitlab)).toBeNull()
    expect(parseMediaUrl(github)).toEqual({
      provider: 'github',
      repoPath: 'owner/repo-media',
      path: FILE,
    })
  })
})

describe('孤児検出のスキャン（GitLab の形式）', () => {
  it('散文の中の URL を拾い、直後の句読点・日本語は含めない', () => {
    const url = GITLAB_MEDIA_URL_FORMAT.build('g/sub/p-media', FILE)
    const refs = collectMediaReferenceUrls([
      `![a](${url})`,
      `文末 ${url}。`,
      `英文 ${url}.`,
      `${url}、続き`,
    ])
    expect([...refs]).toEqual([url])
  })

  it('両方の形式の参照を拾い、受けない形は拾わない', () => {
    const github = buildRawMediaUrl('owner/repo-media', FILE)
    const gitlab = GITLAB_MEDIA_URL_FORMAT.build('g/p-media', FILE)
    const refs = collectMediaReferenceUrls([
      `${github} ${gitlab}`,
      `https://gitlab.com/g/p/-/raw/main/${FILE} https://gitlab.com/g/-/p-media/-/raw/main/${FILE}`,
    ])
    expect([...refs].sort()).toEqual([github, gitlab].sort())
  })
})

describe('孤児検出のスキャンの性能（悪意ある本文で固まらない）', () => {
  const LIMIT_MS = 500

  it.each([
    ['-media の無い段が続く', 'https://gitlab.com/' + 'a/'.repeat(50_000)],
    ['-media の無い URL の繰り返し', ('https://gitlab.com/a/a/a/a/' + ' ').repeat(4_000)],
    ['- の多い長い段', 'https://gitlab.com/g/' + 'a-'.repeat(50_000)],
    ['/-/raw/main/ の手前で切れる', 'https://gitlab.com/a/b-media/-/raw/mai '.repeat(3_000)],
  ])('%s（約 100KB）を数百 ms 以内に読み終える', (_label, body) => {
    expect(body.length).toBeGreaterThan(90_000)
    const started = performance.now()
    const refs = collectMediaReferenceUrls([body])
    expect(performance.now() - started).toBeLessThan(LIMIT_MS)
    expect(refs.size).toBe(0)
  })
})
