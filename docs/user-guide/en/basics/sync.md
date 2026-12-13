# Syncing with Your Sync Destination

How to save to your sync destination (Push) and retrieve from it (Pull).

---

## Saving to the Sync Destination (Push)

If you've set up sync with GitHub or GitLab, you can save your edits to the sync destination.

### How to Save

- Tap the "💾" button in the footer
- Or press **Ctrl+S** (Mac: **Cmd+S**)

### Unsaved Changes

When there are unsaved changes, a **red dot** appears on the save button.

### Stale Warning

If edits were made on another device but the changes do not overlap, both are merged automatically ([Automatic Merge](#automatic-merge)).
When they cannot be merged automatically, a warning appears before Push and you can choose to overwrite or Pull first.

### Auto Push

After editing, if you're idle for **42 seconds**, changes are automatically pushed to the sync destination (the default; you can change it in Settings. See "Auto-push and Remote Check Intervals" below).

- Saves you the trouble of manual saving
- Won't auto-push while you're active (typing, clicking, scrolling, etc.)
- A progress bar below the save button shows time until the next auto-push

> **Tip**: If you need to save urgently, press the save button manually or use Ctrl+S.

### Auto-push and Remote Check Intervals

You can change both in Settings under GitHub Integration (GitLab Integration on GitLab), in the two fields below the connection test. The two do not affect each other. These settings belong to this device only and are not synced to the sync destination.

| Item                        | Range               | Default |
| --------------------------- | ------------------- | ------- |
| Auto-push interval (sec)    | 15-600 sec (10 min) | 42 sec  |
| Remote check interval (min) | 1-60 min            | 5 min   |

- A value is applied when you leave the field or press Enter. Full-width digits also work. A number outside the range becomes the nearest value in the range. Only digits are accepted (a leading "-" is read, but a negative number is out of range and becomes the minimum). A value that is not only digits, such as "+5", "1e1", "0x20", "20 sec", empty, or letters, is invalid and goes back to the value you had before (not the default). The Enter key that confirms an IME conversion does not apply the value
- The "−" and "+" buttons on either side of the field also change the value (1 sec at a time for auto-push, 1 min at a time for the remote check; always shown, on phones too). If the field holds a value you have not yet confirmed, the step starts from that value, and the result is saved immediately. At the lower or upper limit of the range, the button on that side is disabled. Holding a button does not repeat the step
- A change takes effect from the next check, without restarting
- A "Reset to Default" button appears next to a field only when its value differs from the default (it resets only that field)
- There is no setting to turn auto-push or the remote check off. If you mostly work manually, make the intervals longer

### When Push doesn't respond (auto-recovery)

If you tap Push on a phone and turn the screen off immediately, the Push response can occasionally be lost and the UI may stay stuck in the syncing state. The app recovers automatically in two stages:

- **30-second timeout**: If no response arrives within 30 seconds, a toast is shown and the UI lock is released. The app keeps watching the push result in the background; if it turns out to have succeeded later, sync state is recovered automatically and a toast is shown
- **On screen resume**: When the device wakes, if a Push-in-flight flag is still set, the lock is released and the app re-checks the state with the sync destination
  - If the Push had already arrived → the state returns to normal silently
  - If the remote has moved on → non-overlapping changes are merged automatically and pushed; otherwise a 3-way dialog appears (pull / overwrite with push / cancel)

In short, the syncing overlay will not stay forever even if you sleep your phone during a Push.

---

## Retrieving from the Sync Destination (Pull)

Sync the latest data from the sync destination to your browser.

### How to Pull

- Tap the "⬇️" button on the left side of the header
- In the PWA version, there's no reload button, so use this button to Pull

### Auto Pull

Pull is automatically executed when the app starts.

### Background Check

Remote changes are automatically checked every 5 minutes (the default; you can change it in Settings). If there are new changes:

- **If no unsaved changes** → Pull is automatically executed
- **If unsaved changes exist** → A red dot appears on the Pull button (please Pull manually)

> **Tip**: If you have no unsaved changes, changes from other devices are automatically synced at each check.

### Conflict Confirmation Dialog

When local and remote states diverge and cannot be [merged automatically](#automatic-merge), a unified dialog appears across all paths
(manual push / auto-push / pull / startup unsaved-change check):

- The body always shows **local/remote commit SHAs and push numbers**
- Buttons are a 3-way choice: "Pull to fetch", "Push to overwrite", "Cancel" (Push is disabled on startup)
- The push numbers help you decide which side is newer

### Automatic Merge

When Push or Pull hits a conflict, the app compares what the local side and the remote side each changed
since the last sync (the common base).

- **If the changes do not overlap** (different lines of the same leaf, or different leaves edited, added, or deleted),
  both are merged without asking. Deletions are applied too when the other side did not edit the same item (just like a normal Push). If anything came in from the remote, "Automatically merged the remote changes." is shown
  - On Push, the merged result is pushed right away
  - On Pull, the remote changes are brought in and your local changes stay unsaved (red dot). Push them afterwards
- In the confirmation dialog, the reason it cannot be merged automatically is shown first
- **If the changes overlap** (both sides edited the same or adjacent lines differently, one side deleted what the other edited,
  both renamed or moved the same item differently, or two items with the same name would end up in the same place),
  nothing is merged automatically. The confirmation dialog lists the affected leaf, the kind of conflict,
  the lines, and both sides' content so you can decide
- If one side rewrote a leaf very heavily and the other side also edited it, it is treated as a conflict for safety, even when the edits are far apart
- **If the comparison is not possible** (the last synced content cannot be fetched, the network failed or took too long,
  there are files added outside the app, the previous Pull did not complete,
  no Pull has loaded the remote content since the app update, or the local notes or leaves are empty), the reason is shown and you choose in the confirmation dialog
- If another device pushed, or your local content changed, after the comparison, it compares again.
  If the content keeps changing, the confirmation dialog appears. Choose "Cancel" to compare again on the next sync
- If the check or the save after the comparison fails, nothing is merged and you are told. Your local changes stay
- This works the same way wherever a conflict happens (manual push, auto-push, pull, the startup unsaved-change check,
  and after a Push stopped responding). Merging in the startup check brings in the remote changes and keeps your local changes unsaved (same as Pull)
- The merged result also appears in the leaf you are editing. If lines above the cursor are added or removed, the cursor position may shift.
  Undo (Ctrl+Z) does not revert a merge. In a leaf whose text was changed by a merge, earlier typing can no longer be undone or redone

#### After an App Update, Before a Pull Has Loaded the Remote Content

On a device you used before this update, there is no record yet that its content is complete. Until one Pull that loads the remote content
succeeds, nothing is merged automatically, and you choose in the confirmation dialog as before. Every choice lets you move on. If you choose Pull
in that dialog and it succeeds, automatic merge is available from then on. If you overwrite with Push and it succeeds, later Pushes no longer ask.
When you have no unsaved changes and a change from another device is found, the app pulls automatically, which also enables it. While it is not
known whether the content is complete, the Pull button reloads the remote content even if nothing has changed elsewhere. A manual Push also shows
the same confirmation dialog even without a conflict (see "When the Previous Pull Did Not Complete" below). While there is no such record, auto-push is also paused (you are notified once). It resumes after a successful Pull or manual Push. On the first launch after an app update, a device without the record re-Pulls everything once (offline, it opens with the local content, but auto-push stays paused until a Pull succeeds online).
On the first launch after the update, a device without the record pulls everything once (when offline, it opens with the local content as before)

#### When the Previous Pull Did Not Complete

If a Pull failed partway, the app was closed during it, or it was reopened after saving to the device failed, some local content may be missing or outdated. Automatic merge and auto-push are
paused meanwhile, and you are told once. They resume after a successful Pull (local changes are lost). When it is not known whether the local content is
complete (this state, and the one described above after an app update), a manual Push shows the confirmation dialog even without a conflict. "Pull from remote"
pulls first and then pushes (if you have unsaved edits, you are then asked what to do with them; there is currently no way to load the remote while keeping your edits, so choose "Overwrite remote with Push" to keep them). "Overwrite remote with Push" makes the local content the remote content, so whatever is missing is also removed from the remote.
"Cancel" changes nothing. On a device whose content is complete, Push works without asking as before

---

## Data Protection Features

> **⚠️ Caution**: Deleting "Cookies and other site data" in Chrome removes Agasteer's settings and anything not yet pushed (including the Offline leaf) from the device. To clear only the cache, select only "Cached images and files". For how to restore, see [GitHub Integration Setup](../github-setup.md#3-configure-in-agasteer).

### Page Exit Confirmation

If you try to close the tab or reload while there are unsaved changes, a browser confirmation dialog appears.

- Prevents accidentally losing changes
- Does not appear during in-app navigation (due to auto-save)

### Stale Progress Bar

A thin vertical line (progress bar) is displayed on the left edge of the header.

- Automatically checks for remote changes at the interval you set (**5 minutes** by default)
- Bar extends from top to bottom; check runs when full
- If changes were made on another device, a red dot appears on the Pull button

> **Tip**: Manual Pull/Push resets the countdown to the next check.

> **Tip**: When you reopen the app on a phone after a long pause and the
> network has not finished reconnecting yet, the app retries automatically
> within a few seconds and rejoins auto-sync. You do not have to press
> the Pull button by hand (the same applies after coming back online).

### Read-Only Mode During Pull

During Pull, a semi-transparent overlay (glass effect) covers the editing area, preventing edits.

- To maintain data consistency
- Offline leaves are an exception (editable even during Pull)
- **Switching to Archive is also blocked during Pull** (to prevent data inconsistency)

---

## Behavior When Switching Repositories

When you change the repository in the settings screen, the following happens automatically:

- **Home data**: Automatically pulled from the new repository when you close the settings screen
- **Archive data**: The on-screen archive is reset. The previous repository's archive stays in this browser (per repository), so you can open it again after switching back. For the new repository, the content as of the last sync is fetched the next time you view the archive
- **Unsaved changes**: Reset. Make sure to Push (save) before switching
- **Sync checks**: Stale detection and Push history are reset, restarting with the new repository's state

> **Tip**: If you only change the theme or tool name, no Pull is executed. Auto-Pull only runs when the repository is changed.

---

## Keep Editing While Push Is in Flight

When you tap Push, editing pauses just for a moment while Agasteer checks for remote changes. As soon as that check passes, **the upload continues in the background and you can resume editing right away**. While a small spinner is shown next to the Push button, you can keep typing, add leaves, or rearrange notes — your work won't be discarded.

- While the spinner is visible, **another Push or Pull cannot start** (it waits for the upload to complete)
- Anything you write while the spinner is visible is preserved as the "next Push" — it stays dirty and is not absorbed into the just-uploaded snapshot
- If the remote has newer changes (stale), you still see the conflict dialog before editing resumes, exactly as before

While the upload is in flight, a toast shows "Pushing… please don't switch apps or close Agasteer yet." with a **countdown of remaining stages (5→4→3→2→1)** beneath it. The number is not seconds — it is the number of remaining steps in the Push process, and it only ever counts down. If you want to close the app, wait until this toast switches to the success message.

---

## Statistics

Statistics are displayed in the bottom-right of the home screen.

| Item           | Description                              |
| -------------- | ---------------------------------------- |
| **Leaf count** | Total number of created leaves           |
| **Characters** | Total characters across leaves           |
| **Push count** | Number of Pushes to the sync destination |
