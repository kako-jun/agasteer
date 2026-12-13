# Security

Data storage locations and security considerations.

---

## Data Storage Locations

| Data                  | Storage                                        |
| --------------------- | ---------------------------------------------- |
| GitHub / GitLab token | LocalStorage (AES-GCM encrypted)               |
| Note Content          | IndexedDB + sync destination (HTTPS encrypted) |
| Settings              | LocalStorage                                   |

---

## Recommendations

### Do

- Use only on trusted personal devices
- Set appropriate expiration for tokens
- Rotate tokens periodically

### Don't

- Don't use on shared devices
- Don't share tokens with others
