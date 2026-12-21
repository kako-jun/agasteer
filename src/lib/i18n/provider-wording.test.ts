/**
 * 文言の `{provider}` 差し込み（#379・#360 PR 7、設計書 gitlab-design.md §3.4・§4.7）
 *
 * 合格基準: 同期先が GitHub のとき、利用者に見える文字列は今までと 1 文字も変わらない。
 * 基準は、PR 6a マージ後の main（ee9753c）の ja.json・en.json を丸ごと写した
 * `__fixtures__/baseline-{ja,en}.json`。全キーを突き合わせる（差し込みのないキーは生の文字列が
 * 一致、差し込みのあるキーは `{provider}` を `GitHub` に置いた結果と、実際に `_` を通した結果が一致）。
 *
 * 文言を足す・変えたときは、この基準を黙って書き換えず、PR の本文と設計書 §4.7 に差を書く。
 * 基準から意図して変えたキーは `CHANGED_FROM_BASELINE` に理由つきで列挙する（#384 PR 12b・設計書 §4.14）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { get } from 'svelte/store'
import { locale, waitLocale } from 'svelte-i18n'
import baselineJa from './__fixtures__/baseline-ja.json'
import baselineEn from './__fixtures__/baseline-en.json'
import ja from './locales/ja.json'
import en from './locales/en.json'
import { _, initI18n } from './index'
import { providerDisplayName, setI18nProvider } from './provider-name'

type Json = { [k: string]: Json | string }
function flatten(obj: Json, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(obj)) {
    const p = prefix ? `${prefix}.${k}` : k
    if (typeof v === 'object') Object.assign(out, flatten(v, p))
    else out[p] = v
  }
  return out
}

const LOCALES = {
  ja: { now: flatten(ja as Json), base: flatten(baselineJa as Json) },
  en: { now: flatten(en as Json), base: flatten(baselineEn as Json) },
}

/** `{provider}` を差し込むキー（ja・en 共通）。この一覧が設計書 §4.7 の対象キー一覧 */
const PROVIDER_KEYS = [
  'settings.github.title',
  'settings.github.token',
  'settings.github.tokenHelp.title',
  'settings.github.tokenHelp.description',
  'media.errors.not_configured',
  'media.library.notConfigured',
  'modal.unsavedChangesOnStartup',
  'modal.mergeReason.rateLimited',
  // 直書きの英語（aria-label・title）を i18n キーにしたもの。基準の JSON には無い
  'header.pullIconLabel',
  'header.pushIconLabel',
  'settings.github.setupGuideTitle',
  'settings.github.openRepoTitle',
]

/** 基準の JSON に無いキー（直書きだった英語。今までと同じ英語を ja・en の両方に置く） */
const NEW_KEY_EXPECTED_GITHUB_OUTPUT: Record<string, string> = {
  'header.pullIconLabel': 'Pull from GitHub',
  'header.pushIconLabel': 'Push to GitHub',
  'settings.github.setupGuideTitle': 'How to setup GitHub',
  'settings.github.openRepoTitle': 'Open repository on GitHub',
}

/**
 * GitLab のときだけ使う新しいキー（#380・#383・#384。GitHub の画面には出ず、`{provider}` も持たない）。
 * `mediaHistoryNote*` は設定のメディアの項目の一言（設計書 E-1）。`github.protectedBranch`（保護ブランチ）・
 * `github.duplicatePath`（名前の置き換えでパスが重なる）は、GitLab の Push だけが返す失敗の文言（#384）。
 * `settings.gitlab.tokenPlaceholder` は同期先が GitLab のときのトークン欄の例（#384）
 */
const GITLAB_ONLY_NEW_KEYS = [
  'settings.gitlab.scopeMissing',
  'settings.gitlab.mediaHistoryNote',
  'settings.gitlab.mediaHistoryNoteNoSize',
  'settings.gitlab.tokenPlaceholder',
  'settings.gitlab.repoPlaceholder',
  'settings.gitlab.tokenNote',
  'settings.gitlab.tokenExpires',
  'settings.gitlab.invalidToken',
  'github.repoNotFoundOrNoAccess',
  'github.protectedBranch',
  'github.duplicatePath',
]

/**
 * 同期先に依らない新しいキー。理由つきで列挙する（ここに無いキーが増えたら下のテストが落ちる）
 */
