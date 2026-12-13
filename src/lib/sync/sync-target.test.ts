/**
 * 同期先の判別（#378・#360 PR 6a＝R1）。設計書 §3.1 の表の全行を固定する。
 *
 * `parseSyncUrl` は PR 12（#384）から gitlab.com を認識する（§4）。GitLab の形の解釈そのものは
 * `parseSyncUrlWith(value, true)` で固定し、既定（`parseSyncUrl`）が同じ結果を返すことも確かめる。
 */
import { describe, expect, it } from 'vitest'
import {
  getSyncTarget,
  isSyncConfigured,
  parseSyncUrl,
  parseSyncUrlWith,
  repoKeyOf,
  validateSyncSettings,
} from './sync-target'
import { validateGitHubSettings } from '../api/github/http'
import type { Settings } from '../types'

const gh = (path: string, legacy = false) => ({
  provider: 'github',
  host: 'github.com',
  path,
  url: `https://github.com/${path}`,
  legacy,
})
const gl = (path: string) => ({
  provider: 'gitlab',
  host: 'gitlab.com',
  path,
  url: `https://gitlab.com/${path}`,
  legacy: false,
})
const err = (error: string) => ({ error })

describe('parseSyncUrl: GitHub', () => {
  const cases: [string, string, unknown][] = [
    ['https の URL', 'https://github.com/owner/repo', gh('owner/repo')],
    ['大文字小文字は入力のまま', 'https://github.com/Owner/Repo', gh('Owner/Repo')],
    ['末尾 .git（クローン用 URL）', 'https://github.com/owner/repo.git', gh('owner/repo')],
    ['末尾 /', 'https://github.com/owner/repo/', gh('owner/repo')],
    ['.git と /', 'https://github.com/owner/repo.git/', gh('owner/repo')],
    ['クエリ', 'https://github.com/owner/repo?tab=readme', gh('owner/repo')],
    ['フラグメント', 'https://github.com/owner/repo#readme', gh('owner/repo')],
    ['クエリとフラグメントと /', 'https://github.com/owner/repo/?a=1#b', gh('owner/repo')],
    ['http', 'http://github.com/owner/repo', gh('owner/repo')],
    ['スキーム無し', 'github.com/owner/repo', gh('owner/repo')],
    ['ホストの大文字', 'https://GitHub.COM/owner/repo', gh('owner/repo')],
    ['スキームの大文字', 'HTTPS://github.com/owner/repo', gh('owner/repo')],
    ['前後の空白', '  https://github.com/owner/repo \n', gh('owner/repo')],
    ['repo 名に . - _', 'https://github.com/my-org/my_repo.v2', gh('my-org/my_repo.v2')],
    ['repo 名が .github', 'https://github.com/owner/.github', gh('owner/.github')],
  ]
  it.each(cases)('%s', (_label, input, expected) => {
    expect(parseSyncUrl(input)).toEqual(expected)
  })

  const rejected: [string, string, string][] = [
    ['空文字', '', 'unrecognized'],
    ['空白だけ', '   ', 'unrecognized'],
    ['1 段だけ', 'https://github.com/owner', 'unrecognized'],
    ['パス無し', 'https://github.com', 'unrecognized'],
    ['パス無し（/ のみ）', 'https://github.com/', 'unrecognized'],
    ['3 段目以降（推測で切らない）', 'https://github.com/owner/repo/tree/main', 'unrecognized'],
    ['// を含む', 'https://github.com/owner//repo', 'unrecognized'],
    ['. の段', 'https://github.com/owner/./repo', 'unrecognized'],
    ['.. の段（正規化しない）', 'https://github.com/a/../owner/repo', 'unrecognized'],
    ['repo が .git だけ', 'https://github.com/owner/.git', 'unrecognized'],
    ['.git が 2 回', 'https://github.com/o/r.git.git', 'unrecognized'],
    ['禁止文字', 'https://github.com/owner/re po', 'unrecognized'],
    ['パーセントエンコード', 'https://github.com/owner/re%20po', 'unrecognized'],
    ['ポート付き', 'https://github.com:443/owner/repo', 'unrecognized'],
    ['SSH（scp 形式）', 'git@github.com:owner/repo.git', 'unrecognized'],
    ['SSH（スキーム）', 'ssh://git@github.com/owner/repo.git', 'unrecognized'],
    ['ftp', 'ftp://github.com/owner/repo', 'unrecognized'],
    ['www.github.com', 'https://www.github.com/owner/repo', 'unsupportedHost'],
    ['www.github.com（スキーム無し）', 'www.github.com/owner/repo', 'unsupportedHost'],
    ['自己ホスト風の URL', 'https://git.example.com/owner/repo', 'unsupportedHost'],
    ['GitHub Enterprise 風の URL', 'https://github.example.org/owner/repo', 'unsupportedHost'],
    ['github.com に似たホスト', 'https://github.com.evil.example/owner/repo', 'unsupportedHost'],
    ['userinfo（user:token）', 'https://user:ghp_secret@github.com/owner/repo', 'credentials'],
    ['userinfo（token だけ）', 'https://ghp_secret@github.com/owner/repo', 'credentials'],
    ['userinfo（スキーム無し）', 'user:ghp_secret@github.com/owner/repo', 'credentials'],
    ['userinfo（他のホスト）', 'https://user:pw@git.example.com/owner/repo', 'credentials'],
    ['github.com の 1 段（旧形式にしない）', 'github.com/repo', 'unrecognized'],
  ]
  it.each(rejected)('拒否: %s', (_label, input, error) => {
    expect(parseSyncUrl(input)).toEqual(err(error))
  })
})

