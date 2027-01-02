<div align="center">

<img src="src-tauri/icons/128x128.png" width="88" alt="Multi Chat">

# Multi Chat

**Ask once, and several AI coding CLIs answer side by side**

[![Release](https://img.shields.io/github/v/release/mintsoft-opensource/multi-chat)](https://github.com/mintsoft-opensource/multi-chat/releases/latest)
[![CI](https://github.com/mintsoft-opensource/multi-chat/actions/workflows/ci.yml/badge.svg)](https://github.com/mintsoft-opensource/multi-chat/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/mintsoft-opensource/multi-chat)](LICENSE)

[**Download**](https://github.com/mintsoft-opensource/multi-chat/releases/latest) · [Getting started](#getting-started) · [Features](#features) · [한국어](README.md)

<img src="docs/demo.gif" alt="Two agents fix a failing test, their changes are tested side by side, and one change is applied">

<sub>Recorded with the real Claude Code and Codex CLIs, using the Korean UI. Waiting time is sped up or cut. [Full-quality video](docs/demo.mp4)</sub>

</div>

Multi Chat is a desktop app that sends the same question to Claude Code, Codex, Gemini CLI, Qwen Code and 12 more CLIs at once. Compare their answers and code changes, then keep only what you like. It runs on macOS, Windows and Linux, and uses the logins and plans you already have. The UI is available in English and Korean.

## Getting started

1. Install it from [Releases](https://github.com/mintsoft-opensource/multi-chat/releases/latest). If your system shows a warning on first launch, see [Install](#install).
2. Drop your project folder onto the window. Installed CLIs are found automatically; you can install missing ones from the settings.
3. Type a question and press Enter.

To have agents change code as in the video, switch the permission to **Allow edits** and turn on **Separate folders** in the top bar. The test command (such as `npm test`) is set in the Separate folders menu.

## Features

### Ask and compare

![Answers and test results from Claude Code and Codex side by side](docs/compare.png)

- **Ask all, or one** — send a question to the agents you pick, or follow up with just one. The CLI's own session is resumed where supported; otherwise earlier messages are included.
- **Diff and best answer** — see only where two answers differ, and mark the one you prefer.
- **Merge** — ask one agent to point out where the answers disagree and write a single final answer.
- **Cross-review** — agents read each other's answers, point out what is wrong or missing, and write a corrected answer. With separate work folders, they also read each other's code diffs and say whose changes to apply (Merge does this too).

### Choose code changes

![Reviewing an agent's changes and picking files to apply](docs/changes.png)

- **Separate work folders** — each agent edits its own copy (git worktree), so changes never mix. This needs a git repository; elsewhere agents run together in the original folder.
- **Apply what you pick** — review the changes in each answer and apply only the files you choose.
- **Undo apply** — take applied changes back out of the original folder, all at once or one file at a time. If you've since edited the same lines, nothing is touched and you're told why.
- **Compare changes** — see in one table which agent changed which file, and view the difference between two agents' versions of the same file.
- **Test comparison** — run your tests in each agent's work folder and see whose changes pass. Tests can also run automatically after the answers, and Cross-review gets the results. `node_modules` is linked, not copied, so writes inside it change the original.
- **Permission modes** — read-only, allow edits or full auto, mapped to each CLI's own flags. In read-only mode Codex runs in its read-only sandbox; other CLIs follow their default confirmation. CLIs that can't receive a permission level, such as OpenCode and Goose, are listed under Permissions in settings.

### Everyday use

- **Projects and chats** — keep several folders and chats per project, and switch while answers are still streaming.
- **Attachments** — drop files or paste images (up to 10, 20 MB each).
- **Frequent questions** — save them and type `/` in an empty input box to reuse one.
- **Search and export** — search every chat (Ctrl/⌘+K) and export to Markdown.
- **Notifications and badges** — get notified when all answers are in, and see which agents need a login or hit a usage limit.
- **Shortcuts** — Ctrl/⌘+L goes to the message box for all agents, F6 to the next answer pane.
- **Custom agents** — add your own CLI command.
- **API keys** — kept only in the OS credential store and passed only to the process that uses them.
- **Signed auto-updates**

## Supported agents

Claude Code · Codex · Gemini CLI · Qwen Code · Cursor CLI · Copilot CLI · OpenCode · Amp · Crush · Auggie · iFlow CLI · Droid · Continue · Grok CLI · Aider · Goose

The CLIs are not bundled, and each keeps its own login and billing. Qwen Code's free OAuth tier ended on 2026-04-15, so it needs an API key.

## Install

Download from [Releases](https://github.com/mintsoft-opensource/multi-chat/releases/latest).

| OS | File | Notes |
|---|---|---|
| Windows | `.msi` or `-setup.exe` | Not code-signed. If SmartScreen asks, choose "More info" → "Run anyway". |
| macOS | `.dmg` (`aarch64` for Apple silicon, `x64` for Intel) | Not notarized. If macOS says the app is damaged, run `xattr -cr "/Applications/Multi Chat.app"` once. |
| Linux | `.AppImage`, `.deb`, `.rpm` | Needs WebKitGTK 4.1. |

## Where your data lives

- **Chats, attachments and agent work folders** are in the app's data folders: `%APPDATA%\dev.multichat.desktop` and `%LOCALAPPDATA%\dev.multichat.desktop` on Windows, `~/Library/Application Support/dev.multichat.desktop` on macOS, `~/.local/share/dev.multichat.desktop` on Linux.
- **With separate work folders on**, the app also records worktree entries and internal snapshots in the project's `.git`. Snapshots include uncommitted changes and new files git doesn't ignore.
- **API keys** are only in the OS credential store.
- **The app sends no chats, settings or keys to any server.** Only the CLIs you run, the install commands you start and the update check use the network. On launch, installed Claude Code, Codex and Qwen Code CLIs are also asked for their login status.

## Build from source

You need Node.js 22, stable Rust and the [Tauri prerequisites](https://tauri.app/start/prerequisites/).

```bash
npm ci
npm run app:dev                   # run in development
npm run app:build -- --no-sign    # build installers without an update signing key
```

`npm run dev` alone opens a browser demo with simulated answers.

## License

[Apache License 2.0](LICENSE) · Maintained by MintSoft

This is an independent project, not affiliated with Anthropic, OpenAI, Google, Alibaba, GitHub or any other CLI vendor.
