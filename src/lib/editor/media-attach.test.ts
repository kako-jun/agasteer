/**
 * エディタ添付ロジックのテスト（#243）
 *
 * - ファイル取り出し・記法組み立て・paste/drop ハンドラは DOM 実体に依存しない
 *   構造的な形で受けるため、フェイクオブジェクトで node 環境のまま検証する
 * - attachMediaFiles は uploadMedia / optimizeImageFile をモックし、
 *   挿入・通知の編成（成功/失敗/オフライン分岐・複数ファイルの改行区切り）を検証する
 */

import { describe, expect, it, vi, beforeEach } from 'vitest'

const uploadMediaMock = vi.hoisted(() => vi.fn())
const isMediaConfiguredMock = vi.hoisted(() => vi.fn())
const optimizeImageFileMock = vi.hoisted(() => vi.fn())

vi.mock('../api/media', () => ({
  uploadMedia: uploadMediaMock,
  isMediaConfigured: isMediaConfiguredMock,
}))
vi.mock('../utils/image-optimize', () => ({
  optimizeImageFile: optimizeImageFileMock,
}))

const {
  extractDataTransferFiles,
  isImageFileName,
  sanitizeMediaLabel,
  buildMediaMarkdown,
  createMediaDomHandlers,
  attachMediaFiles,
  MEDIA_FILE_ACCEPT,
} = await import('./media-attach')

import type { Settings } from '../types'
// insert-phase はモックしない（attachMediaFiles が実物の in-flight 登録を行うことを検証する）
import { waitForPendingMediaInserts } from '../api/media/insert-phase'
// 型のみの import はモックに影響しない（実行時には消える）
import type { MediaErrorKind } from '../api/media'
// validation はモックせず実物を使う（attachMediaFiles の事前検証と同じ判定）
import { MAX_MEDIA_SIZE_BYTES } from '../api/media/validation'
import ja from '../i18n/locales/ja.json'
import en from '../i18n/locales/en.json'

const settings = { token: 't', repoName: 'owner/repo' } as Settings

function makeFile(name: string, content = 'data'): File {
  return new File([content], name, { type: 'application/octet-stream' })
}

/** 解決/棄却を外部から制御できる Promise（背景 uploadDone のタイミング観測用） */
function defer<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** マイクロタスク＋直近のマクロタスクを流しきる（insert が背景待ちの前に走ることの観測用） */
function flushTasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

beforeEach(() => {
  uploadMediaMock.mockReset()
  optimizeImageFileMock.mockReset()
  optimizeImageFileMock.mockImplementation(async (file: File) => file)
  isMediaConfiguredMock.mockReset()
  isMediaConfiguredMock.mockReturnValue(true)
})

describe('extractDataTransferFiles', () => {
  it('files からファイルを取り出す', () => {
    const a = makeFile('a.png')
    const data = { files: [a], items: [] } as unknown as DataTransfer
    expect(extractDataTransferFiles(data)).toEqual([a])
  })

  it('files が空なら items の kind=file から取り出す', () => {
    const a = makeFile('a.png')
    const data = {
      files: [],
      items: [
        { kind: 'string', getAsFile: () => null },
        { kind: 'file', getAsFile: () => a },
      ],
    } as unknown as DataTransfer
    expect(extractDataTransferFiles(data)).toEqual([a])
  })

  it('テキストのみ・null は空配列', () => {
    expect(extractDataTransferFiles(null)).toEqual([])
    const textOnly = {
      files: [],
      items: [{ kind: 'string', getAsFile: () => null }],
    } as unknown as DataTransfer
    expect(extractDataTransferFiles(textOnly)).toEqual([])
  })

  it('items の kind=file でも getAsFile() が null ならスキップする', () => {
    const a = makeFile('a.png')
    const data = {
      files: [],
      items: [
        { kind: 'file', getAsFile: () => null },
        { kind: 'file', getAsFile: () => a },
      ],
    } as unknown as DataTransfer
    expect(extractDataTransferFiles(data)).toEqual([a])
  })
})

