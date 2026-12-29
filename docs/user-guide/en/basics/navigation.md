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

## Reopen Where You Left Off

When you restart the app, the left and right panes return to where you were (both in the installed app (PWA) and in the browser).

- If you open a URL that contains a location (a bookmark or a shared URL), that location is shown
- A pane whose previous location has been deleted shows Home
- Switching the sync repository does not carry the previous location over
- In portrait orientation, the left pane is always the one shown right after launch (including reload)

---

## Swipe to Switch Panes (Mobile Portrait)

On a phone in portrait orientation, the left and right panes are shown as two pages side by side. Swipe horizontally and the pages follow your finger, smoothly switching to the other pane. This works both in the note list and while editing a leaf.

- **Swipe left**: Go to the right pane
- **Swipe right**: Go to the left pane
- Drag only a little and let go, and you snap back to the current pane
- The dots at the bottom of the screen show which pane you are viewing (you can also tap a dot to switch)

While you are selecting text, or over content that can scroll sideways (such as code blocks in the preview), that interaction takes priority. On the editor, however, a one-finger horizontal swipe switches panes at any speed. To read long lines that run off the screen, **drag sideways with two fingers**: the editor scrolls horizontally and the panes do not move. A finger left on the screen after that does not move the panes until you lift it. A one-finger swipe that starts at the very edge of the screen is left to the OS "back" gesture.

In landscape orientation both panes are shown side by side as before. In portrait, the right pane's location is kept too, so reloads and browser back/forward keep your place.

In portrait, search results open in the pane you are currently viewing.

---

## Open in New Tab

**Ctrl+click** (or **middle-click**) on a note or leaf title to open it in a new tab. Useful when you want to view multiple notes at once.
