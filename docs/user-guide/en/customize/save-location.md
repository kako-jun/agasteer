# Settings Storage Locations

A list of where each setting is stored.

---

## Overview

| Setting Item          | Storage Location                |
| --------------------- | ------------------------------- |
| Theme                 | LocalStorage + sync destination |
| Language              | LocalStorage + sync destination |
| Lined Mode            | LocalStorage                    |
| Vim Mode              | LocalStorage                    |
| Custom Font           | IndexedDB (browser only)        |
| Background Image      | IndexedDB (browser only)        |
| GitHub / GitLab token | LocalStorage (browser only)     |
| Repo History          | LocalStorage (browser only)     |

---

## Notes

- **LocalStorage + sync destination**: Synced across devices
- **LocalStorage**: This browser only
- **IndexedDB**: This browser only (for large data)