describe('挿入記法（buildMediaMarkdown）', () => {
  it('画像は ![name](url)', () => {
    expect(buildMediaMarkdown('shot.png', 'https://example.com/shot.png')).toBe(
      '![shot.png](https://example.com/shot.png)'
    )
    expect(isImageFileName('anim.gif')).toBe(true)
    expect(isImageFileName('vector.svg')).toBe(true)
  })

  it('動画/音声/zip は [name](url)', () => {
    expect(buildMediaMarkdown('movie.mp4', 'https://example.com/movie.mp4')).toBe(
      '[movie.mp4](https://example.com/movie.mp4)'
    )
    expect(isImageFileName('archive.zip')).toBe(false)
  })

  it('ラベルの [ ] と改行をサニタイズする', () => {
    expect(sanitizeMediaLabel('a[1]b\nc.png')).toBe('a1b c.png')
    expect(sanitizeMediaLabel('[]')).toBe('file')
  })

  it('空文字・空白のみのファイル名は fallback ラベル file になる', () => {
    expect(sanitizeMediaLabel('')).toBe('file')
    expect(sanitizeMediaLabel('   ')).toBe('file')
  })

  it('日本語ファイル名はラベルにそのまま残る', () => {
    expect(sanitizeMediaLabel('スクリーンショット 2026-07-09.png')).toBe(
      'スクリーンショット 2026-07-09.png'
    )
    expect(buildMediaMarkdown('写真.png', 'https://example.com/x.png')).toBe(
      '![写真.png](https://example.com/x.png)'
    )
  })
})

describe('MEDIA_FILE_ACCEPT', () => {
  it('形式ホワイトリスト由来の拡張子リストになる', () => {
    expect(MEDIA_FILE_ACCEPT).toContain('.png')
    expect(MEDIA_FILE_ACCEPT).toContain('.zip')
    expect(MEDIA_FILE_ACCEPT).not.toContain('.exe')
  })
})

describe('createMediaDomHandlers', () => {
  const view = { posAtCoords: vi.fn().mockReturnValue(42) }

  it('paste: ファイルがあれば preventDefault して onFiles(files, null)', () => {
    const onFiles = vi.fn()
    const handlers = createMediaDomHandlers(onFiles)
    const file = makeFile('a.png')
    const preventDefault = vi.fn()
    const event = {
      clipboardData: { files: [file], items: [] },
      preventDefault,
    } as unknown as ClipboardEvent
    expect(handlers.paste(event)).toBe(true)
    expect(preventDefault).toHaveBeenCalled()
    expect(onFiles).toHaveBeenCalledWith([file], null)
  })

  it('paste: ファイルとテキストが混在する場合はファイルを優先しテキストは破棄する', () => {
    const onFiles = vi.fn()
    const handlers = createMediaDomHandlers(onFiles)
    const file = makeFile('a.png')
    const event = {
      clipboardData: {
        files: [file],
        items: [{ kind: 'string', getAsFile: () => null }],
      },
      preventDefault: vi.fn(),
    } as unknown as ClipboardEvent
    expect(handlers.paste(event)).toBe(true)
    expect(onFiles).toHaveBeenCalledWith([file], null)
  })

  it('paste: テキストのみなら false（CodeMirror 既定処理に委ねる）', () => {
    const onFiles = vi.fn()
    const handlers = createMediaDomHandlers(onFiles)
    const event = {
      clipboardData: { files: [], items: [{ kind: 'string', getAsFile: () => null }] },
      preventDefault: vi.fn(),
    } as unknown as ClipboardEvent
    expect(handlers.paste(event)).toBe(false)
    expect(onFiles).not.toHaveBeenCalled()
  })

  it('drop: ファイルがあれば drop 位置を解決して onFiles(files, pos)', () => {
    const onFiles = vi.fn()
    const handlers = createMediaDomHandlers(onFiles)
    const file = makeFile('a.mp4')
    const event = {
      dataTransfer: { files: [file], items: [] },
      clientX: 10,
      clientY: 20,
      preventDefault: vi.fn(),
    } as unknown as DragEvent
    expect(handlers.drop(event, view)).toBe(true)
    expect(view.posAtCoords).toHaveBeenCalledWith({ x: 10, y: 20 })
    expect(onFiles).toHaveBeenCalledWith([file], 42)
  })

  it('drop: posAtCoords が位置を解決できない場合は onFiles(files, null)', () => {
    const onFiles = vi.fn()
    const handlers = createMediaDomHandlers(onFiles)
    const nullView = { posAtCoords: vi.fn().mockReturnValue(null) }
    const file = makeFile('a.png')
    const event = {
      dataTransfer: { files: [file], items: [] },
      clientX: 10,
      clientY: 20,
      preventDefault: vi.fn(),
    } as unknown as DragEvent
    expect(handlers.drop(event, nullView)).toBe(true)
    expect(onFiles).toHaveBeenCalledWith([file], null)
  })

  it('drop: ファイルなしなら false', () => {
    const onFiles = vi.fn()
    const handlers = createMediaDomHandlers(onFiles)
    const event = {
      dataTransfer: { files: [], items: [] },
      preventDefault: vi.fn(),
    } as unknown as DragEvent
    expect(handlers.drop(event, view)).toBe(false)
    expect(onFiles).not.toHaveBeenCalled()
  })
})

