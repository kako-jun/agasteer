# Markdown Preview

Render and display leaf Markdown as HTML.

---

## How to Open Preview

1. Open a leaf
2. Tap the "**👁️**" button in the footer
3. Tap again to return to edit mode

---

## Preview Features

- External links open outside the app (see below)
- Code block syntax highlighting supported
- XSS protection (DOMPurify)
- Attachments are displayed (images inline, video/audio in a player, ZIP as a download link — see [File Attachments](./attachments.md))

---

## How Links Open

Links in preview, settings, help and the user guide all open the same way.

| How you use Agasteer                 | Where links open                                                             |
| ------------------------------------ | ---------------------------------------------------------------------------- |
| Browser                              | A new tab                                                                    |
| Installed app (PWA) on desktop       | Your browser                                                                 |
| Installed app (PWA) on Android       | Your default browser (if an app handles the link, that app may open instead) |
| Installed app (PWA) on iPhone / iPad | Safari (`https` links; if that fails, iOS opens them its standard way)       |

`mailto:` and `tel:` links open your mail or phone app.

---

## Download as Image

Save the preview display as an image.

1. While in preview, tap the "**⬇️**" button
2. Downloads as PNG image

### Image Specifications

- White background + 20px margin
- Entire scrollable content in one image
- Filename: `leaf-name.png`

---

## Share as Image

1. While in preview, tap the "**📤**" button
2. Select share method

| Method        | Description                          |
| ------------- | ------------------------------------ |
| Clipboard     | Copy image → paste in other apps     |
| Web Share API | Send directly to LINE, Twitter, etc. |

> **Tip**: With two-pane "left: edit, right: preview", you can check your writing as you type.
