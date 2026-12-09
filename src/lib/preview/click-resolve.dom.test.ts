// @vitest-environment jsdom
/**
 * プレビュークリック振り分け（#358 レビュー s3）のテスト
 *
 * `resolvePreviewImageClick` の仕様分岐を検証する。
 * priority・外部リンクの処理は `PreviewView.svelte` 側に残るため対象外。
 */
import { describe, expect, it } from 'vitest'

import { resolvePreviewImageClick } from './click-resolve'

function imgIn(parent: HTMLElement, attrs: { src?: string; alt?: string } = {}) {
  const img = document.createElement('img')
  if (attrs.src !== undefined) img.setAttribute('src', attrs.src)
  if (attrs.alt !== undefined) img.alt = attrs.alt
  parent.appendChild(img)
  return img
}

describe('resolvePreviewImageClick (#358 s3)', () => {
  it('リンク無しの画像単体は currentSrc・alt を返す', () => {
    const div = document.createElement('div')
    const img = imgIn(div, { src: 'https://example.com/a.png', alt: 'photo' })
    // jsdom では読み込まないため currentSrc は空のはず。空なら src に等しいことを確認する
    const got = resolvePreviewImageClick(img)
    expect(got).not.toBeNull()
    expect(got!.src).toBe(img.currentSrc || img.src)
    expect(got!.alt).toBe('photo')
  })

  it('currentSrc があるときは src より優先する', () => {
    const div = document.createElement('div')
    const img = imgIn(div, { src: 'https://example.com/a.png', alt: 'photo' })
    Object.defineProperty(img, 'currentSrc', {
      value: 'blob:agasteer/resolved',
      configurable: true,
    })
    expect(resolvePreviewImageClick(img)).toEqual({ src: 'blob:agasteer/resolved', alt: 'photo' })
  })

  it('currentSrc が空のときは src にフォールバックする', () => {
    const div = document.createElement('div')
    const img = imgIn(div, { src: 'https://example.com/a.png', alt: '' })
    Object.defineProperty(img, 'currentSrc', { value: '', configurable: true })
    const got = resolvePreviewImageClick(img)
    expect(got).not.toBeNull()
    expect(got!.src).toBe(img.src)
  })

  it('リンク付き画像（a > img）は対象外（null）', () => {
    const div = document.createElement('div')
    const a = document.createElement('a')
    a.setAttribute('href', 'https://example.com/')
    const img = document.createElement('img')
    img.setAttribute('src', 'https://example.com/a.png')
    a.appendChild(img)
    div.appendChild(a)
    expect(resolvePreviewImageClick(img)).toBeNull()
  })

  it('画像以外のクリックは対象外（null）', () => {
    const div = document.createElement('div')
    div.textContent = '本文'
    expect(resolvePreviewImageClick(div)).toBeNull()
  })

  it('空 src（currentSrc・src とも空）は対象外（null）', () => {
    const div = document.createElement('div')
    const img = imgIn(div, { alt: 'photo' })
    Object.defineProperty(img, 'currentSrc', { value: '', configurable: true })
    expect(resolvePreviewImageClick(img)).toBeNull()
  })

  it('src 属性が空文字の画像は対象外（null）', () => {
    const div = document.createElement('div')
    const img = imgIn(div, { src: '', alt: 'photo' })
    Object.defineProperty(img, 'currentSrc', { value: '', configurable: true })
    expect(resolvePreviewImageClick(img)).toBeNull()
  })

  it('画像のないリンクのクリックは対象外（null・リンク処理に委ねる）', () => {
    const div = document.createElement('div')
    const a = document.createElement('a')
    a.setAttribute('href', '#priority:leaf1:3')
    a.textContent = 'jump'
    div.appendChild(a)
    expect(resolvePreviewImageClick(a)).toBeNull()
  })
})