describe('attachMediaFiles', () => {
  it('成功時: 最適化 → uploadMedia → 記法挿入 → uploaded 通知', async () => {
    const optimized = makeFile('shot.webp')
    optimizeImageFileMock.mockResolvedValue(optimized)
    uploadMediaMock.mockResolvedValue({
      ok: true,
      url: 'https://example.com/x.webp',
      uploadDone: Promise.resolve(true),
    })
    const insert = vi.fn()
    const notices: unknown[] = []
    await attachMediaFiles([makeFile('shot.png')], {
      settings,
      optimizeImages: true,
      insert,
      notify: (n) => notices.push(n),
    })
    expect(optimizeImageFileMock).toHaveBeenCalledOnce()
    expect(uploadMediaMock).toHaveBeenCalledWith(optimized, settings)
    expect(insert).toHaveBeenCalledWith('![shot.webp](https://example.com/x.webp)')
    // uploading は enqueue 直後（同期）、uploaded は背景 uploadDone 解決後
    expect(notices).toEqual([
      { kind: 'uploading', name: 'shot.png' },
      { kind: 'uploaded', name: 'shot.webp' },
    ])
  })

  it('最適化 OFF なら optimizeImageFile を通さない', async () => {
    uploadMediaMock.mockResolvedValue({
      ok: true,
      url: 'https://example.com/x.png',
      uploadDone: Promise.resolve(true),
    })
    await attachMediaFiles([makeFile('shot.png')], {
      settings,
      optimizeImages: false,
      insert: vi.fn(),
      notify: vi.fn(),
    })
    expect(optimizeImageFileMock).not.toHaveBeenCalled()
  })

  it('空配列なら insert / notify / uploadMedia を一切呼ばない', async () => {
    const insert = vi.fn()
    const notify = vi.fn()
    await attachMediaFiles([], { settings, optimizeImages: true, insert, notify })
    expect(uploadMediaMock).not.toHaveBeenCalled()
    expect(insert).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it('未設定（not_configured）: 複数ファイルでも error 通知は 1 回だけで打ち切る', async () => {
    isMediaConfiguredMock.mockReturnValue(false)
    const insert = vi.fn()
    const notices: any[] = []
    await attachMediaFiles([makeFile('a.png'), makeFile('b.png'), makeFile('c.png')], {
      settings,
      optimizeImages: true,
      insert,
      notify: (n) => notices.push(n),
    })
    expect(notices).toEqual([{ kind: 'error', errorKind: 'not_configured', name: 'a.png' }])
    expect(uploadMediaMock).not.toHaveBeenCalled()
    expect(optimizeImageFileMock).not.toHaveBeenCalled()
    expect(insert).not.toHaveBeenCalled()
  })

  it('uploadMedia が失敗しても error 通知の name は最適化後名でなく原本名', async () => {
    optimizeImageFileMock.mockResolvedValue(makeFile('shot.webp'))
    // 分離後 uploadMedia が同期で返す実在の失敗は storage_failed（File 読み取り・IDB 書き込み）。
    // リポ確認は背景 uploadPendingItem に移ったため uploadMedia は repo_unavailable を返さない
    uploadMediaMock.mockResolvedValue({ ok: false, errorKind: 'storage_failed' })
    const notices: any[] = []
    await attachMediaFiles([makeFile('shot.png')], {
      settings,
      optimizeImages: true,
      insert: vi.fn(),
      notify: (n) => notices.push(n),
    })
    // uploading は事前検証通過時点で原本名で出る。error も最適化後リネーム（shot.webp）でなく原本名
    expect(notices).toEqual([
      { kind: 'uploading', name: 'shot.png' },
      { kind: 'error', errorKind: 'storage_failed', name: 'shot.png' },
    ])
  })

  it('uploadMedia が file_unreadable を返したら error 通知する（#354）', async () => {
    uploadMediaMock.mockResolvedValue({ ok: false, errorKind: 'file_unreadable' })
    const notices: any[] = []
    await attachMediaFiles([makeFile('drop.png')], {
      settings,
      optimizeImages: false,
      insert: vi.fn(),
      notify: (n) => notices.push(n),
    })
    expect(notices).toContainEqual({
      kind: 'error',
      errorKind: 'file_unreadable',
      name: 'drop.png',
    })
  })

  it('検証エラー: 挿入せず error 通知して次のファイルに進む', async () => {
    uploadMediaMock
      .mockResolvedValueOnce({ ok: false, errorKind: 'size_exceeded' })
      .mockResolvedValueOnce({
        ok: true,
        url: 'https://example.com/b.zip',
        uploadDone: Promise.resolve(true),
      })
    const insert = vi.fn()
    const notices: any[] = []
    await attachMediaFiles([makeFile('big.zip'), makeFile('b.zip')], {
      settings,
      optimizeImages: true,
      insert,
      notify: (n) => notices.push(n),
    })
    expect(insert).toHaveBeenCalledTimes(1)
    expect(notices).toContainEqual({ kind: 'error', errorKind: 'size_exceeded', name: 'big.zip' })
  })

  it('複数ファイルは成功分だけを改行区切りでまとめて 1 回挿入する', async () => {
    uploadMediaMock
      .mockResolvedValueOnce({
        ok: true,
        url: 'https://example.com/a.png',
        uploadDone: Promise.resolve(true),
      })
      .mockResolvedValueOnce({
        ok: true,
        url: 'https://example.com/b.png',
        uploadDone: Promise.resolve(true),
      })
    const inserted: string[] = []
    await attachMediaFiles([makeFile('a.png'), makeFile('b.png')], {
      settings,
      optimizeImages: false,
      insert: (text) => inserted.push(text),
      notify: vi.fn(),
    })
    expect(inserted).toEqual([
      '![a.png](https://example.com/a.png)\n![b.png](https://example.com/b.png)',
    ])
  })

  it('末尾ファイルが失敗しても挿入テキストにぶら下がり改行が残らない', async () => {
    uploadMediaMock
      .mockResolvedValueOnce({
        ok: true,
        url: 'https://example.com/a.png',
        uploadDone: Promise.resolve(true),
      })
      .mockResolvedValueOnce({ ok: false, errorKind: 'size_exceeded' })
    const inserted: string[] = []
    await attachMediaFiles([makeFile('a.png'), makeFile('big.zip')], {
      settings,
      optimizeImages: false,
      insert: (text) => inserted.push(text),
      notify: vi.fn(),
    })
    expect(inserted).toEqual(['![a.png](https://example.com/a.png)'])
  })

  it('中間ファイルが失敗しても成功分（1・3番目）が 1 つの改行で繋がる', async () => {
    // b.exe は事前検証（形式外）で弾かれるため uploadMedia には a・c の 2 回だけ届く
    uploadMediaMock
      .mockResolvedValueOnce({
        ok: true,
        url: 'https://example.com/a.png',
        uploadDone: Promise.resolve(true),
      })
      .mockResolvedValueOnce({
        ok: true,
        url: 'https://example.com/c.png',
        uploadDone: Promise.resolve(true),
      })
    const inserted: string[] = []
    await attachMediaFiles([makeFile('a.png'), makeFile('b.exe'), makeFile('c.png')], {
      settings,
      optimizeImages: false,
      insert: (text) => inserted.push(text),
      notify: vi.fn(),
    })
    expect(uploadMediaMock).toHaveBeenCalledTimes(2)
    expect(inserted).toEqual([
      '![a.png](https://example.com/a.png)\n![c.png](https://example.com/c.png)',
    ])
  })

  it('形式外・100MB超は「アップロード中」通知を出さず error 通知のみ（事前検証）', async () => {
    // 100MB超の実バッファは作らず、name/size だけの File 形で事前検証経路を通す
    const huge = { name: 'huge.zip', size: MAX_MEDIA_SIZE_BYTES + 1 } as File
    const insert = vi.fn()
    const notices: any[] = []
    await attachMediaFiles([makeFile('bad.exe'), huge], {
      settings,
      optimizeImages: true,
      insert,
      notify: (n) => notices.push(n),
    })
    expect(notices).toEqual([
      { kind: 'error', errorKind: 'format_not_allowed', name: 'bad.exe' },
      { kind: 'error', errorKind: 'size_exceeded', name: 'huge.zip' },
    ])
    expect(uploadMediaMock).not.toHaveBeenCalled()
    expect(optimizeImageFileMock).not.toHaveBeenCalled()
    expect(insert).not.toHaveBeenCalled()
  })

  it('3ファイル（成功/uploadMedia失敗/成功）: 事前検証通過は全て uploading を出し、各終端は自分の uploading の後に出る', async () => {
    uploadMediaMock
      .mockResolvedValueOnce({
        ok: true,
        url: 'https://example.com/a.png',
        uploadDone: Promise.resolve(true),
      })
      // b.zip は事前検証は通る（小サイズ）が uploadMedia 段で失敗する
      .mockResolvedValueOnce({ ok: false, errorKind: 'size_exceeded' })
      .mockResolvedValueOnce({
        ok: true,
        url: 'https://example.com/c.png',
        uploadDone: Promise.resolve(true),
      })
    const notices: any[] = []
    await attachMediaFiles([makeFile('a.png'), makeFile('b.zip'), makeFile('c.png')], {
      settings,
      optimizeImages: false,
      insert: vi.fn(),
      notify: (n) => notices.push(n),
    })
    // 事前検証を通った 3 ファイルはすべて uploading を出す（最適化中の無反応を避けるため事前に出す）
    expect(notices.filter((n) => n.kind === 'uploading').map((n) => n.name)).toEqual([
      'a.png',
      'b.zip',
      'c.png',
    ])
    // uploadMedia 失敗の b.zip は error（uploaded は出ない）、成功の a/c は背景 uploadDone で uploaded
    expect(notices.filter((n) => n.kind === 'uploaded').map((n) => n.name)).toEqual([
      'a.png',
      'c.png',
    ])
    expect(notices).toContainEqual({ kind: 'error', errorKind: 'size_exceeded', name: 'b.zip' })
    // 各ファイルの終端（uploaded / error）は必ず自分の uploading の後に出る
    const at = (kind: string, name: string) =>
      notices.findIndex((n) => n.kind === kind && n.name === name)
    for (const name of ['a.png', 'c.png']) {
      expect(at('uploaded', name)).toBeGreaterThan(at('uploading', name))
    }
    expect(at('error', 'b.zip')).toBeGreaterThan(at('uploading', 'b.zip'))
  })

  it('未アップロード（uploadDone: false）: navigator 未定義なら queuedRetry 通知（オフライン扱いにしない）', async () => {
    // Node 21+ はグローバル navigator を持つ（onLine は undefined）ため、
    // 「navigator 未定義」の分岐は明示的に undefined へスタブして再現する
    vi.stubGlobal('navigator', undefined)
    try {
      uploadMediaMock.mockResolvedValue({
        ok: true,
        url: 'https://example.com/a.png',
        uploadDone: Promise.resolve(false),
      })
      const notices: any[] = []
      await attachMediaFiles([makeFile('a.png')], {
        settings,
        optimizeImages: false,
        insert: vi.fn(),
        notify: (n) => notices.push(n),
      })
      expect(notices[1]).toEqual({ kind: 'queuedRetry', name: 'a.png' })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('未アップロード（uploadDone: false）: オンラインなら queuedRetry 通知', async () => {
    // node 環境には navigator がない（= オフライン分岐に入らない）ためスタブする
    vi.stubGlobal('navigator', { onLine: true })
    try {
      uploadMediaMock.mockResolvedValue({
        ok: true,
        url: 'https://example.com/a.png',
        uploadDone: Promise.resolve(false),
      })
      const notices: any[] = []
      await attachMediaFiles([makeFile('a.png')], {
        settings,
        optimizeImages: false,
        insert: vi.fn(),
        notify: (n) => notices.push(n),
      })
      expect(notices[1]).toEqual({ kind: 'queuedRetry', name: 'a.png' })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('未アップロード（uploadDone: false）: オフラインなら queuedOffline 通知（挿入は完了する）', async () => {
    vi.stubGlobal('navigator', { onLine: false })
    try {
      uploadMediaMock.mockResolvedValue({
        ok: true,
        url: 'https://example.com/a.png',
        uploadDone: Promise.resolve(false),
      })
      const insert = vi.fn()
      const notices: any[] = []
      await attachMediaFiles([makeFile('a.png')], {
        settings,
        optimizeImages: false,
        insert,
        notify: (n) => notices.push(n),
      })
      expect(insert).toHaveBeenCalledWith('![a.png](https://example.com/a.png)')
      expect(notices[1]).toEqual({ kind: 'queuedOffline', name: 'a.png' })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('uploadDone が reject しても破綻しない: throw せず insert し queuedRetry 通知（unhandledRejection・console 汚染なし）', async () => {
    // uploadPendingItem は現状 never-reject だが、その不変条件に依存しない防御（.catch）を守る。
    // reject はキューに残る＝online 復帰で回収されるため queuedRetry が正しい意味
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const d = defer<boolean>()
      uploadMediaMock.mockResolvedValue({
        ok: true,
        url: 'https://example.com/a.png',
        uploadDone: d.promise,
      })
      const insert = vi.fn()
      const notices: any[] = []
      const done = attachMediaFiles([makeFile('a.png')], {
        settings,
        optimizeImages: false,
        insert,
        notify: (n) => notices.push(n),
      })
      // 挿入は背景 uploadDone 待ちの前に済んでいる
      await flushTasks()
      expect(insert).toHaveBeenCalledWith('![a.png](https://example.com/a.png)')

      // .then().catch() は既に wired 済みの状態で reject する
      d.reject(new Error('background upload crashed'))
      await expect(done).resolves.toBeUndefined() // throw しない
      await flushTasks()

      expect(notices).toEqual([
        { kind: 'uploading', name: 'a.png' },
        { kind: 'queuedRetry', name: 'a.png' },
      ])
      expect(unhandled).toHaveLength(0)
      expect(errorSpy).not.toHaveBeenCalled()
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', onUnhandled)
      errorSpy.mockRestore()
      warnSpy.mockRestore()
    }
  })

  it('insert は uploadDone 解決の前に走る（挿入がネットワーク待ちの前である直接証明）', async () => {
    const d = defer<boolean>()
    uploadMediaMock.mockResolvedValue({
      ok: true,
      url: 'https://example.com/a.png',
      uploadDone: d.promise,
    })
    const insert = vi.fn()
    const notices: any[] = []
    const done = attachMediaFiles([makeFile('a.png')], {
      settings,
      optimizeImages: false,
      insert,
      notify: (n) => notices.push(n),
    })
    await flushTasks()

    // 挿入は済み・終端トーストはまだ（uploading のみ）＝挿入は uploadDone 待ちの前
    expect(insert).toHaveBeenCalledWith('![a.png](https://example.com/a.png)')
    expect(notices).toEqual([{ kind: 'uploading', name: 'a.png' }])

    // uploadDone 解決で初めて終端トーストが出る
    d.resolve(true)
    await done
    expect(notices).toEqual([
      { kind: 'uploading', name: 'a.png' },
      { kind: 'uploaded', name: 'a.png' },
    ])
  })

  it('複数ファイルの終端トーストは uploadDone の解決順に出る（d2 を先に解決 → uploaded b が先）', async () => {
    const d1 = defer<boolean>()
    const d2 = defer<boolean>()
    uploadMediaMock
      .mockResolvedValueOnce({ ok: true, url: 'https://example.com/a.png', uploadDone: d1.promise })
      .mockResolvedValueOnce({ ok: true, url: 'https://example.com/b.png', uploadDone: d2.promise })
    const insert = vi.fn()
    const notices: any[] = []
    const done = attachMediaFiles([makeFile('a.png'), makeFile('b.png')], {
      settings,
      optimizeImages: false,
      insert,
      notify: (n) => notices.push(n),
    })
    await flushTasks()

    // 挿入は 1 回（成功分を改行 join）・終端トーストはまだ出ていない
    expect(insert).toHaveBeenCalledTimes(1)
    expect(notices).toEqual([
      { kind: 'uploading', name: 'a.png' },
      { kind: 'uploading', name: 'b.png' },
    ])

    // b を先に解決 → uploaded b が uploaded a より先に出る（解決順に従う）
    d2.resolve(true)
    await flushTasks()
    d1.resolve(true)
    await done

    const uploaded = notices.filter((n) => n.kind === 'uploaded').map((n) => n.name)
    expect(uploaded).toEqual(['b.png', 'a.png'])
  })

  it('挿入フェーズ追跡（#254）: 挿入が終わるまで waitForPendingMediaInserts は解決せず、背景アップロードは待たない', async () => {
    // 最適化を deferred にして「挿入前のローカル処理中」を再現する
    const optimize = defer<File>()
    optimizeImageFileMock.mockReturnValue(optimize.promise)
    const uploadDone = defer<boolean>()
    uploadMediaMock.mockResolvedValue({
      ok: true,
      url: 'https://example.com/x.webp',
      uploadDone: uploadDone.promise,
    })
    const insert = vi.fn()
    const done = attachMediaFiles([makeFile('shot.png')], {
      settings,
      optimizeImages: true,
      insert,
      notify: vi.fn(),
    })

    let waitSettled = false
    waitForPendingMediaInserts().then(() => {
      waitSettled = true
    })
    await flushTasks()
    // 最適化中（＝挿入前）は Push preflight の待ちが解けない
    expect(insert).not.toHaveBeenCalled()
    expect(waitSettled).toBe(false)

    // 最適化完了 → enqueue → 挿入でフェーズ終了。背景 uploadDone は未解決のまま
    optimize.resolve(makeFile('shot.webp'))
    await flushTasks()
    expect(insert).toHaveBeenCalledWith('![shot.webp](https://example.com/x.webp)')
    expect(waitSettled).toBe(true)

    uploadDone.resolve(true)
    await done
  })

  it('挿入フェーズ追跡（#254）: uploadMedia が throw してもフェーズが開きっぱなしにならない', async () => {
    uploadMediaMock.mockRejectedValue(new Error('boom'))
    await expect(
      attachMediaFiles([makeFile('a.png')], {
        settings,
        optimizeImages: false,
        insert: vi.fn(),
        notify: vi.fn(),
      })
    ).rejects.toThrow('boom')
    // finally でフェーズが閉じている＝以後の Push preflight は即進む
    await expect(waitForPendingMediaInserts()).resolves.toBeUndefined()
  })

  it('順序不変条件: 各ファイルの uploaded は必ず対応する uploading の後に出る', async () => {
    uploadMediaMock
      .mockResolvedValueOnce({
        ok: true,
        url: 'https://example.com/a.png',
        uploadDone: Promise.resolve(true),
      })
      .mockResolvedValueOnce({
        ok: true,
        url: 'https://example.com/b.png',
        uploadDone: Promise.resolve(true),
      })
      .mockResolvedValueOnce({
        ok: true,
        url: 'https://example.com/c.png',
        uploadDone: Promise.resolve(true),
      })
    const notices: any[] = []
    await attachMediaFiles([makeFile('a.png'), makeFile('b.png'), makeFile('c.png')], {
      settings,
      optimizeImages: false,
      insert: vi.fn(),
      notify: (n) => notices.push(n),
    })
    for (const name of ['a.png', 'b.png', 'c.png']) {
      const uploadingAt = notices.findIndex((n) => n.kind === 'uploading' && n.name === name)
      const uploadedAt = notices.findIndex((n) => n.kind === 'uploaded' && n.name === name)
      expect(uploadingAt).toBeGreaterThanOrEqual(0)
      expect(uploadedAt).toBeGreaterThan(uploadingAt)
    }
  })
})

describe('i18n キー整合（media / footer / settings）', () => {
  // MediaErrorKind（src/lib/api/media/config.ts）の全値。型は実行時に消えるため
  // ここで列挙し、satisfies + Exclude で型との網羅一致を compile 時に縛る
  const ALL_MEDIA_ERROR_KINDS = [
    'not_configured',
    'format_not_allowed',
    'size_exceeded',
    'repo_unavailable',
    'invalid_url',
    'fetch_failed',
    'storage_failed',
    'file_unreadable',
  ] as const satisfies readonly MediaErrorKind[]
  // MediaErrorKind に値が増えると true が代入不能になり型エラーで検出される
  const _exhaustive: Exclude<MediaErrorKind, (typeof ALL_MEDIA_ERROR_KINDS)[number]> extends never
    ? true
    : never = true
  void _exhaustive

  const requiredKeys = [
    ...ALL_MEDIA_ERROR_KINDS.map((kind) => `media.errors.${kind}`),
    'media.uploading',
    'media.uploaded',
    'media.queuedOffline',
    'media.queuedRetry',
    'media.preview.loading',
    'media.preview.unavailable',
    'media.preview.retry',
    'footer.attach',
    'settings.editor.mediaOptimize',
  ]

  function getByPath(obj: unknown, path: string): unknown {
    return path
      .split('.')
      .reduce<unknown>((cur, key) => (cur as Record<string, unknown> | undefined)?.[key], obj)
  }

  it.each([
    ['ja', ja],
    ['en', en],
  ])('%s: MediaErrorKind 全値と通知・添付ボタン・設定トグルのキーが存在する', (name, locale) => {
    for (const key of requiredKeys) {
      expect(getByPath(locale, key), `${name}.json missing key: ${key}`).toBeTypeOf('string')
    }
  })
})
