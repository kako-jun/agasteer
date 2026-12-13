# GitHub Integration Setup Guide

Agasteer uses GitHub or GitLab as the storage location for your notes (this page covers GitHub; for GitLab, see the [GitLab Integration Setup Guide](./gitlab-setup.md)). Without sync set up, you can only use temporary offline notes in your browser (notes will be deleted if you clear browser data).

With GitHub integration:

- Notes are saved to GitHub and **accessible from any device**
- **Automatic sync** between PC and mobile
- **Backups** of your notes are automatically saved

Setup requires **creating a repository** and **obtaining a Personal Access Token**. Follow the steps below (approximately 5-10 minutes).

---

## 1. Create a Repository

Create a GitHub repository to store your notes.

### Step 1: Select New repository

Log in to GitHub and select "New repository" from the "+" button in the top right corner.

![New repository](../../images/setup/r1.webp)

### Step 2: Create the repository

Create the repository with the following settings:

![Create repository](../../images/setup/r2.webp)

| No. | Item                  | Setting                                   |
| :-: | --------------------- | ----------------------------------------- |
|  1  | **Repository name**   | Any name you like (e.g., `memo`, `notes`) |
|  2  | **Visibility**        | Select "Private"                          |
|  3  | **Create repository** | Click the button                          |

Paste the URL of the repository you created (e.g., `https://github.com/username/memo`; the `username/memo` form also works) into "Repository URL" in Agasteer's settings screen.

---

## 2. Obtain a Personal Access Token

Obtain a token to use GitHub's API.

First, the steps branch on "**Will you use file attachments (images, videos, etc.)?**"