// 期間限定の互換（#360）: <終了日は R2＝PR 6b で確定> 以降に削除する。削除の Issue: #408
describe('parseSyncUrl: 旧形式 owner/repo（期間限定の互換。R1 は読みだけ）', () => {
  const ok: [string, string][] = [
    ['owner/repo', 'owner/repo'],
    ['Owner/Repo', 'Owner/Repo'],
    ['a.b/c.d', 'a.b/c.d'],
    ['kako-jun/agasteer-notes', 'kako-jun/agasteer-notes'],
    ['owner/.github', 'owner/.github'],
  ]
  it.each(ok)('%s は GitHub', (input, path) => {
    expect(parseSyncUrl(input)).toEqual(gh(path, true))
  })

  const ng = [
    '',
    'owner',
    '/repo',
    'owner/',
    'owner/repo/',
    'owner/repo.git',
    'owner/repo/extra',
    './repo',
    'owner/..',
    '../repo',
    ' owner/repo', // 旧形式は前後に空白のある値を読まない（今も同期できていない値）
    'owner/repo ',
    'owner/re po',
    'owner/repo?x=1',
  ]
  it.each(ng)('未認識: %j', (input) => {
    expect(parseSyncUrl(input)).toEqual(err('unrecognized'))
  })
})

describe('parseSyncUrl: GitLab（PR 12 から認識する。解釈そのものは固定する）', () => {
  const parse = (v: string) => parseSyncUrlWith(v, true)

  it('PR 12 からの既定は、gitlab.com の正しい URL を GitLab と認識する', () => {
    expect(parseSyncUrl('https://gitlab.com/group/project')).toEqual(gl('group/project'))
    expect(parseSyncUrl('https://gitlab.com/g/sub/project.git')).toEqual(gl('g/sub/project'))
    // 形が合わないものは未認識のまま
    expect(parseSyncUrl('https://gitlab.com/project')).toEqual(err('unrecognized'))
    // 切替を false にすれば、PR 12 より前と同じく未対応（解釈の部品として残す）
    expect(parseSyncUrlWith('https://gitlab.com/group/project', false)).toEqual(
      err('unsupportedHost')
    )
  })

  const cases: [string, string, unknown][] = [
    ['2 階層', 'https://gitlab.com/group/project', gl('group/project')],
    ['サブグループ', 'https://gitlab.com/group/sub/project', gl('group/sub/project')],
    ['深いサブグループ', 'https://gitlab.com/a/b/c/d/project', gl('a/b/c/d/project')],
    ['.git', 'https://gitlab.com/group/sub/project.git', gl('group/sub/project')],
    ['末尾 /', 'https://gitlab.com/group/project/', gl('group/project')],
    ['/-/ 以降を切る', 'https://gitlab.com/group/project/-/tree/main', gl('group/project')],
    ['サブグループ＋/-/', 'https://gitlab.com/g/s/p/-/issues?x=1', gl('g/s/p')],
    ['末尾が /-/ だけ', 'https://gitlab.com/group/project/-/', gl('group/project')],
    [
      '/-/ が無く続きがある（切らない）',
      'https://gitlab.com/group/project/tree/main',
      gl('group/project/tree/main'),
    ],
    ['クエリ・フラグメント', 'https://gitlab.com/group/project?a=1#b', gl('group/project')],
    ['スキーム無し', 'gitlab.com/group/project', gl('group/project')],
    ['http・ホストの大文字', 'http://GitLab.com/Group/Project', gl('Group/Project')],
    ['前後の空白', ' https://gitlab.com/group/project\t', gl('group/project')],
  ]
  it.each(cases)('%s', (_label, input, expected) => {
    expect(parse(input)).toEqual(expected)
  })

  const rejected: [string, string, string][] = [
    ['1 階層だけ', 'https://gitlab.com/project', 'unrecognized'],
    ['/-/ が先頭', 'https://gitlab.com/-/project', 'unrecognized'],
    ['.. の段', 'https://gitlab.com/group/../project', 'unrecognized'],
    ['// を含む', 'https://gitlab.com/group//project', 'unrecognized'],
    ['ポート付き', 'https://gitlab.com:8443/group/project', 'unrecognized'],
    ['SSH', 'git@gitlab.com:group/project.git', 'unrecognized'],
    ['www.gitlab.com', 'https://www.gitlab.com/group/project', 'unsupportedHost'],
    ['自己ホスト型 GitLab', 'https://gitlab.example.com/group/project', 'unsupportedHost'],
    ['userinfo', 'https://oauth2:glpat-secret@gitlab.com/group/project', 'credentials'],
  ]
  it.each(rejected)('拒否: %s', (_label, input, error) => {
    expect(parse(input)).toEqual(err(error))
  })

  // 本番の既定（parseSyncUrl）でも、表の全行が同じ結果になる（切替の配線の取り違えがない）
  it.each(cases)('既定の parseSyncUrl でも同じ: %s', (_label, input, expected) => {
    expect(parseSyncUrl(input)).toEqual(expected)
  })
  it.each(rejected)('既定の parseSyncUrl でも同じ拒否: %s', (_label, input, error) => {
    expect(parseSyncUrl(input)).toEqual(err(error))
  })
})

