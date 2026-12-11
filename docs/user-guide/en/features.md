# Useful Features

> Introducing handy features to know about.

---

## Screen & Display

- **[Two-Pane View](./features/two-pane.md)** - Split left/right on wide screens, simultaneous editing + preview
- **[Markdown Preview](./features/preview.md)** - Beautifully render Markdown, download as image

## Sharing

- **[Share Feature](./features/share.md)** - Share via URL, Markdown, or QR code

## Text Recognition (OCR)

- **Text Recognition** - Extract text from camera photos or selected images and insert into a leaf
  - Activate from the camera button in the center of the footer while editing a leaf
  - Runs entirely in the browser (Tesseract.js), no data sent to external servers
  - Supports Japanese and English

## File Attachments

- **[File Attachments](./features/attachments.md)** - Attach images, videos, audio, and ZIP files to a leaf
  - Paste (screenshots), drag & drop, or the attach button in the footer
  - Images are optimized automatically (max 2048px, WebP; can be turned off in settings)
  - Stored in a dedicated private repository `{owner}/{repo}-media`, works offline too

## Data Management

- **[Archive](./features/archive.md)** - Store unused notes/leaves in a separate location
- **[Import/Export](./features/import-export.md)** - ZIP backup, migration from other apps (SimpleNote / Google Keep / Cosense (Scrapbox))

## App

- **[PWA Support](./features/pwa.md)** - Add to your phone's home screen and use like a native app
- **[First-Time Guide](./features/tour.md)** - Welcome popup and tooltip guides

---

## Keyboard Shortcuts

- **[Shortcut List](./features/shortcuts.md)** - View all shortcuts at a glance

| Shortcut               | Action                              |
| ---------------------- | ----------------------------------- |
| **Ctrl+S** / **Cmd+S** | Push to the sync destination (save) |

> The browser's "Save Page" dialog is blocked.

---

## Toast Notifications

Results of various operations are displayed as **toast notifications** at the bottom of the screen.

| Operation      | Notification Example        |
| -------------- | --------------------------- |
| Push success   | "Saved"                     |
| Pull success   | "Data retrieved"            |
| URL copy       | "Copied to clipboard"       |
| Import success | "Imported"                  |
| Error occurred | Error details are displayed |

Notifications automatically disappear after a few seconds.

---

## Next Steps

Learn features for power users.

→ [Power User](./power-user.md)