- **Not using attachments** → go to [A. If you do not use attachments](#a-if-you-do-not-use-attachments-fine-grained-pat) below. A fine-grained PAT with minimal permissions.
- **Using attachments** → go to [B. If you use attachments](#b-if-you-use-attachments) below. Choose between two options.

> **Why it branches**: Attachments are stored in a separate private repository named `{your-repo-name}-media`, which the app tries to **create automatically** on the first attachment. That auto-creation requires permission to **create a new repository**. A minimal fine-grained PAT (selected repositories only, Contents permission only) cannot do this, so the attachment fails with `HTTP 403 Resource not accessible by personal access token` (fine-grained tokens cannot create new repositories by design). So if you use attachments, pick one of the options under B below.

---

### A. If you do not use attachments (fine-grained PAT)

Minimal permissions are enough.

#### Step 1: Open Settings

Click your profile icon in the top right corner and select "Settings".

![Settings](../../images/setup/k1.webp)

#### Step 2: Open Developer settings

Click "Developer settings" at the bottom of the left sidebar.

![Developer settings](../../images/setup/k2.webp)

#### Step 3: Select Fine-grained tokens

Select "Personal access tokens" → "Fine-grained tokens", then click "Generate new token".

![Fine-grained tokens](../../images/setup/k3.webp)

#### Step 4: Configure the token

Configure the following items:

![Token settings](../../images/setup/k4.webp)

| No. | Item                  | Setting                                                                                                                |
| :-: | --------------------- | ---------------------------------------------------------------------------------------------------------------------- |
|  1  | **Token name**        | A descriptive name (e.g., `agasteer`)                                                                                  |
|  2  | **Expiration**        | Select any expiration period (e.g., 90 days). "No expiration" is convenient but expiration is recommended for security |
|  3  | **Repository access** | Select "Only select repositories" and choose the repository you created                                                |
|  4  | **Permissions**       | Set "Contents" to "Read and write"                                                                                     |
|  5  | **Generate token**    | Click the button                                                                                                       |

#### Step 5: Copy the token

Copy the generated token.

> **Important**: The token is only displayed once. Make sure to copy it from this screen.

![Copy token](../../images/setup/k5.webp)

Enter the copied token in Agasteer's settings screen.

---

### B. If you use attachments

You have the following two options. Attachments work with either one. Choose based on the trade-off between simplicity and how broad the permissions are.

#### B-1. Classic token (`repo` scope) — simplest

The `{your-repo-name}-media` repository is **created automatically on the first attachment**, so no preparation is needed.

1. Open "Settings" → "Developer settings"
2. Select "Personal access tokens" → "**Tokens (classic)**"
3. Click "**Generate new token (classic)**"
4. Set a Note (name) and an Expiration
5. Under Scopes, check "**`repo`**"
6. Click "**Generate token**" and copy the token shown

> **⚠️ Trade-off**: The `repo` scope grants read/write access to **all repositories** on that account. You cannot narrow it to a specific repository. If you prefer minimal permissions, choose B-2.

#### B-2. Fine-grained PAT (minimal permissions) — create the media repo yourself

You can narrow the permissions, but you must **create the `{your-repo-name}-media` repository yourself first** (fine-grained tokens cannot auto-create a new repository).

1. Following the same steps as "1. Create a Repository", create one more private repository named `{your-repo-name}-media` (e.g., if your notes repo is `memo`, create `memo-media`)
2. Create the token following the **same Steps 1–5 as A above**, but under 3 "Repository access", select **both your notes repository and the `{your-repo-name}-media` repository**
3. For 4 "Permissions", likewise set "Contents" to "Read and write"

---

## 3. Configure in Agasteer

1. Open Agasteer's settings screen
2. Paste the repository page URL into "Repository URL" (right field, e.g., `https://github.com/kako-jun/memo`; the `kako-jun/memo` form also works). When you confirm the URL (click outside the field or press Enter), the heading changes to "GitHub Integration" and the token field on the left becomes editable (before a URL is entered, the heading is "Sync" and the token field is disabled)
3. Enter the copied token in "GitHub Token" (left field)
4. Test the connection with the "Test Connection" button

If the settings are correct, your notes will sync with GitHub.

> **⚠️ Caution (deleting browsing data in Chrome)**: If you choose "Cookies and other site data" in Chrome's "Delete browsing data", Agasteer's settings (GitHub token, repository name) and anything not yet pushed (Offline leaf memos, unpushed edits and archive moves) are removed from this device. An installed app (PWA) uses the same browser site data, so the same action removes it too. Requesting "persistent storage" does not prevent site data that you delete yourself.
>
> - **Restoring settings**: Generate a new token on GitHub ([If you forgot your token](#if-you-forgot-your-token)), enter it again with the repository name as in the steps above, and Pull. Anything already pushed comes back with the Pull.
> - **What does not come back**: Anything not pushed. Push often what you want to keep. To keep an Offline leaf memo, copy its text into a regular leaf and Push.
> - **If you only want to clear the cache**: Select only "Cached images and files".

### Switching Repositories

If you want to use multiple repositories (e.g., one for daily notes and another for a dedicated project):

1. Tap the "▼" button next to the repository input field
2. Previously connected repositories appear in a dropdown
3. Select the repository you want to switch to
4. You can also type a new repository name directly

> **Tip**: To access multiple repositories with the same token, select all target repositories when creating the token, or choose "All repositories".

Use the "×" button on each dropdown entry to remove a repository from the history.

When you switch repositories, the following data is automatically reset:

- **Home notes and leaves**: Automatically fetched from the new repository when you close the settings screen
- **Archive**: The on-screen archive is reset, and the new repository's content as of the last sync is fetched the next time you view the archive (the previous repository's archive stays in this browser)
- **Unsaved changes**: Reset (make sure to Push before switching)
- **Sync state**: Stale checks and Push history are also reset

---

## Troubleshooting

### "Bad credentials" error

- Verify the token was copied correctly
- Check if the token has expired

### "Not Found" error

- Verify the repository URL is in `https://github.com/username/repository-name` format
- Check if the token has access permissions to the correct repository

### If you forgot your token

Tokens cannot be displayed again. Generate a new token.

> **Tip**: Click the eye button next to the token input field in Agasteer's settings screen to reveal the saved token as plain text (it is masked again when you click it again, close the settings, or the tab/page becomes hidden; merely switching to another window does not mask it, so hide it before showing your screen to others). Click the copy button next to the token input field in Agasteer's settings screen to copy the saved token to clipboard. This is useful when setting up another device.

---

## Related Documentation

- [Basic Operations](./basic-usage.md) - How to use Push/Pull
- [Power User](./power-user.md) - GitHub integration details
- [FAQ](./faq.md)