const GENERAL_NEW_KEYS: Record<string, string> = {
  'loading.staleRechecking':
    '#316: 手動 Push の ref 追従遅れ再確認中の進行表示。同期先の名前を含まない中立な文言',
}

/**
 * 同期先が決まる前（URL 未入力・未認識）だけ出す、中立の新しいキー（#384・設計書 §3.3）。
 * GitHub の利用者にも、URL を入れる前は見える（設定の見出し「GitHub連携」の代わり、
 * 無効にしたトークン欄の下の「先にリポジトリの URL を入れてください」、Push/Pull のアイコンの読み上げ「Push」「Pull」）
 */
const NEUTRAL_NEW_KEYS = [
  'settings.sync.title',
  'settings.sync.enterUrlFirst',
  // 認識前の Push/Pull のアイコンの読み上げ（同期先名を付けない。§3.5。#384 PR 12b）
  'header.pullIconLabelNeutral',
  'header.pushIconLabelNeutral',
]

/**
 * 同期先に依らない新しいキー（#437）。`{provider}` を持たず、GitHub／GitLab のどちらの画面にも
 * 同じ文言が出る。直書きだった英語のキーと違い、ja・en それぞれに訳して置く。
 * `pager.*` はスマホのページャー（ペイン切り替えドット）の読み上げ
 */
const PROVIDER_INDEPENDENT_NEW_KEYS = ['pager.showLeftPane', 'pager.showRightPane']

/**
 * 基準（GitHub だけの時代の文言）から意図して変えたキー。理由つき（#384 PR 12b・設計書 §3.4・§4.14）。
 * GitHub の利用者にも変わって見える。ここに無いキーの文字列が基準と違えば下のテストが落ちる
 */
const CHANGED_FROM_BASELINE: Record<string, string> = {
  'settings.sync.unrecognizedUrl': 'URL の例を GitHub と GitLab の両方にした（§3.4）',
  'settings.sync.unsupportedHost': '対応する同期先に gitlab.com を足した（§3.4）',
  'settings.github.repoHelp.description': '「GitHub か GitLab」の併記（§3.4）',
  'github.invalidRepoName': 'URL の例を GitHub と GitLab の両方にした（§3.4）',
  'welcome.message1': 'オンボーディング。同期先が決まる前なので「GitHub か GitLab」（§3.4）',
  'guide.saveToGitHub': 'オンボーディング。同上（§3.4）',
}

/**
 * GitHub と GitLab の両方を名指す文言（同期先が決まる前でも出る案内・URL の例）。
 * 「GitHub」「github.com」と「GitLab」「gitlab.com」の両方を含むことを確かめる
 */
const BOTH_PROVIDERS_KEYS = Object.keys(CHANGED_FROM_BASELINE)

/**
 * 「GitHub」「github.com」を含み、GitLab を併記せず `{provider}` にもしないキー。理由つき。
 * ここにも `BOTH_PROVIDERS_KEYS` にも無い GitHub 入りの文言が増えたら下のテストが落ちる。
 */
const GITHUB_WORD_ALLOWED: Record<string, string> = {
  'settings.github.repoPlaceholder':
    'URL の例（設計書 §3.4: 認識前と GitHub は GitHub の例。GitLab は settings.gitlab.repoPlaceholder）',
}

const PLACEHOLDER = /\{(\w+)\}/g
const placeholders = (s: string) => [...s.matchAll(PLACEHOLDER)].map((m) => m[1]).sort()

