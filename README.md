<h1 align="center">
  <a href="https://github.com/High-Risk-Org-Space/custom-orca"><img src="resources/build/icon.png" alt="Custom Orca" width="64" valign="middle" /></a> Custom Orca
</h1>

<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-08C?style=flat" alt="Upstream license: MIT" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Windows%20%7C%20Linux-4493F8?style=flat-square" alt="Supported platforms: macOS, Windows, and Linux" />
</p>

<h2 align="center">Local-first IDE for parallel agentic development.</h2>

<p align="center">
  Bring your own CLI agents, local or remote machines, and tools—without cloud telemetry, auto-updaters, or external relay dependencies.
</p>

---

## Features

- **Parallel Worktrees & Agents**: Run multiple isolated git worktrees side by side with dedicated agent sessions and terminals.
- **Chat or Terminal**: Interact with agents through a structured chat UI or full terminal emulator.
- **Remote & Serve Mode**: Connect over SSH or run `orca serve` (bound to `127.0.0.1` by default; expose via Tailscale or a TLS-terminating tunnel).
- **Review & Git Integration**: Inspect diffs, annotate lines, manage commits and pull requests.
- **Built-in Browser & Previews**: Preview web apps, PDFs, images, and Markdown alongside your workspace.

---

## Developing

See [CONTRIBUTING.md](.github/CONTRIBUTING.md) for local setup and development instructions.

```bash
pnpm install
pnpm dev
```

---

## License

Forked from upstream Orca. Upstream code is under the [MIT License](LICENSE) (Copyright (c) 2026 Lovecast Inc.); modifications and additions in this fork are not covered by that licence.
