# GitLab Integration Setup Guide

Agasteer stores your notes in a GitHub or GitLab™ (gitlab.com) repository. This page covers GitLab (for GitHub, see the [GitHub Integration Setup Guide](./github-setup.md)).

> GITLAB is a trademark of GitLab Inc. in the United States and other countries and regions.

With GitLab integration:

- Notes are saved to a GitLab project and are **accessible from any device**
- **Automatic sync** between PC and smartphone
- Your notes are **backed up** automatically

Setup requires **creating a project** and **creating a personal access token**.

> **Supported GitLab**: gitlab.com only. Self-managed GitLab instances are not supported yet.

---

## 1. Create a Project

Create a GitLab project to store your notes.

1. Sign in to GitLab and choose "New project" → "Create blank project"
2. Enter any name in "Project name" (e.g. `memo`)
3. Set "Visibility Level" to "Private"
4. Click "Create project"

Paste the URL of the project page (e.g. `https://gitlab.com/username/memo`; projects under groups and subgroups work too: `https://gitlab.com/group/subgroup/memo`) into "Repository URL" in Agasteer's settings.

---

## 2. Create a Personal Access Token

Create a token so Agasteer can use the GitLab API. Use a **fine-grained token**. Agasteer has been tested with this type. Whether the older type (`Legacy token` on GitLab's screen) works has not been checked.

### Step 1: Open Personal access tokens

Sign in to GitLab, open "Edit profile" from your avatar, and select "Personal access tokens" in the left menu.

(Image: "Personal access tokens" in the left menu. Coming soon; it will be placed at `docs/images/setup/gitlab-k1.webp`)

### Step 2: Choose Fine-grained token

Click "Generate token" and choose "Fine-grained token".

(Image: choosing "Fine-grained token" under "Generate token". Coming soon; it will be placed at `docs/images/setup/gitlab-k2.webp`)

### Step 3: Set the name, expiration date and projects

| Field                        | Value                                                                                                                                                                                                |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Token name**               | A recognizable name (e.g. `agasteer`)                                                                                                                                                                |
| **Expiration date**          | The expiration date. On gitlab.com it can be at most one year away (see [Expiration](#expiration) below)                                                                                             |
| **Group and project access** | Choose "Only specific groups or projects" and select the project you created in step 1. If you use attachments (images and so on), also read [If you use attachments](#if-you-use-attachments) below |

(Image: choosing "Only specific groups or projects" under "Group and project access". Coming soon; it will be placed at `docs/images/setup/gitlab-k3.webp`)

### Step 4: Add permissions

Add the permissions listed in the next section, [3. Token permissions](#3-token-permissions).

(Image: the permissions screen. Coming soon; it will be placed at `docs/images/setup/gitlab-k4.webp`)

### Step 5: Create and copy the token

Click the button at the bottom that creates the token (such as "Generate token"; the button's name has not been checked on the screen) and copy the token that appears (it starts with `glpat-`).

> **Important**: The token is shown only once. Be sure to copy it on this screen.

---

## 3. Token permissions

During Agasteer's development, the following set of permissions was **confirmed to work for syncing notes** (with a fine-grained token limited to the one sync project, every API call Agasteer makes to sync your notes succeeded: reading the project and branch, committing to main, reading files and trees, and the bulk download). Attachments (the `-media` project) and the API used to show the attachments' storage size were not tried with this token (see [If you use attachments](#if-you-use-attachments) below).

| Permission (name on GitLab's screen) | Type            | Used by Agasteer for                                                                                            |
| ------------------------------------ | --------------- | --------------------------------------------------------------------------------------------------------------- |
| **Commit: Create**                   | Project         | Push (committing to main)                                                                                       |
| **Commit: Read**                     | Project         | Reading commits                                                                                                 |
| **Project: Read**                    | Project         | The connection test, and reading project details (default branch, whether it is empty)                          |
| **Branch: Read**                     | Project         | Reading the tip of the branch                                                                                   |
| **Repository: Read**                 | Project         | Reading files and trees, and the bulk download                                                                  |
| **Personal Access Token: Read**      | User (optional) | Showing the token's expiration date in the connection test. Without it, no date is shown; everything else works |

- This is a set that was **confirmed to work**. Whether fewer permissions would do (whether each one is required on its own) has not been checked.
- **Branch: Create, Branch: Delete and User: Read were not needed for the API calls Agasteer makes to sync notes** (Agasteer only writes to the existing main branch).
- If a permission is missing, Agasteer shows "The token does not have enough permissions. See "Token permissions" in the manual." It does not say which permission is missing. Compare your token with this table.

### If you use attachments

Attachments (images, videos and so on) are stored in a separate project named `{project name}-media` (e.g. `memo-media` if your notes are in `memo`, under the same group). Agasteer tries to create this project the first time you attach a file.

- **The permissions needed to create and read the `-media` project have not been confirmed on a real account yet.** This section will be updated once they are.
- If you limit the token (Group and project access) to the sync project only, the token should not be able to read the `-media` project (because that project is not included; this has not been tried with Agasteer). To use attachments, the token must also include the `-media` project. Only existing projects can be selected, so create the `-media` project yourself first (as Private) to be able to select it. Whether attachments work this way has not been confirmed yet either.
- On GitLab, deleting attachments does not reduce the project's storage size (see "About Storage Size" in [File Attachments](./features/attachments.md#about-storage-size)).

---

## 4. Configure in Agasteer

1. Open Agasteer's settings
2. Paste the URL of the project page from step 1 into "Repository URL" on the right (e.g. `https://gitlab.com/username/memo`). When you confirm the URL (click outside the field or press Enter), the heading changes to "GitLab Integration" and the token field on the left becomes editable (the token field is disabled until a URL is entered)
3. Paste the token you copied into "GitLab Token" on the left
4. Click "Test Connection" to check the connection. If the token has "Personal Access Token: Read", the result also shows the token's expiration date

Once configured correctly, your notes sync with GitLab. GitHub and GitLab tokens are saved separately, so switching the URL to GitLab does not erase your GitHub token.

The notes on clearing browser data and on switching repositories are the same as for GitHub (see "3. Configure in Agasteer" in the [GitHub Integration Setup Guide](./github-setup.md#3-configure-in-agasteer)).

---

## Expiration

- On gitlab.com, a token can be valid for at most one year. After it expires, the token stops working.
- The expiration date is shown in the connection test result (only if the token has "Personal Access Token: Read").
- When the token expires, create a new one following step 2 and paste it into the token field in the settings. Changes you have not pushed stay on your device.

---

## Reading error messages

Agasteer's error messages end with a code starting with `E-`. The code tells you at which step the operation failed.

| Message                                                                                                 | Common cause and fix                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The token is invalid or has expired.                                                                    | The token was copied incorrectly, or it has expired. Create a new token and paste it again. The code tells you the step (E-3002 or E-3007 for the connection test, E-2003 for Pull, E-4004 for reading the archive, E-1002 for Push)                                      |
| The repository was not found, or you do not have access to it.                                          | The URL is wrong, or the project is not included in the token. GitLab answers "not found" even for projects you cannot see, so check both. The code tells you the step (E-3005 for the connection test, E-2001 for Pull, E-4002 for reading the archive, E-1002 for Push) |
| Repository not found                                                                                    | In the connection test, the project was read, but the list of files on the default branch could not be read (E-3005). The project was found, so the URL and the token's projects are right. Check that the default branch exists under the project's "Code" → "Branches"  |
| The token does not have enough permissions. See "Token permissions" in the manual.                      | The token lacks a required permission. Compare it with the table in [3. Token permissions](#3-token-permissions). The code tells you the step (E-3008 for the connection test; for Push and Pull, the code of that step)                                                  |
| The branch is protected and cannot be written. Check the project's protected branch settings on GitLab. | Under the project's "Settings" → "Repository" → "Protected branches", you are not allowed to push to main. Allow your role to push                                                                                                                                        |
| Some notes or leaves end up with the same file path after … so they cannot be pushed.                   | Symbols, spaces or tabs, or long names made two notes or leaves map to the same file name. Rename one of them                                                                                                                                                             |
| LIMIT BREAK! Please retry in ~… min                                                                     | On the free plan, gitlab.com allows 100 API requests per minute (for the whole account). Wait a moment and try again                                                                                                                                                      |

---

## Related Documentation

- [GitHub Integration Setup Guide](./github-setup.md)
- [Basic Usage](./basic-usage.md) - How to use Push/Pull
- [File Attachments](./features/attachments.md)
- [FAQ](./faq.md)
