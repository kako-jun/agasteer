/**
 * ホスティング層（#360 第1段階）: Git ホスティングサービス（GitHub 等）への
 * HTTP リクエストを組み立てるインターフェース。
 *
 * 設計方針:
 * - 同期・診断・メディア同期が個別に持っていた「URL 組み立て + 認証ヘッダ」を
 *   ここに集約する。各メソッドは fetch を実行せず、`{ url, init }`（HostingRequest）を返す。
 *   実行（fetch / fetchWithTimeout / 再試行）は従来どおり呼び出し側が行うので、
 *   タイムアウト・レート制限判定・ステータス分岐は変わらない。
 * - 第1段階の実装は GitHub のみ。応答 JSON の形（`object.sha`・`default_branch` 等）は
 *   まだ GitHub のままで、ホスト差異の吸収（応答の正規化）は第2段階以降の課題。
 */

/** 組み立て済みのリクエスト（fetch(url, init) にそのまま渡せる） */
export interface HostingRequest {
  url: string
  init: RequestInit
}

/** リクエスト組み立て時の追加指定 */
export interface RequestExtras {
  cache?: RequestCache
  signal?: AbortSignal
  /**
   * ボディなしのリクエストにも Content-Type: application/json を付ける。
   * Push が共有ヘッダを GET にも使っていた挙動を変えないための指定。
   * ボディを持つリクエストは常に付く。
   */
  contentType?: boolean
}

/** Contents（ファイル）取得のオプション */
export interface GetContentsOptions extends RequestExtras {
  /** 本文を raw で受け取る（Base64 デコード不要・応答サイズ小） */
  raw?: boolean
  /** 任意の Accept ヘッダ（raw より優先） */
  accept?: string
  /** ブランチ・タグ・コミット SHA */
  ref?: string
  /** `?t=<timestamp>` を付けてキャッシュを避ける */
  cacheBust?: boolean
  /** path を encodeURIComponent で 1 つの値として扱う（未指定は素のまま連結） */
  encodePath?: boolean
}

export interface HostingProvider {
  /** ホスティングサービスの識別子（第1段階は 'github' のみ） */
  readonly id: 'github'

  /** 認証ヘッダ（Authorization のみ） */
  authHeaders(): Record<string, string>

  // --- 認証・リポジトリ情報 ---
  /** 認証ユーザー */
  getUser(extras?: RequestExtras): HostingRequest
  /** リポジトリ情報（default_branch 等） */
  getRepo(repo: string, extras?: RequestExtras): HostingRequest
  /** 認証ユーザー配下にリポジトリを作る（body は JSON 文字列） */
  createUserRepo(body: string, extras?: RequestExtras): HostingRequest

  // --- ブランチ ref ---
  getRef(repo: string, branch: string, extras?: RequestExtras): HostingRequest
  /** ref の更新（body は JSON 文字列） */
  updateRef(repo: string, branch: string, body: string, extras?: RequestExtras): HostingRequest

  // --- Git オブジェクト（コミット・ツリー・blob） ---
  getCommit(repo: string, sha: string, extras?: RequestExtras): HostingRequest
  createCommit(repo: string, body: string, extras?: RequestExtras): HostingRequest
  /** ツリー取得。`treeish` はツリー SHA・コミット SHA・'HEAD' */
  getTree(
    repo: string,
    treeish: string,
    options?: { recursive?: boolean },
    extras?: RequestExtras
  ): HostingRequest
  createTree(repo: string, body: string, extras?: RequestExtras): HostingRequest
  getBlob(repo: string, sha: string, extras?: RequestExtras): HostingRequest

  // --- Contents（単一ファイル） ---
  getContents(repo: string, path: string, options?: GetContentsOptions): HostingRequest
  putContents(
    repo: string,
    path: string,
    body: string,
    options?: Pick<GetContentsOptions, 'encodePath'> & RequestExtras
  ): HostingRequest
  deleteContents(
    repo: string,
    path: string,
    body: string,
    options?: Pick<GetContentsOptions, 'encodePath'> & RequestExtras
  ): HostingRequest
}