describe.each(['ja', 'en'] as const)('文言の差し込み（%s）', (lang) => {
  const { now, base } = LOCALES[lang]

  it('基準にあるキーは 1 つも消えていない', () => {
    expect(Object.keys(base).filter((k) => !(k in now))).toEqual([])
  })

  it('増えたキーは、直書きだった英語の 4 キーと、GitLab 専用の固定文言と、認識前の中立の見出しと、理由つきで列挙した同期先に依らないキーだけ', () => {
    expect(
      Object.keys(now)
        .filter((k) => !(k in base))
        .sort()
    ).toEqual(
      [
        ...Object.keys(NEW_KEY_EXPECTED_GITHUB_OUTPUT),
        ...GITLAB_ONLY_NEW_KEYS,
        ...NEUTRAL_NEW_KEYS,
        ...Object.keys(GENERAL_NEW_KEYS),
        ...PROVIDER_INDEPENDENT_NEW_KEYS,
      ].sort()
    )
  })

  it('`{provider}` を含むキーは、対象一覧と一致する（漏れ・余りがない）', () => {
    const withProvider = Object.keys(now).filter((k) => placeholders(now[k]).includes('provider'))
    expect(withProvider.sort()).toEqual([...PROVIDER_KEYS].sort())
  })

  it('差し込みのないキーは、生の文字列が基準と 1 文字も違わない（意図して変えたキーを除く）', () => {
    const diffs = Object.keys(base)
      .filter((k) => !PROVIDER_KEYS.includes(k))
      .filter((k) => now[k] !== base[k])
    expect(diffs.sort()).toEqual(Object.keys(CHANGED_FROM_BASELINE).sort())
  })

  it('両方を名指す文言は、GitHub と GitLab の両方を含む', () => {
    for (const k of BOTH_PROVIDERS_KEYS) {
      expect(now[k], k).toMatch(/github/i)
      expect(now[k], k).toMatch(/gitlab/i)
    }
  })

  it('差し込みのあるキー: `{provider}` を GitHub に置くと基準と 1 文字も違わない', () => {
    const diffs: string[] = []
    for (const k of PROVIDER_KEYS) {
      if (k in NEW_KEY_EXPECTED_GITHUB_OUTPUT) {
        if (now[k].replaceAll('{provider}', 'GitHub') !== NEW_KEY_EXPECTED_GITHUB_OUTPUT[k]) {
          diffs.push(k)
        }
      } else if (now[k].replaceAll('{provider}', 'GitHub') !== base[k]) {
        diffs.push(k)
      }
    }
    expect(diffs).toEqual([])
  })

  it('`{provider}` 以外の差し込み記号は基準と同じ（取りこぼし・増殖がない）', () => {
    const diffs = Object.keys(base).filter((k) => {
      const nowOthers = placeholders(now[k]).filter((p) => p !== 'provider')
      return JSON.stringify(nowOthers) !== JSON.stringify(placeholders(base[k]))
    })
    expect(diffs).toEqual([])
  })

  it('「GitHub」を含む文言は、`{provider}` にしたか、理由つきの許可一覧にある', () => {
    const unexplained = Object.keys(now).filter(
      (k) =>
        /github/i.test(now[k]) && !(k in GITHUB_WORD_ALLOWED) && !BOTH_PROVIDERS_KEYS.includes(k)
    )
    // 差し込みにしたキーは置換後の文字列に GitHub を含まない（元の GitHub は {provider} になった）
    expect(unexplained).toEqual([])
    // 許可一覧に古い項目が残らない（文言を直したら一覧からも消す）
    expect(Object.keys(GITHUB_WORD_ALLOWED).filter((k) => !/github/i.test(now[k] ?? ''))).toEqual(
      []
    )
  })

  it('差し込み記号は語順を壊さない位置にある（前後の語と区切られている）', () => {
    // 日本語は助詞・「連携」の直前、英語は語の間。{provider} の直前に英数字が付いていない
    for (const k of PROVIDER_KEYS) {
      expect(now[k]).not.toMatch(/[A-Za-z0-9]\{provider\}/)
    }
  })
})

/** PR 12b で足したキー（設計書 §3.4・§4.14）。日英の両方にあり、差し込み記号の集合が同じこと */
const PR12B_NEW_KEYS = [
  'header.pullIconLabelNeutral',
  'header.pushIconLabelNeutral',
  'settings.gitlab.repoPlaceholder',
  'settings.gitlab.tokenNote',
  'settings.gitlab.tokenExpires',
  'settings.gitlab.invalidToken',
  'github.repoNotFoundOrNoAccess',
]

describe('PR 12b で足したキーは日英で揃う（#384）', () => {
  it.each(PR12B_NEW_KEYS)('%s が日英の両方にあり、空でない', (k) => {
    expect(LOCALES.ja.now[k], `ja ${k}`).toBeTruthy()
    expect(LOCALES.en.now[k], `en ${k}`).toBeTruthy()
  })

  it.each(PR12B_NEW_KEYS)('%s の差し込み記号の集合が日英で同じ', (k) => {
    expect(placeholders(LOCALES.ja.now[k])).toEqual(placeholders(LOCALES.en.now[k]))
  })

  it('有効期限のキーは成功の文言と日付の両方を差し込む（区切りは翻訳の側。§4.14 の直し 5）', () => {
    expect(placeholders(LOCALES.ja.now['settings.gitlab.tokenExpires'])).toEqual([
      'date',
      'message',
    ])
  })
})

