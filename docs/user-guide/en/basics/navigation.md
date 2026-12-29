# Navigation

How to navigate between screens.

---

## Breadcrumbs

Your current location is displayed at the top of the screen.

`Home > Note1 > Sub-note > Leaf1`

Tap any item to navigate to that level.

---

## Return to Home

- Tap the title "Agasteer" in the top-left header
- This always takes you back to the home screen, no matter where you are

---

## Browser Back/Forward

URL-based routing means you can use the browser's back/forward buttons. Bookmarking is also possible.

---

## Swipe to Switch Panes (Mobile Portrait)

On a phone in portrait orientation, the left and right panes are shown as two pages side by side. Swipe horizontally and the pages follow your finger, smoothly switching to the other pane. This works both in the note list and while editing a leaf.

- **Swipe left**: Go to the right pane
- **Swipe right**: Go to the left pane
- Drag only a little and let go, and you snap back to the current pane
- The dots at the bottom of the screen show which pane you are viewing (you can also tap a dot to switch)

While you are selecting text, or over content that can scroll sideways (such as code blocks in the preview), that interaction takes priority.
When the editor has long lines that run off the screen, how fast your finger starts moving decides what happens. This is settled at the beginning of the drag and stays the same until you lift your finger (changing speed partway does not switch it):

- **Drag slowly sideways**: the editor scrolls horizontally (the panes do not move)
- **Swipe quickly**: the panes switch
- If, when you start dragging, the editor cannot scroll any further in that direction (you are at the start or end of the lines), even a slow drag moves the panes. If you reach the end partway through a drag, moving your finger further does not move the panes

With no overflowing lines, a horizontal swipe switches panes at any speed.

A swipe that starts at the very edge of the screen is left to the OS "back" gesture.

In landscape orientation both panes are shown side by side as before. In portrait, the right pane's location is kept in the URL, so reloads and browser back/forward keep your place.

In portrait, search results open in the pane you are currently viewing.

---

## Open in New Tab

**Ctrl+click** (or **middle-click**) on a note or leaf title to open it in a new tab. Useful when you want to view multiple notes at once.
