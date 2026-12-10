# ADR-0001: GitHubをSSoT（Single Source of Truth）とする

- **日付**: 2025-11（決定時点のコミットは2025-11-22）（遡及記録: #228対応、2026-07-16）
- **ステータス**: Accepted

## コンテキスト

元々、アプリ起動時にIndexedDBへ保存済みのノート・リーフを読み込み、その後GitHubからPullする実装になっていた。この場合、起動直後の画面には「前回終了時点のIndexedDBの内容」が表示され、Pullが完了すると（差分があれば）GitHubの内容に置き換わる。

これにより、GitHubとIndexedDBのどちらが「正」のデータなのかが曖昧になっていた。具体的には以下の問題があった。

- 別デバイス・別セッションでPushされた変更がある場合、起動直後は古いIndexedDBの内容が一瞬表示される
- IndexedDBのデータがいつの時点のものか（Pull由来か、ローカル編集由来か）が不明瞭
- 「データが失われた」ように見えるバグ（Pull後に古いIndexedDBの残骸が残る等）の温床になっていた

## 決定

**GitHubを唯一の正（Single Source of Truth）とし、IndexedDBは一時キャッシュとしてのみ扱う。**

具体的な変更（commit `73f41cf` "Fix data persistence architecture: GitHub as single source of truth"）:

- アプリ起動時のIndexedDB読み込みを廃止する（`loadNotes()`/`loadLeaves()`を起動シーケンスから削除）
- 起動時は必ず最初にPullを実行し、GitHubから最新データを取得する
- Pull成功時は毎回、IndexedDBを全削除してからGitHub由来のデータで全再構築する（前回終了時のIndexedDBデータは決して使われない）
  - 例外（#360 T27）: 手元に未 Push の変更があるときの「Pull で上書き」は、3方向比較ができれば全削除せず、**衝突した項目（と、それに連動する項目）だけ**をリモートの状態にして、それ以外の手元の変更を残す（`resolveConflict` が反映し、Pull は完了扱い。本文は [push-pull.md](../sync/push-pull.md#pull-で上書きは衝突した範囲だけをリモートに360-t27)）。比較できないとき・手元に変更が無いときは、従来どおり全削除→全再構築。唯一の正は GitHub のままで、残るのは「リモートに対する未 Push の変更」（dirty）として扱われ、Push で初めて GitHub に入る
- 初回Pullが完了するまで、画面にノート・リーフを表示しない（`isOperationsLocked = true`で操作をロック）
- LocalStorage（設定情報）はGitHubに含まれない別ドメインとして明確に分離する

## 却下した代替案

- **IndexedDBファースト＋GitHub同期（従来方式）**: 起動時にIndexedDBを先に表示し、Pull完了後に差分があれば置き換える方式。体感の起動速度は良いが、「今表示されているデータはどの時点のものか」が常に曖昧になる問題を再発させるため却下した。
- **他バックエンド（Firebase等の専用サーバー）の導入**: データ整合性の管理はサーバー側で楽になるが、「サーバーレス・追加インフラ不要」というプロジェクトの設計哲学（architecture.md参照）と相容れないため検討の対象外とした。

## 結果

- 初回Pullが完了するまでデータが一切表示されないという制約が生まれた（オフライン時や低速回線ではブランク画面が続く）
- 一方で「表示されているデータは常にGitHub由来である」という単純さを獲得し、正本の曖昧さに起因するバグのクラスを消し去った
- IndexedDBは「Pullのたびに使い捨てられるキャッシュ」という位置づけが明文化され、以後のキャッシュ関連の実装判断（例: Pull失敗時の部分キャッシュ保護 `createBackup`/`restoreFromBackup`）もこの前提の上に積み上げられている

## 追記（2026-04、#158）

その後、起動のたびに必ずfull pullするコストが問題になった。Cloudflare Pagesにデプロイしてアプリのバージョンバンドルが変わるたびにService Workerがリロードを発生させ、そのたびに初回起動扱いで全リーフをGitHubから再取得していたため、commit `d6255d0`（"feat: #158 起動時の無条件 full pull を SHA 一致時スキップに変更"）でstale-check（`executeStaleCheck()`によるリモートHEAD SHAの軽量確認）を起動時に先行実行するよう変更した。`lastKnownCommitSha`と一致し、かつローカルキャッシュがclean（未Push変更なし）で復元に必要な`metadata`/`pushCount`も揃っている場合のみ、前回終了時のIndexedDBキャッシュから復元してfull pullを省略する（`src/lib/app-state.svelte.ts`）。SHAが異なる・未設定（初回接続）・チェック失敗・dirty cache・メタ情報欠落のいずれかであれば、従来通りfull pullにフォールバックする。

これは本ADRの決定（GitHubをSSoTとする）と矛盾しない。あくまで「リモートと一致しているとGitHub自身が保証した場合のみ」ローカルキャッシュを信頼する形であり、キャッシュが正になることはなく、GitHubが正であるという原則そのものは変わっていない。詳細は`docs/development/data-model.md`参照。
