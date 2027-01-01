# Agasteer

[English](README.md)

<p>
  <img src="https://img.shields.io/badge/Made%20with-Svelte-FF3E00?logo=svelte" alt="Made with Svelte" align="middle">
  <img src="https://img.shields.io/badge/Build-Vite-646CFF?logo=vite" alt="Build with Vite" align="middle">
  <img src="https://img.shields.io/badge/Editor-CodeMirror-D30707" alt="CodeMirror" align="middle">
</p>

[![CI](https://github.com/kako-jun/agasteer/actions/workflows/ci.yml/badge.svg)](https://github.com/kako-jun/agasteer/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

<p>
  <a href="https://nostalgic.llll-ll.com"><img src="https://api.nostalgic.llll-ll.com/visit?action=increment&id=github-9c301a68&format=image&theme=github" alt="Visitors" align="middle"></a>
  <a href="https://nostalgic.llll-ll.com/yokoso"><img src="https://api.nostalgic.llll-ll.com/yokoso?action=get&id=github-9c301a68&format=image" alt="Welcome" align="middle"></a>
</p>

<p>
  <a href="https://idle-agent-hub.llll-ll.com/"><img src="https://idle-agent-hub.llll-ll.com/badge/silver.webp" width="160" alt="PRs welcome! (idle-agent-hub)"></a>
</p>

<p align="center">
  <picture>
    <source srcset="./public/assets/app-icon.webp" type="image/webp">
    <img src="./public/assets/app-icon.png" alt="Agasteer" width="128">
  </picture>
</p>

<p align="center">
  <strong>The Simplest Markdown App with GitHub / GitLab™ Sync</strong><br>
  <em>GitHub・GitLabと直接つながる、最もシンプルなMarkdownノートアプリ</em>
</p>

<p align="center">
  <sub><b>Agasteer</b> [æɡəstíːr] — アガスティーア</sub>
</p>

<p align="center">
  <a href="https://agasteer.llll-ll.com"><strong>▶ 今すぐ試す → agasteer.llll-ll.com</strong></a>
</p>

<p align="center">
  <sub>インストール不要・ブラウザで開くだけ（GitHubかGitLabのアカウントが必要です）</sub>
</p>

<p align="center">
  <sub>GITLAB is a trademark of GitLab Inc. in the United States and other countries and regions.</sub>
</p>

<!-- TODO: デモGIF（5-10秒、2ペイン表示とPush/Pullの様子） -->
<p align="center">
  <img src="./docs/assets/demo.gif" alt="Agasteer Demo" width="600">
</p>

## 特長

| 機能                        | 説明                                                  |
| --------------------------- | ----------------------------------------------------- |
| **コンフリクトしない**      | 起動時に必ずPull、リモートのGitリポジトリが唯一の真実 |
| **GitHub / GitLab直接同期** | 中間サーバーなし、あなたのリポジトリに直接保存        |
| **スマホ・PC両対応**        | PCはVimモードで高速編集、スマホはタッチで快適         |
| **かわいくできる**          | テーマ、罫線モード、カスタムフォント、背景画像        |

→ 詳細は[ユーザーガイド](./docs/user-guide/ja/index.md)へ

## はじめかた

めんどうなのは、最初のトークン取得だけ。  
むしろ「いつかGitHubかGitLabのアカウントを作ろう」と思っていた方は、これをきっかけにどうぞ。

AI時代は、子どもも大人もおねーさんもGitHubかGitLabを持っておくと楽しいです。

→ [クイックスタート](./docs/user-guide/ja/quick-start.md)

## 設計思想 - なぜシンプルにこだわるのか

### 今まではコンフリクトとの戦い

作者は有名ノートアプリたちでコンフリクトに悩まされ続けました。  
ある日とうとうキレて、「理論上コンフリクトしようがないアプリ」を自作しようと決断。  
Agasteerで、データ消失の不安から解放されましょう。

- **起動時に必ずPull** - 古いローカルデータで作業を始めない
- **リモートのGitリポジトリが唯一の真実** - 迷ったらPullすればいい

### Markdownはこれから「資産」になる

AIがファイルを読み書きする時代。便利さのために自由を売り渡さない。  
買い物メモも、AIへのプロンプトも、見たい映画リストも。Agasteerで書きためましょう。

- **標準Markdown** - リモートのGitリポジトリ上で直接編集、そのまま各AIサービスの入力に使える快適さを知って
- **ただの.mdファイル** - VSCodeで開ける、差分や歴史を見られる、10年後も使える

### 軽量・高速・透明

中間サーバーなし。広告なし。ブラウザからリモートのGitリポジトリのAPIに直接通信。  
Agasteerで、シンプルで透明なノート体験を始めましょう。

- **オープンソース** - [コードを確認](https://github.com/kako-jun/agasteer)できます
- **セルフホスト可能** - 自分のサーバーでホストもできます（[CONTRIBUTING.md](./CONTRIBUTING.md)）

## Agasteerの特徴

- **GitHub / GitLab直接同期** - 中間サーバーなし、あなたのリポジトリに直接保存
- **標準Markdown** - 独自形式なし、VSCodeでもAIでも開ける
- **インストール不要** - ブラウザで開くだけ、PWAでホーム画面にも追加可能
- **完全無料** - 機能制限なし、GitHub・GitLabの無料プランで十分
- **インポート対応** - 他サービスからの移行機能を順次追加中

> **なぜ比較表がないのか**: 「リモートのGitリポジトリに直接保存するブラウザ完結型ノートアプリ」という発想の競合が存在しないため、比較する意味がありません。  
> ユーザーのデータを預かることで収益を得るビジネスモデルとは、目指す方向が異なります。

### ほかにもこんな独自性

- **Vimモード！** - 作者がキーボードのみで最速メモするために実装。`hjkl`で駆けめぐれ！
- **罫線モード！** - 現実のノートそっくりな見た目に。なんでみんなこの機能をつけないの！？
- **日本的なかわいいテーマ！** - フォントも背景画像もカスタム可能。作者は青いウィンドウのレトロRPG風にしてます！

## ドキュメント

### ユーザー向け

→ **[ユーザーガイド](./docs/user-guide/ja/index.md)** - 初期設定、基本操作、応用機能、カスタマイズ

### 開発者向け

→ **[開発者向けドキュメント](./docs/development/index.md)** - アーキテクチャ、データモデル、開発ガイド

## コントリビューション

Issue と Pull Request を歓迎します。コントリビューションは MIT ライセンスで提供されます。 詳しくは [CONTRIBUTING.md](./CONTRIBUTING.md) をご覧ください。

## 作者

kako-jun — <https://llll-ll.com> / <https://github.com/kako-jun>

○bsi○ianの3連続コンフリクトで、自作の波動に目覚めた

## ライセンス

[MIT](LICENSE)

サードパーティの素材（コード・フォント・画像・データ）は、それぞれのライセンスに従います。
