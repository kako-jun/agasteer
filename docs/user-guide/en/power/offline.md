# Offline Leaf

A local-only leaf completely independent from syncing with your sync destination.

---

## Features

- **Unaffected by Pull/Push**: Editable even during sync
- **Stored only in browser's IndexedDB**: Not saved to the sync destination
- **Not synced across devices**: Only accessible in that browser
- **Saved on every change**: Text still being composed with an IME isn't saved until you confirm it or send the app to the background
- **Independent of sync destination settings**: Saved even without a sync destination set up. There is one Offline leaf per browser; setting, switching, or removing a repository doesn't change it
- **Multiple tabs**: What you save in one tab appears in the other. If changes overlap (during IME composition or after a failed save), the version that contains the other is kept; otherwise both are kept, separated by a horizontal rule (text may be duplicated, and deleted text may come back). If you type in both at almost the same moment, only the later one may remain. If you keep typing in another tab at the moment a tab that failed to save recovers (including right after it writes again), content may not only be duplicated: what was typed in the tab that failed may be lost. Avoid editing the Offline leaf in several tabs at the same time
- **Coming from an earlier version**: Content that was kept separately for each repository is combined into one, separated by horizontal rules

---

## Use Cases

- Temporary notes
- Information you don't want to sync
- Working in offline environments

---

## How to Use

An "Offline" leaf is always displayed on the home screen.

Click the "ⓘ" icon next to the card name to open this help page.