describe('`_` を通した描画（実際の svelte-i18n）', () => {
  beforeAll(async () => {
    await initI18n('ja')
  })
  afterAll(() => {
    setI18nProvider(null)
  })

  it.each(['ja', 'en'] as const)(
    '%s: 同期先が GitHub（既定・認識前）のとき、全キーの出力が基準と同じ',
    async (lang) => {
      await locale.set(lang)
      await waitLocale(lang)
      setI18nProvider('github')
      const t = get(_)
      const { now, base } = LOCALES[lang]
      const diffs: string[] = []
      const compared = new Set<string>()
      for (const k of Object.keys(now)) {
        // 意図して変えたキーは今の文言（基準とは違う）で比べる
        const expected =
          NEW_KEY_EXPECTED_GITHUB_OUTPUT[k] ??
          (k in CHANGED_FROM_BASELINE ? now[k] : undefined) ??
          base[k] ??
          now[k]
        // 他の差し込み記号（{count} など）を持つキーは値を渡して描画する
        const others = placeholders(now[k]).filter((p) => p !== 'provider')
        const values = Object.fromEntries(others.map((p) => [p, `<${p}>`]))
        const rendered = t(k, { values })
        const expectedRendered = expected.replace(/\{(\w+)\}/g, (_m, p) =>
          p === 'provider' ? 'GitHub' : `<${p}>`
        )
        // ICU の記法（plural など）を含まないキーだけを文字列一致で比べる
        if (!/[{}]|plural|select/.test(expected.replace(/\{(\w+)\}/g, ''))) {
          compared.add(k)
          if (rendered !== expectedRendered) diffs.push(k)
        }
      }
      expect(diffs).toEqual([])
      // 比べずに飛ばしたキーがない（差し込みのキーは全部、描画した結果で比べた）
      expect(PROVIDER_KEYS.filter((k) => !compared.has(k))).toEqual([])
    }
  )

  it.each(['ja', 'en'] as const)(
    '%s: 同期先が GitLab のとき、差し込みキーは GitLab になり GitHub が残らない',
    async (lang) => {
      await locale.set(lang)
      await waitLocale(lang)
      setI18nProvider('gitlab')
      const t = get(_)
      for (const k of PROVIDER_KEYS) {
        const rendered = t(k)
        expect(rendered, k).toContain('GitLab')
        expect(rendered, k).not.toMatch(/GitHub/)
        expect(rendered, k).not.toContain('{provider}')
      }
    }
  )

  it('呼び出し側が provider を渡さなくても差し込まれる（渡し忘れの余地がない）', async () => {
    await locale.set('en')
    await waitLocale('en')
    setI18nProvider('github')
    expect(get(_)('settings.github.title')).toBe('GitHub Integration')
    setI18nProvider('gitlab')
    expect(get(_)('settings.github.title')).toBe('GitLab Integration')
  })

  it('同期先が変わると購読中の翻訳関数が更新される（画面の再描画に使われる）', async () => {
    await locale.set('ja')
    await waitLocale('ja')
    setI18nProvider('github')
    const seen: string[] = []
    const unsub = _.subscribe((t) => seen.push(t('settings.github.title')))
    setI18nProvider('gitlab')
    setI18nProvider(null)
    unsub()
    expect(seen).toEqual(['GitHub連携', 'GitLab連携', 'GitHub連携'])
  })

  it('表示名: 認識前（null）は GitHub のまま', () => {
    expect(providerDisplayName(null)).toBe('GitHub')
    expect(providerDisplayName('github')).toBe('GitHub')
    expect(providerDisplayName('gitlab')).toBe('GitLab')
  })

  it('id をオブジェクトで渡す形でも provider が入る', async () => {
    await locale.set('en')
    await waitLocale('en')
    setI18nProvider('gitlab')
    expect(get(_)({ id: 'settings.github.token' })).toBe('GitLab Token')
    setI18nProvider(null)
  })
})
