# Agasteer

[日本語](README.ja.md)

<p>
  <img src="https://img.shields.io/badge/Made%20with-Svelte-FF3E00?logo=svelte" alt="Made with Svelte" align="middle">
  <img src="https://img.shields.io/badge/Build-Vite-646CFF?logo=vite" alt="Build with Vite" align="middle">
  <img src="https://img.shields.io/badge/Editor-CodeMirror-D30707" alt="CodeMirror" align="middle">
</p>

[![CI](https://github.com/kako-jun/agasteer/actions/workflows/ci.yml/badge.svg)](https://github.com/kako-jun/agasteer/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

<p>
  <a href="https://nostalgic.llll-ll.com"><img src="https://api.nostalgic.llll-ll.com/visit?action=increment&id=github-9c301a68&format=image&theme=github" alt="Visitors" align="middle"></a>
  <a href="https://nostalgic.llll-ll.com/yokoso"><img src="https://api.nostalgic.llll-ll.com/yokoso?action=get&id=github-9c301a68&format=image" alt="Welcome" align="middle"></a>
</p>

<p>
  <a href="https://idle-agent-hub.llll-ll.com/"><img src="https://idle-agent-hub.llll-ll.com/badge/silver.webp" width="160" alt="PRs welcome! (idle-agent-hub)"></a>
</p>

<p align="center">
  <picture>
    <source srcset="./public/assets/app-icon.webp" type="image/webp">
    <img src="./public/assets/app-icon.png" alt="Agasteer" width="128">
  </picture>
</p>

<p align="center">
  <strong>The Simplest Markdown App with GitHub / GitLab™ Sync</strong><br>
  <em>A markdown note app that connects directly to GitHub or GitLab</em>
</p>

<p align="center">
  <sub><b>Agasteer</b> [æɡəstíːr]</sub>
</p>

<p align="center">
  <a href="https://agasteer.llll-ll.com"><strong>▶ Try it now → agasteer.llll-ll.com</strong></a>
</p>

<p align="center">
  <sub>No installation required - Just open in browser (GitHub or GitLab account needed)</sub>
</p>

<p align="center">
  <sub>GITLAB is a trademark of GitLab Inc. in the United States and other countries and regions.</sub>
</p>

<!-- TODO: Demo GIF (5-10 sec, showing 2-pane view and Push/Pull) -->
<p align="center">
  <img src="./docs/assets/demo.gif" alt="Agasteer Demo" width="600">
</p>

## Features

| Feature                         | Description                                                                      |
| ------------------------------- | -------------------------------------------------------------------------------- |
| **No Conflicts**                | Always Pull on startup - the remote Git repository is the single source of truth |
| **Direct GitHub / GitLab Sync** | No intermediate server - saves directly to your repository                       |
| **Mobile & Desktop**            | Vim mode for fast editing on PC, touch-friendly on mobile                        |
| **Customizable**                | Themes, ruled-line mode, custom fonts, background images                         |

→ See [User Guide](./docs/user-guide/en/index.md) for details

## Getting Started

The only hassle is getting your token the first time.
If you've been thinking "I should make a GitHub or GitLab account someday," this is your chance.

In the AI era, having a GitHub or GitLab account opens up many possibilities.

→ [Quick Start](./docs/user-guide/en/quick-start.md)

## Design Philosophy - Why We Obsess Over Simplicity

### The Battle Against Conflicts

The author suffered from conflicts in popular note apps for years.
One day, finally fed up, decided to build "an app where conflicts are theoretically impossible."
With Agasteer, free yourself from the fear of data loss.

- **Always Pull on startup** - Never start working with stale local data
- **The remote Git repository is the single source of truth** - When in doubt, just Pull

### Markdown Will Become Your "Asset"

In an age where AI reads and writes files, don't trade your freedom for convenience.
Shopping lists, AI prompts, movie watchlists - write them all in Agasteer.

- **Standard Markdown** - Edit right in the remote repository, and use it as input for any AI service
- **Just .md files** - Open in VSCode, view diffs and history, usable 10 years from now

### Lightweight, Fast, Transparent

No intermediate server. No ads. Your browser talks directly to the remote repository's API.
Start your simple, transparent note-taking experience with Agasteer.

- **Open Source** - [View the code](https://github.com/kako-jun/agasteer)
- **Self-hostable** - Host on your own server ([CONTRIBUTING.md](./CONTRIBUTING.md))

## Why Agasteer?

- **Direct GitHub / GitLab Sync** - No intermediate server, saves directly to your repository
- **Standard Markdown** - No proprietary format, opens in VSCode or any AI tool
- **No Installation** - Just open in browser, add to home screen as PWA
- **Completely Free** - No feature restrictions; the free plan on GitHub or GitLab is enough
- **Import Support** - Migration from other services being added

> **Why no comparison table?**: There are no competitors with the concept of "browser-based note app that saves directly to the remote Git repository."
> Our direction differs from business models that profit by holding user data.

### Unique Features

- **Vim Mode!** - Built for keyboard-only fastest note-taking. Navigate with `hjkl`!
- **Ruled-Line Mode!** - Looks just like a real notebook. Why doesn't everyone have this!?
- **Cute Japanese Themes!** - Custom fonts and background images. The author uses a retro RPG blue-window style!

## Documentation

### For Users

→ **[User Guide](./docs/user-guide/en/index.md)** - Setup, basic usage, advanced features, customization

### For Developers

→ **[Developer Documentation](./docs/development/index.md)** - Architecture, data model, development guide

## Contributing

Issues and pull requests are welcome. Contributions are under the MIT License. See [CONTRIBUTING.md](./CONTRIBUTING.md) for details.

## Author

kako-jun — <https://llll-ll.com> / <https://github.com/kako-jun>

## License

[MIT](LICENSE)

Third-party materials (code, fonts, images, data) remain under their own licenses.
