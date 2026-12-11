/**
 * 同期先の判別・保存キー・設定済みの判定（#378・#360 PR 6a＝R1 読みの互換）
 *
 * 設計書 docs/development/gitlab-design.md §3.1（URL の認識）・§1.9（保存キー）・§2.3・§3.2・§3.6。
 *
 * 同期先は、設定画面のリポジトリ欄に入れた URL のホストから自動で決まる（同期先の select は無い）。
 * この関数群が「`settings.repoName`（保存値）をどう読むか」の唯一の入口になる。
 * `settings.repoName` を生のまま使ってよいのは、このファイル・設定の読み書き（data/storage.ts）・
 * 設定画面の入力欄だけ（`sync-target-boundary.test.ts` が検査する）。
 *
 * R1 は読みの互換だけ。保存値は書き換えない（書き換えは R2＝PR 6b の起動時の変換）。
 * 保存キー（`byRepo` の添え字・IndexedDB 名）は GitHub では今までと同じ文字列のまま。
 */
import type { Settings } from '../types'

export type SyncProvider = 'github' | 'gitlab'

export type SyncHost = 'github.com' | 'gitlab.com'

/**
 * 手元の保存キー（`byRepo` の添え字・IndexedDB 名・キャッシュキー）。
 * 取り違えを型で防ぐためのブランド型。作れるのは `getSyncTarget(...).key`（と下の
 * `repoKeyOf`・テスト用の `asRepoKeyForTest`）だけ。URL の `string` を渡すと型エラーになる。
 */
export type RepoKey = string & { readonly __repoKey: unique symbol }

export type SyncUrlError = 'unrecognized' | 'unsupportedHost' | 'credentials'

export interface ParsedSyncUrl {
  provider: SyncProvider
  host: SyncHost
  /** GitHub: `owner/repo`、GitLab: `namespace/…/project`。入力の大文字小文字のまま */
  path: string
  /** 保存するときの正規形（`https://` と小文字のホスト。`.git`・クエリ・フラグメント・末尾 `/` なし） */
  url: string
  /** 入力が URL でなく `owner/repo` 形式だった（期間限定の互換。§3.6） */
  legacy: boolean
}

export type SyncUrlResult = ParsedSyncUrl | { error: SyncUrlError }

/** パスの 1 段に使える文字（GitHub・GitLab 共通） */
const SEGMENT = /^[A-Za-z0-9_.-]+$/

function isValidSegment(seg: string): boolean {
  return SEGMENT.test(seg) && seg !== '.' && seg !== '..'
}

/**
 * GitLab を認識するか。設計書 §4: GitLab の URL が認識されるのは PR 12 から。
 * それまでは gitlab.com の URL を「未対応」として返す（GitLab のコードは画面から到達できない）。
 * パーサ自体は GitLab の形を解釈でき、単体テストでは `parseSyncUrlWith` に true を渡して固定する。
 */
const GITLAB_RECOGNIZED = false

/** 認識できるホスト（完全一致。`www.` や自己ホストは未対応） */
const HOSTS: Record<string, { provider: SyncProvider; host: SyncHost }> = {
  'github.com': { provider: 'github', host: 'github.com' },
  'gitlab.com': { provider: 'gitlab', host: 'gitlab.com' },
}

/**
 * GitHub の `owner/repo` 形式（URL でない旧形式）。R1（読みの互換）。
 * // 期間限定の互換（#360）: <終了日は R2＝PR 6b で確定> 以降に削除する。削除の Issue: #408
 */
function parseLegacyOwnerRepo(raw: string): ParsedSyncUrl | null {
  // 旧形式は生の値のまま（空白を除かない）判定する。前後に空白のある値は今も同期できていない
  const segs = raw.split('/')
  if (segs.length !== 2) return null
  if (!segs.every(isValidSegment)) return null
  // `owner/repo.git` は今も API が 404 で同期できていない値。未認識のまま（§3.6）
  if (segs[1].endsWith('.git')) return null
  const path = `${segs[0]}/${segs[1]}`
  return {
    provider: 'github',
    host: 'github.com',
    path,
    url: `https://github.com/${path}`,
    legacy: true,
  }
}

