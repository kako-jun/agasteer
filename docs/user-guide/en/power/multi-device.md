# Multi-Device Sync

Notes when using across multiple devices like PC and smartphone.

---

## Basic Flow

1. Edit on **Device A** → Push
2. Pull on **Device B** → Edit → Push
3. Pull on **Device A** → ...

---

## Caution

- Even on a conflict, non-overlapping changes are merged automatically and both sides are kept (you are asked first if something you deleted locally would also be removed from the remote) ([Automatic Merge](../basics/sync.md#automatic-merge))
- If the changes overlap (for example, the same line edited on both devices), nothing is merged automatically. Overwriting with either side loses the other side's changes
- Pulling before you edit reduces conflicts in the first place

---

## Stale Warning

If edits were made on another device and cannot be merged automatically, a warning appears before Push.

- You can choose to overwrite or Pull first
- Background checks also run every 5 minutes