describe('getSyncTarget・保存キー', () => {
  const settings = (repoName: string, extra: Partial<Settings> = {}) =>
    ({ token: 'ghp_x', repoName, ...extra }) as Settings

  // 読みの互換 R1: 今の保存値（owner/repo）のキー・API のパスは、今の settings.repoName と同じ文字列
  it.each(['owner/repo', 'Owner/Repo', 'a.b/c-d_e', 'kako-jun/notes'])(
    '旧形式 %s: key・repoName は保存値のまま',
    (value) => {
      const t = getSyncTarget(settings(value))
      expect(t.provider).toBe('github')
      expect(t.host).toBe('github.com')
      expect(t.key).toBe(value)
      expect(t.repoName).toBe(value)
      expect(t.token).toBe('ghp_x')
    }
  )

  it('URL の保存値でも、key・repoName は URL から取り出した owner/repo（大文字小文字のまま）', () => {
    for (const value of [
      'https://github.com/Owner/Repo',
      'http://GitHub.com/Owner/Repo.git/',
      'github.com/Owner/Repo?tab=x',
    ]) {
      const t = getSyncTarget(settings(value))
      expect(t.key).toBe('Owner/Repo')
      expect(t.repoName).toBe('Owner/Repo')
    }
  })

  it('旧形式と URL は同じ key（保存値を書き換えても手元のデータが見える）', () => {
    expect(getSyncTarget(settings('owner/repo')).key).toBe(
      getSyncTarget(settings('https://github.com/owner/repo')).key
    )
  })

  it('大文字小文字の違うリポは別のキー（今と同じ）', () => {
    expect(getSyncTarget(settings('Owner/Repo')).key).not.toBe(
      getSyncTarget(settings('owner/repo')).key
    )
  })

  it('未設定は key null', () => {
    const t = getSyncTarget(settings(''))
    expect(t).toEqual({ provider: null, host: null, token: '', repoName: '', key: null })
  })

  it.each([
    'owner',
    'owner/repo/',
    'owner/repo.git',
    'a/b/c',
    'https://example.com/a/b',
    'foo bar',
  ])(
    '認識できない値 %j: key・repoName は生の値（今の手元のデータ・今と同じ通信に届く）',
    (value) => {
      const t = getSyncTarget(settings(value))
      expect(t.provider).toBeNull()
      expect(t.key).toBe(value)
      expect(t.repoName).toBe(value)
      expect(t.error).toBeDefined()
    }
  )

  it('GitLab のキーは gitlab.com~… で、GitHub のキーと衝突しない', () => {
    expect(repoKeyOf('gitlab', 'gitlab.com', 'group/sub/project')).toBe(
      'gitlab.com~group~sub~project'
    )
    expect(repoKeyOf('github', 'github.com', 'owner/repo')).toBe('owner/repo')
    // PR 12 から gitlab.com の URL は GitLab と認識し、キーは gitlab.com~…
    const t = getSyncTarget(settings('https://gitlab.com/g/p'))
    expect(t.provider).toBe('gitlab')
    expect(t.key).toBe('gitlab.com~g~p')
    expect(t.repoName).toBe('g/p')
  })

  /**
   * 方針（#384）: PR 12a より前に保存されていた gitlab.com の URL は、未対応のホスト（認識できない値）として
   * 生の値をキーにしていた。PR 12a から GitLab と認識し、キーは gitlab.com~… に変わる。手元のデータの
   * 移し替えはしない（PR 6a 以降の画面は未対応の値を設定に書かず、それより前に書けたとしても同期できない値で、
   * リモートのデータは無い。新しいキーで Pull し直せば揃う）
   */
  it('以前に保存されていた gitlab.com の URL は、保存キーが生の値から gitlab.com~… に変わる（移し替えはしない）', () => {
    const value = 'https://gitlab.com/g/p'
    // 以前の解釈（GitLab を認識しない）では未対応のホスト
    expect(parseSyncUrlWith(value, false)).toEqual(err('unsupportedHost'))
    // 未対応のホストの値のキーは生の値（以前の gitlab.com の URL も同じ扱いだった）
    expect(getSyncTarget(settings('https://gitlab.example.com/g/p')).key).toBe(
      'https://gitlab.example.com/g/p'
    )
    // 今は GitLab のキー
    expect(getSyncTarget(settings(value)).key).toBe('gitlab.com~g~p')
    expect(getSyncTarget(settings(value)).key).not.toBe(value)
  })
})

