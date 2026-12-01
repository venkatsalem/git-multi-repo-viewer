# GitSangam

Cross-repository Git workbench for multi-repo commits, branch management, cherry-picking, and diffs built with **Electron + React + TypeScript + Monaco Editor**.

## Features

- **Nested Git Repo Discovery:** Scans a root workspace folder for all nested `.git` repositories and watches for live changes, with a compact workspace switcher for recent folders.
- **Changes & Multi-Repo Commits (Tree & List Views):** Groups uncommitted changes by repository with staged/unstaged/untracked badges, checkboxes, stage/unstage, **Hold** exclusions, discard, target-branch indicator, optional branch creation at commit time, and AI commit prompt export.
- **Multi-Repo Sync & Fetch:** Run **Fetch All** or **Sync Repos** (`Merge`, `Rebase`, or `Fast-Forward Only`, with per-repo selection checkboxes and `--autostash`).
- **Branch Management & Comparison:** View recent-first branches with local/remote sync status, safely or force-delete local branches, switch branches across multiple repos, and compare **Current/Base vs Target** (`Current vs Target` two-dot diff or `Only Target Edits` three-dot diff with `= Same` / `≠ Diff` badges, selective file review stepper, and bulk checkout).
- **Commit Explorer & Cherry-Pick:** Browse commits across current or selected branches (filter by **All**, **Unpushed**, or **Since Baseline**), inspect commit files, checkout files from commits, and cherry-pick multiple commits (`commit` or `--no-commit`).
- **File Explorer & Custom Compare A ↔ B:** Browse repository trees, diff against `HEAD` or branches, or compare arbitrary refs, working tree, or staged contents side-by-side in Monaco.
- **HEAD Baseline Snapshots:** Click **Set Baseline** to snapshot `HEAD` SHAs across all discovered repos and review subsequent commits or diffs.
- **Theme & Font Customization:** Switch System / Light / Dark themes and configure UI and Monaco editor fonts & sizes.

## Run

```bash
npm install
npm start
```

> If `NODE_ENV=production` is set globally on your machine, use `npm install --include=dev` so build tools (`typescript`, `vite`, `electron`) are installed.

For hot-reload development:

```bash
npm run dev
```

To package a standalone Windows executable and create Desktop / Start Menu shortcuts:

```bash
npm run package
npm run shortcut
```

## License

MIT — see [LICENSE](LICENSE).
