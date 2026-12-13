/**
 * `isGitLabApiUrl`（#383 PR 11b）: keyset の次ページの URL に `PRIVATE-TOKEN` を付けて送ってよいかの判定。
 * `https://gitlab.com/api/v4/` の下の、書き方の揺れの無い絶対 URL だけを受ける。
 */
import { describe, expect, it } from 'vitest'
import { isGitLabApiUrl } from './gitlab-url'

describe('isGitLabApiUrl', () => {
  it.each([
    'https://gitlab.com/api/v4/projects/g%2Fp/repository/tree?ref=main&page_token=x',
    'https://gitlab.com/api/v4/projects',
  ])('受ける: %s', (url) => {
    expect(isGitLabApiUrl(url)).toBe(true)
  })

  it.each([
    ['userinfo（ユーザーとパスワード）', 'https://u:p@gitlab.com/api/v4/projects/1'],
    ['userinfo（ユーザーだけ）', 'https://u@gitlab.com/api/v4/projects/1'],
    ['userinfo の形の別ホスト', 'https://gitlab.com@evil.example/api/v4/projects/1'],
    ['http', 'http://gitlab.com/api/v4/projects/1'],
    ['ポート違い', 'https://gitlab.com:8443/api/v4/projects/1'],
    ['既定のポートの明示', 'https://gitlab.com:443/api/v4/projects/1'],
    ['大文字のホスト', 'https://GitLab.com/api/v4/projects/1'],
    ['別ホスト', 'https://evil.example/api/v4/projects/1'],
    ['サブドメイン', 'https://api.gitlab.com/api/v4/projects/1'],
    ['API の外のパス', 'https://gitlab.com/g/p/-/raw/main/a.png'],
    ['v4 の外', 'https://gitlab.com/api/v40/projects'],
    ['.. で API の外へ抜ける', 'https://gitlab.com/api/v4/../../evil'],
    ['%2e%2e で抜ける', 'https://gitlab.com/api/v4/%2e%2e/evil'],
    ['相対', '/api/v4/projects/1'],
    ['相対（..）', '../projects/1'],
    ['URL でない', 'not a url'],
  ])('拒否: %s', (_label, url) => {
    expect(isGitLabApiUrl(url)).toBe(false)
  })
})
