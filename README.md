# GitSangam

Cross-repository Git workbench for multi-repo commits, branch management, cherry-picking, and diffs built with **Tauri v2 + Rust + React + TypeScript + Monaco Editor**.

## Features

- **Nested Git Repo Discovery:** Scans a root workspace folder for all nested `.git` repositories and watches for live changes, with a compact workspace switcher for recent folders.
- **Changes & Multi-Repo Commits (Tree & List Views):** Groups uncommitted changes by repository with staged/unstaged/untracked badges, checkboxes, stage/unstage, **Hold** exclusions, discard, target-branch indicator, optional branch creation at commit time, and AI commit prompt export.
- **Starred Repos:** With many repos, click the ☆ on a repo row (Changes or File Explorer) to star the ones you follow. Starred repos sort first, and the toolbar ★ switches every tab, **Fetch All** and **Sync Repos** to starred repos only. Stars are remembered per workspace folder. With the filter on, a repo you haven't starred but that has changes or unpushed commits is never hidden: Changes tucks them into one expandable "N other repos have changes" row.
- **Multi-Repo Sync & Fetch:** Run **Fetch All** or **Sync Repos** (`Merge`, `Rebase`, or `Fast-Forward Only`, with per-repo selection checkboxes and `--autostash`).
- **Branch Management & Comparison:** View recent-first branches with local/remote sync status, safely or force-delete local branches, switch branches across multiple repos, and compare **Current/Base vs Target** (`Current vs Target` two-dot diff or `Only Target Edits` three-dot diff with `= Same` / `≠ Diff` badges, selective file review stepper, and bulk checkout).
- **Commit Explorer & Cherry-Pick:** Browse commits across current or selected branches (filter by **All**, **Unpushed**, or **Since Baseline**), inspect commit files, checkout files from commits, and cherry-pick multiple commits (`commit` or `--no-commit`).
- **Stash:** Right-click a repo (or use the Changes toolbar's archive button) to stash changes with an optional message and optional untracked files, then list, **apply**, **pop** or **drop** stashes, and peek at what a stash contains. Applying or popping goes through the unsaved-editor guard and reports conflicts; dropping asks first and refuses if the stash list changed underneath you.
- **Tags:** *Tags…* on a repo lists local tags (with remote presence), creates lightweight or annotated tags at `HEAD` or at any commit (right-click in Commit Explorer → *Create Tag Here…*), deletes local tags, and pushes or deletes tags on a remote.
- **Revert & Reset:** In Commit Explorer, right-click a commit for **Revert This Commit…** (conflicts abort cleanly, leaving the repo untouched) or **Reset `<branch>` to Here** (soft / mixed / hard). Revert and hard reset show what is at risk (changed files, uncommitted edits, commits that would be dropped) and go through the unsaved-editor guard first.
- **Amend Last Commit:** Edit the last commit's message and/or fold in staged changes (message-only amends leave staged changes alone). Warns when the commit has already been pushed, since amending then needs a force push.
- **File History & Blame:** Right-click a file in Changes or File Explorer for **File History…** (`git log --follow`, so renames are tracked; filter, open any commit's diff of that file, copy SHAs) and **Blame…** (current file including uncommitted edits, or as of any commit in the history).
- **File Explorer & Custom Compare A ↔ B:** Browse repository trees, diff against `HEAD` or branches, or compare arbitrary refs, working tree, or staged contents side-by-side in Monaco.
- **Quick Edits:** Make small edits to any text file in File Explorer, or to the working-tree side of a diff, and save with `Ctrl+S` / `⌘S`. Encoding (UTF-8, UTF-8 BOM, UTF-16, Windows-1252) and line endings are preserved byte-for-byte. Unsaved edits are never lost silently: switching files, staging, committing, switching workspace, closing a window, reloading or quitting asks **Save / Don't Save / Cancel**. If the file changed on disk (another program, or the same file open in another GitSangam window) you are asked before anything is overwritten. Binary, very large, missing and mixed-line-ending files stay read-only; **Open in external editor** handles bigger edits.
- **Repository Details:** Click the ⓘ next to a repo's branch (or right-click the repo → *Repository Details…*) to see its remote URLs, `user.name` / `user.email` and which config file each comes from, who a commit would be authored as, HEAD, upstream, location, branch/tag/stash counts, size, last fetch, notable settings and the full effective git config. Passwords and tokens are hidden, and everything is copyable.
- **HEAD Baseline Snapshots:** Click **Set Baseline** to snapshot `HEAD` SHAs across all discovered repos and review subsequent commits or diffs.
- **Theme & Font Customization:** Switch System / Light / Dark themes and configure UI and Monaco editor fonts & sizes.

## Run

```bash
npm install
npm run tauri dev      # Run in development
npm run tauri build    # Build native release binary / installer bundle
```

For frontend-only Vite hot-reload:

```bash
npm run dev
```

## Requirements

- **Git** must be installed and on your `PATH` (Git 2.25 or newer).
  - Windows: [Git for Windows](https://git-scm.com/download/win).
  - macOS: run `xcode-select --install`, or `brew install git`. GitSangam also finds Homebrew/MacPorts git when launched from Finder or the Dock.
- **Node.js** 20+ and **Rust** (`rustup` / `cargo` stable) to build from source.
  - Windows: Microsoft Visual Studio C++ Build Tools (Desktop development with C++) & WebView2 Runtime.
  - macOS: Xcode Command Line Tools (`xcode-select --install`).

## Desktop Shortcuts & Clean Build

### Windows & macOS Shortcuts

Create desktop and app-menu shortcuts (automatically builds the Tauri app if missing):

```bash
npm run shortcut                   # Desktop + Start Menu (Windows) or /Applications + Desktop alias (macOS)
npm run shortcut -- --build        # Force rebuild before creating/updating shortcuts
npm run shortcut -- --desktop      # Desktop shortcut/alias only
npm run shortcut -- --startmenu    # Start Menu shortcut only (Windows)
npm run shortcut -- --applications # Install into /Applications only (macOS)
```

### Clean Build

```bash
npm run clean                      # Remove dist and Rust build artifacts (src-tauri/target)
npm run clean -- --keep-rust       # Remove dist/ bundles while keeping Rust target cache
```

### macOS Notes

The `.app` bundle built locally under `src-tauri/target/release/bundle/macos/GitSangam.app` is unsigned by default, so the first launch may require right-click → **Open**.

You can open a workspace directly by passing a folder (`GitSangam <folder>`), or on macOS by dropping a folder onto the Dock icon.

## License

MIT — see [LICENSE](LICENSE).
