# Offlineリーフ

ローカル専用のメモ機能。GitHubとの同期対象外で、IndexedDBにのみ保存される。

## 概要

- **用途**: オフライン時や急ぎのメモ用
- **保存先**: IndexedDBのみ（GitHubには保存しない）
- **表示位置**: ホーム画面の先頭（Priorityリーフの前）
- **編集制限**: なし（Pull中でも編集可能）

## 仕様

| 項目         | 内容                            |
| ------------ | ------------------------------- |
| **リーフID** | `__offline__`                   |
| **リーフ名** | `Offline`                       |
| **noteId**   | 空文字（ホーム直下）            |
| **order**    | -1（最上位表示）                |
| **保存**     | IndexedDB（`offlineLeafStore`） |
| **統計**     | リーフ数・文字数に含めない      |
| **バッジ**   | 設定可能（IndexedDBに永続化）   |

## 実装

### 定数とファクトリ関数

| 定数/関数           | 説明                               |
| ------------------- | ---------------------------------- |
| OFFLINE_LEAF_NAME   | 固定名（`Offline`）                |
| OFFLINE_LEAF_ID     | 固定ID（`__offline__`）            |
| createOfflineLeaf() | オフラインリーフを生成             |
| isOfflineLeaf()     | リーフIDがオフラインリーフかどうか |

### ストア管理

`offlineLeafStore`でオフラインリーフの状態（content, badgeIcon, badgeColor）を管理。

### IndexedDB保存（#325）

保存先は per-repo DB の `offline` ストア。GitHub から復元できないため、**本文もバッジも変更のたびに保存する**（デバウンスしない）。

| 関数名             | 説明                                                                      |
| ------------------ | ------------------------------------------------------------------------- |
| writeOfflineLeaf   | 指定したリポの DB に保存                                                  |
| readOfflineLeaf    | 指定したリポの DB から読み込み（読めない場合は例外。レコードなしは null） |
| flushOfflineWrites | 書き込み完了を確認できていない内容（失敗分を含む）を書き直す              |

- **書き込み順**: 各 transaction は、作る時点でそのリポに渡された最新の内容を書く。DB を開くのを待った古い呼び出しが、新しい内容を上書きすることはない
- **失敗**: 失敗した内容はメモリに残り、次の書き込みか背景化・離脱時に書き直す。ページを閉じると失われる
- **保存の限界**: 保存は非同期。背景化の直後にプロセスが強制終了された場合、完了は保証できない
- **IME**: 変換中の文字は、確定するか、背景化・離脱・リポ切替で flush されるまで保存されない

### 左右ペインの同期

左右の両ペインでオフラインリーフを開いた場合、通常リーフと同じく `syncLeafEditors()` で入力を反対ペインのエディタへ反映する（`MarkdownEditor` は `content` prop の変化を追従しないため、明示的な反映が必要）。

### リポ切替（#325）

内容がどのリポのものかは `stores/offline-leaf-session.ts` が保持し、保存はそのリポの DB に向かう（`settings.repoName` はリポ切替の操作と同時に変わるので、保存先の判定に使わない）。

1. `rehydrateForRepo()` が `flushAllEditors()` で IME の未確定分を切替前のリポへ保存する
2. `detachOfflineLeaf()` でストアを空にし、開いているオフラインリーフを閉じて、利用不可にする
3. `attachOfflineLeaf()` で切替先を読み込む。レコードがなければ空（初期文言の表示）になる

利用不可の間は、オフラインリーフを開くこともバッジを変えることもできない（トースト `toast.offlineLeafUnavailable` を表示する）。読み込みに失敗した場合も利用不可のままにして切替先を上書きせず、次に開こうとした時に読み直す。

リポ未設定の状態で入力した内容はどこにも保存されない（コンソールにエラーを出す）。その内容は、レコードのないリポへ切り替えた場合はメモリに残り、次の編集でそのリポに保存される。レコードのあるリポへ切り替えた場合は、そのリポの内容に置き換わる。

## 行ダーティマーカーの除外

オフラインリーフは Push 対象外で比較基準がないため、エディタに[行単位ダーティマーカー](../ui/dirty-line-marker.md)を付けない（左右どちらのペインでも同じ。#324）。

## Pull中の編集保護除外

Pull中はガラス効果オーバーレイが表示されるが、Offlineリーフは除外される。`isOfflineLeaf(currentLeaf.id)`でチェック。

ガラス効果の表示と同時に、背面の `<main class="main-pane">` に `inert` 属性が付与され、エディタや Priority リーフのリンクなど背面要素が完全に操作不可になる（視覚的なオーバーレイだけでなく DOM レベルで遮断）。Offline リーフを開いている間はオーバーレイも `inert` も適用されず、通常通り編集できる。

**Push ハング時のガラス効果永続化対策（#204）**: スマホスリープ等で Push 中に
fetch が pending のまま戻らないと、本来 `finally` で `isPushing.value = false` に
戻るはずのフラグが立ったままになり、ガラス効果と `inert` が画面復帰後も残る
不具合があった。これに対して 2 重の対策を入れている:

1. `pushToGitHub` 内で `Promise.race([executePush, timeout(30s)])` により 30 秒で
   タイムアウト → finally に到達して `isPushing` 解除（[`../sync/push-pull.md`](../sync/push-pull.md)）
2. `visibilitychange` の visible 復帰時に `isPushing` がまだ残っているハング状態を
   検出して強制解除（[`../ui/pwa.md`](../ui/pwa.md) の Push ハング検出節）

## 検索機能

検索機能はオフラインリーフも対象に含む。

- **リーフ名検索**: 「Offline」で検索するとヒット
- **本文検索**: オフラインリーフの本文も検索対象
- **パス表示**: noteIdが空のため、パスは「Offline」のみ（ノート名なし）

### 実装

`searchResults`派生ストアで`offlineLeafStore`を監視し、`createOfflineLeaf()`でLeaf形式に変換して検索対象に追加。

## ファイル構成

| ファイル                                 | 内容                                               |
| ---------------------------------------- | -------------------------------------------------- |
| `src/lib/utils/offline.ts`               | 定数、ファクトリ関数、判定関数                     |
| `src/lib/stores/core-state.svelte.ts`    | offlineLeafStore（#300でstores.svelte.tsから分割） |
| `src/lib/data/offline-storage.ts`        | IndexedDB の読み書きと書き込み順の保証             |
| `src/lib/stores/offline-leaf-session.ts` | 内容と保存先リポの対応、リポ切替時の読み直し       |
