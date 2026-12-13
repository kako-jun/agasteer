# FAQ (Frequently Asked Questions)

> Common questions and answers about Agasteer.

---

## Basic Questions

### Q: Do I need a server?

**A:** No, it runs entirely in the browser. It can be hosted on static hosting (Cloudflare Pages, GitHub Pages, etc.).

### Q: Can I use it offline?

**A:** Yes, once loaded you can edit offline. However, syncing with your sync destination requires an internet connection.

### Q: Does it work on mobile?

**A:** Yes, with responsive design it works comfortably on smartphones. With PWA support, you can add it to your home screen and use it like a native app.

### Q: Is sync with GitHub or GitLab required?

**A:** Yes, sync with GitHub or GitLab is required to create notes and leaves. Enter your repository URL and token in the settings screen (the URL first) and perform a Pull to get started.

---

## Data Management

### Q: Where is my data stored?

**A:** In 3 locations:

| Data                | Storage Location                       |
| ------------------- | -------------------------------------- |
| Notes & Leaves      | IndexedDB (browser) + sync destination |
| Settings            | LocalStorage (browser)                 |
| Fonts & Backgrounds | IndexedDB (browser only)               |

### Q: Can I import existing Markdown files?

**A:** Yes, there are 2 ways:

1. **Import feature**: Import Agasteer format (ZIP), SimpleNote format (JSON), Google Keep format (Takeout ZIP / JSON), or Cosense (Scrapbox) format (JSON) from the settings screen
2. **Manual placement**: Place Markdown files in `.agasteer/notes/` in the sync destination repository and perform a Pull

### Q: Do I need to backup my data?

**A:** Recommended. Deleting browser site data removes anything not yet pushed ([caution](./github-setup.md#3-configure-in-agasteer)).

- Set up syncing with your sync destination for backup
- Export to save locally

### Q: Can I have more than 2 levels of note hierarchy?

**A:** No, it's limited to 2 levels (Note → Sub-note). This is by design to keep things simple.

---

## Sync

### Q: Can I sync across multiple devices?

**A:** Yes, you can sync by Pull/Push to the same repository.

**Note**: When edits on multiple devices conflict, both sides are merged automatically as long as the changes do not overlap. Overlapping changes (for example, the same line edited on both sides) are not merged automatically, so you choose one side to overwrite with ([Automatic Merge](./basics/sync.md#automatic-merge)).

### Q: How much does it cost?

**A:** The free plan on GitHub or GitLab is sufficient.

| Usage Pattern | Pull/Push Count | Cost     |
| ------------- | --------------- | -------- |
| Light usage   | ~30/month       | **Free** |
| Normal usage  | ~100/month      | **Free** |
| Heavy usage   | ~300/month      | **Free** |

No cost as long as you stay within GitHub API rate limits (5,000 requests/hour). GitLab (the gitlab.com free plan) allows up to 100 requests per minute. If you go over, you just wait a moment and retry; there is no cost.

---

## Images & Media

### Q: Can I embed images?

**A:** Markdown image syntax works, but there's no image upload feature.

Methods:

1. Place images in `images/` in the sync destination repository and reference with `![description](./images/example.png)`
2. Use an external image hosting service (Imgur, etc.)

### Q: Can I embed videos or audio?

**A:** Yes, by using HTML tags in Markdown.

```html
<video src="https://example.com/video.mp4" controls></video>
```

---

## Troubleshooting

### Q: Push is failing

Check the following:

1. Is the token (GitHub Token / GitLab Token) correct?
2. Does the token have write access to your notes repository? (On GitHub: Contents: Read and write for a fine-grained token, or the `repo` scope for a classic token. For GitLab, see ["Token permissions" in the GitLab Integration Setup Guide](./gitlab-setup.md#3-token-permissions))
3. Is the repository URL correct (on GitHub, `https://github.com/owner/repo`; the `owner/repo` form is also accepted. On GitLab, `https://gitlab.com/group/project`)?
4. Has the token expired?

> **📎 If attachments fail**: Attachments are stored in a separate repository `{your-repo-name}-media`, which a minimal fine-grained token cannot auto-create, resulting in `HTTP 403`. For how to choose a token, see the [GitHub Integration Setup Guide](./github-setup.md#2-obtain-a-personal-access-token).

### Q: Pull is failing

Check the following:

1. Is the token (GitHub Token / GitLab Token) correct?
2. Is the repository URL correct?
3. Does the repository exist?

A Pull succeeds only when everything from a single point in time (file list, metadata and every leaf) could be read. If only part of it could be read, the Pull is reported as an error instead of succeeding with empty or default data. The data saved on your device is kept, so wait a moment and Pull again.

### Q: My data disappeared

Possible causes:

1. You deleted "Cookies and other site data" in the browser ([caution and how to restore](./github-setup.md#3-configure-in-agasteer))
2. You were using private/incognito mode
3. You're using a different browser/profile

**Solution**: If you're syncing with a sync destination, perform a Pull to restore your data.

### Q: Vim mode isn't working

Check the following:

1. Is Vim mode enabled in settings?
2. Have you clicked the editor to focus it?
3. Have you pressed Esc to return to normal mode?

### Q: On Android, tapping empty lines causes scroll to jump

**A:** This is a compatibility issue with Gboard (Google Japanese Input).

Agasteer suppresses the immediate tap-triggered auto-scroll and then keeps the cursor visible after the keyboard appears. Even with that mitigation, tapping empty lines (blank lines between paragraphs) may still cause unexpected scroll jumps because of Gboard behavior.

**Workaround**: Instead of tapping empty lines, tap a line with text and then move the cursor.

### Q: What's the vertical line on the left side of the header?

**A:** It's a progress bar showing time until the next stale check.

- Automatically checks for remote changes every 5 minutes by default (you can change it from 1 to 60 minutes with "Remote check interval" in Settings)
- When the bar is full (the set interval has elapsed), a check is performed
- If changes were made on another device, a red dot appears on the top-right of the Pull button
- After switching repositories in Settings, a blue dot appears on the top-left until the new Pull runs (covers both the immediate case and the queued case while another sync is in flight)

---

## Other

### Q: I found a bug

Please report it on GitHub Issues.

- **Repository**: [agasteer](https://github.com/kako-jun/agasteer)

### Q: Can I request new features?

Yes, we accept feature requests on GitHub Issues.

### Q: I want to contribute

Welcome! Please see CONTRIBUTING.md.

### Q: I want to support development

You can support via GitHub Sponsors. Access it from the heart icon link at the bottom of the settings screen.

---

## Related Documentation

- [Quick Start](./quick-start.md)
- [Basic Operations](./basic-usage.md)
- [GitHub Integration Setup](./github-setup.md)
- [GitLab Integration Setup](./gitlab-setup.md)