/**
 * 保存値・入力値から同期先を判別する純関数（設計書 §3.1 の表）。
 *
 * - `https://github.com/owner/repo`（`.git`・末尾 `/`・クエリ・フラグメント・`http://`・
 *   スキーム無し・ホストの大文字つき）→ GitHub
 * - `https://gitlab.com/ns/…/project`（サブグループ可。`/-/` 以降は切る）→ GitLab
 *   （PR 12 まで `unsupportedHost`）
 * - URL でない `owner/repo` → GitHub（期間限定の互換）
 * - userinfo 付きは `credentials`（呼び出し側は保存してはならない）
 * - それ以外は `unrecognized` / `unsupportedHost`
 */
export function parseSyncUrl(value: string): SyncUrlResult {
  return parseSyncUrlWith(value, GITLAB_RECOGNIZED)
}

/** `parseSyncUrl` の本体。`gitlabRecognized` は PR 12 までの切替（テストだけが true を渡す） */
export function parseSyncUrlWith(value: string, gitlabRecognized: boolean): SyncUrlResult {
  const raw = typeof value === 'string' ? value : ''
  const legacy = parseLegacyOwnerRepo(raw)
  // 旧形式（URL でない `owner/repo`）は、スキーム無しで先頭の段が認識できるホストでないときだけ使う
  // （`github.com/repo` は旧形式にせず、URL として 1 段しかないので未認識にする）
  const s = raw.trim()
  if (s === '') return { error: 'unrecognized' }

  let rest = s
  let hasScheme = false
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(s)
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase()
    if (scheme !== 'http' && scheme !== 'https') return { error: 'unrecognized' }
    hasScheme = true
    rest = s.slice(schemeMatch[0].length)
  }

  // authority = 最初の `/`・`?`・`#` まで
  const authEnd = rest.search(/[/?#]/)
  const authority = authEnd === -1 ? rest : rest.slice(0, authEnd)
  let after = authEnd === -1 ? '' : rest.slice(authEnd)

  if (!hasScheme) {
    // スキーム無し: 先頭の段がホストに見えなければ（認識できるホストでなければ）旧形式か未認識
    const firstSeg = authority.toLowerCase()
    const at0 = authority.lastIndexOf('@')
    if (at0 < 0 && !HOSTS[firstSeg]) {
      if (firstSeg === 'www.github.com' || firstSeg === 'www.gitlab.com') {
        return { error: 'unsupportedHost' }
      }
      return legacy ?? { error: 'unrecognized' }
    }
    if (at0 >= 0) {
      // `git@github.com:o/r.git`（scp 形式の SSH）は未認識。`user:token@github.com/o/r` は認証情報
      const hostAndMore = authority.slice(at0 + 1)
      const colon = hostAndMore.indexOf(':')
      if (colon >= 0 && !/^\d+$/.test(hostAndMore.slice(colon + 1)))
        return { error: 'unrecognized' }
      return { error: 'credentials' }
    }
  } else if (authority.includes('@')) {
    return { error: 'credentials' }
  }

  // ホストとポート
  const colon = authority.indexOf(':')
  const hostPart = (colon >= 0 ? authority.slice(0, colon) : authority).toLowerCase()
  const entry = HOSTS[hostPart]
  if (!entry) {
    // 認識できないホスト（自己ホスト型 GitLab・GitHub Enterprise・`www.` 付きを含む）
    return hostPart === '' ? { error: 'unrecognized' } : { error: 'unsupportedHost' }
  }
  if (colon >= 0) return { error: 'unrecognized' } // ポートは受け付けない

  // クエリ・フラグメントを除き、パスの段に分ける
  const cut = after.search(/[?#]/)
  if (cut >= 0) after = after.slice(0, cut)
  if (after.startsWith('/')) after = after.slice(1)
  if (after.endsWith('/')) after = after.slice(0, -1)
  if (after === '') return { error: 'unrecognized' }
  let segs = after.split('/')
  if (segs.some((seg) => seg === '' || seg === '.' || seg === '..'))
    return { error: 'unrecognized' }

  if (entry.provider === 'gitlab') {
    // `/-/` 以降は切る（プロジェクトのパスの終わりを示す）。無い場合は推測で切らない
    const dash = segs.indexOf('-')
    if (dash >= 0) segs = segs.slice(0, dash)
  }

  // 最後の段の `.git` を除く
  if (segs.length > 0) {
    const last = segs[segs.length - 1]
    if (last.endsWith('.git')) segs = [...segs.slice(0, -1), last.slice(0, -'.git'.length)]
    // `.git` は 1 回だけ剥がす。残りがまだ `.git` で終わる名前（`r.git.git`）は GitHub に作れず API が 404 になる
    if (segs[segs.length - 1].endsWith('.git')) return { error: 'unrecognized' }
  }
  if (!segs.every(isValidSegment)) return { error: 'unrecognized' }

  if (entry.provider === 'github') {
    if (segs.length !== 2) return { error: 'unrecognized' }
  } else {
    if (segs.length < 2) return { error: 'unrecognized' }
    if (!gitlabRecognized) return { error: 'unsupportedHost' }
  }

  const path = segs.join('/')
  return {
    provider: entry.provider,
    host: entry.host,
    path,
    url: `https://${entry.host}/${path}`,
    legacy: false,
  }
}

/**
 * 保存キーの作り方（§1.9）。GitHub は今のキー（`owner/repo`）を 1 文字も変えない。
 * GitLab は `gitlab.com~group~sub~project`（`~` は GitHub にも GitLab のパスにも使えない文字）。
 */
export function repoKeyOf(provider: SyncProvider, host: SyncHost, path: string): RepoKey {
  if (provider === 'github') return path as RepoKey
  return `${host}~${path.replace(/\//g, '~')}` as RepoKey
}

/** テスト専用。本番コードでは `getSyncTarget(...).key` だけがキーを作る */
export function asRepoKeyForTest(key: string): RepoKey {
  return key as RepoKey
}

export interface SyncTarget {
  /** 認識できた同期先。未設定・未認識・未対応は null */
  provider: SyncProvider | null
  host: SyncHost | null
  /** その同期先のトークン（GitHub は `settings.token`、GitLab は `settings.gitlabToken`）。認識前は '' */
  token: string
  /**
   * API に渡すパス。GitHub は `owner/repo`。認識できない値は生の値のまま
   * （今と同じ通信になる。同期は `validateSyncSettings` が先に止める）
   */
  repoName: string
  /**
   * 手元の保存キー。GitHub は `owner/repo`（入力の大文字小文字のまま）。
   * 認識できない値は生の値（今の手元のデータに届くように）。未設定は null
   */
  key: RepoKey | null
  /** 認識できなかった理由（未設定のときは undefined） */
  error?: SyncUrlError
}

type SyncTargetSource = Pick<Settings, 'repoName'> &
  Partial<Pick<Settings, 'token' | 'gitlabToken'>>

/** 設定から同期先を返す。`settings.repoName` を読んでよい唯一の入口 */
export function getSyncTarget(settings: SyncTargetSource): SyncTarget {
  const raw = settings.repoName ?? ''
  if (raw === '') {
    return { provider: null, host: null, token: '', repoName: '', key: null }
  }
  const parsed = parseSyncUrl(raw)
  if ('error' in parsed) {
    // 認識できない値のキーは、今と同じく生の値
    return {
      provider: null,
      host: null,
      token: '',
      repoName: raw,
      key: raw as RepoKey,
      error: parsed.error,
    }
  }
  return {
    provider: parsed.provider,
    host: parsed.host,
    token: (parsed.provider === 'github' ? settings.token : settings.gitlabToken) ?? '',
    repoName: parsed.path,
    key: repoKeyOf(parsed.provider, parsed.host, parsed.path),
  }
}

/** 同期先が認識でき、その同期先のトークンがある */
export function isSyncConfigured(settings: SyncTargetSource): boolean {
  const target = getSyncTarget(settings)
  return target.provider !== null && target.token !== ''
}

/**
 * 設定の検査。GitHub と認識したときの結果（エラーキー）は今の `validateGitHubSettings` と同じ。
 * トークンの検査が先、リポジトリの検査が後（今と同じ順）。
 */
export function validateSyncSettings(
  settings: Pick<Settings, 'repoName'> & Partial<Pick<Settings, 'token' | 'gitlabToken'>>
): { valid: boolean; errorKey?: string } {
  const target = getSyncTarget(settings)
  // 未認識のときのトークンは、今までどおり GitHub のトークンで検査する
  const token = target.provider === null ? (settings.token ?? '') : target.token
  if (!token) {
    return { valid: false, errorKey: 'github.tokenNotSet' }
  }
  if (target.provider === null) {
    return { valid: false, errorKey: 'github.invalidRepoName' }
  }
  return { valid: true }
}