describe('isSyncConfigured', () => {
  const s = (token: string, repoName: string, gitlabToken?: string) =>
    ({ token, repoName, gitlabToken }) as Settings

  it('GitHub 設定のみの既存利用者は、従来どおり構成済み', () => {
    expect(isSyncConfigured(s('ghp_x', 'owner/repo'))).toBe(true)
    expect(isSyncConfigured(s('ghp_x', 'https://github.com/owner/repo'))).toBe(true)
  })

  it('トークンまたはリポが空なら未構成（今と同じ）', () => {
    expect(isSyncConfigured(s('', 'owner/repo'))).toBe(false)
    expect(isSyncConfigured(s('ghp_x', ''))).toBe(false)
    expect(isSyncConfigured(s('', ''))).toBe(false)
  })

  it('認識できない値では構成済みにならない（今は token && repoName が真なら構成済みだった）', () => {
    for (const v of [
      'owner',
      'owner/repo/',
      'owner/repo.git',
      'a/b/c',
      'foo',
      'https://example.com/a/b',
    ]) {
      expect(isSyncConfigured(s('ghp_x', v))).toBe(false)
    }
  })

  it('GitLab のトークンだけでは GitHub は構成済みにならない', () => {
    expect(isSyncConfigured(s('', 'owner/repo', 'glpat-x'))).toBe(false)
  })
})

describe('validateSyncSettings', () => {
  const mk = (o: Partial<Settings>) => ({ token: 'tok', repoName: 'owner/repo', ...o }) as Settings

  it('GitHub と認識したときの結果は、今の validateGitHubSettings と同じ', () => {
    const inputs = [
      mk({}),
      mk({ token: '' }),
      mk({ repoName: 'noslash' }),
      mk({ repoName: '' }),
      mk({ token: '', repoName: '' }),
      mk({ repoName: 'https://github.com/o/r' }),
    ]
    for (const input of inputs) {
      expect(validateGitHubSettings(input)).toEqual(validateSyncSettings(input))
    }
    expect(validateSyncSettings(mk({}))).toEqual({ valid: true })
    expect(validateSyncSettings(mk({ token: '' }))).toEqual({
      valid: false,
      errorKey: 'github.tokenNotSet',
    })
    expect(validateSyncSettings(mk({ repoName: 'noslash' }))).toEqual({
      valid: false,
      errorKey: 'github.invalidRepoName',
    })
  })

  it('認識できない値は invalidRepoName（トークンの検査が先）', () => {
    expect(validateSyncSettings(mk({ repoName: 'owner/repo/' }))).toEqual({
      valid: false,
      errorKey: 'github.invalidRepoName',
    })
    expect(validateSyncSettings(mk({ token: '', repoName: 'owner/repo/' }))).toEqual({
      valid: false,
      errorKey: 'github.tokenNotSet',
    })
  })
})

describe('RepoKey（ブランド型）', () => {
  it('キーを受け取る関数に、URL や生の string は渡せない（型検査。実行はしない）', () => {
    const storage = null as unknown as typeof import('../data/storage')
    const neverCalled = () => {
      // @ts-expect-error 生の string は RepoKey ではない
      storage.setCurrentRepo('https://github.com/owner/repo')
      // @ts-expect-error 生の string は RepoKey ではない
      storage.getPersistedCacheState('owner/repo')
      // @ts-expect-error 生の string は RepoKey ではない
      storage.setPersistedCacheBroken('owner/repo', true)
      // getSyncTarget(...).key（RepoKey | null）は渡せる
      storage.getPersistedCacheState(getSyncTarget({ repoName: 'owner/repo' }).key)
    }
    expect(typeof neverCalled).toBe('function')
  })
})
