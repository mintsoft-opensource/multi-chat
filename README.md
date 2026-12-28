# Multi Chat

> 한 번 물으면 여러 AI 코딩 CLI 가 나란히 답합니다 — Claude Code, Codex, Gemini CLI, Qwen Code 를 비롯한 16종을 동시에.
> macOS · Windows · Linux 데스크톱 앱 (Tauri + Next.js).

Ask several AI coding CLIs the same question at once and compare their answers side by side. Korean and English UI — see [English](#english) below.

Apache-2.0 · Maintained by MintSoft · 독립 프로젝트이며 Anthropic, OpenAI, Google, Alibaba, GitHub 등 각 CLI 제공사와 관계가 없습니다.

## 할 수 있는 것

- **동시 질문** — 아래 입력창에서 고른 에이전트들에게 한 번에 보내고, 답을 칸마다 나란히 봅니다. 누가 먼저 첫 출력을 냈고 누가 먼저 끝냈는지 질문 띠에 표시됩니다.
- **개별 질문** — 칸마다 따로 이어서 물을 수 있습니다. CLI 가 세션 이어가기를 지원하면 그 세션으로, 아니면 이전 대화를 붙여 보냅니다.
- **에이전트 선택** — 설정에서 목록에 보일 에이전트를 고르고, 설치되지 않은 CLI 는 버튼 하나로 설치합니다. 직접 만든 CLI 명령도 커스텀 에이전트로 추가할 수 있습니다.
- **프로젝트** — 폴더를 창에 끌어다 놓으면 그 폴더가 작업 폴더인 프로젝트가 됩니다. 추가 폴더를 더해 여러 디렉터리를 함께 다룰 수 있고, 지원하는 CLI 에는 `--add-dir` / `--include-directories` 로 넘깁니다.
- **대화 저장** — 프로젝트마다 여러 대화를 두고 사이드바에서 골라 다시 엽니다. 응답 중에도 다른 대화·프로젝트로 옮길 수 있고, 답변은 질문한 대화에 계속 쌓입니다.
- **답 비교** — 두 답을 골라 **차이 보기**로 다른 곳만 짚어 보고, 마음에 드는 답에 **좋은 답** 표시를 하고, 한 에이전트에게 다른 답들을 보내 **합쳐 정리하기**(어긋나는 곳 지적 + 최종 답 하나)를 맡깁니다. 응답 시간 막대에 누가 먼저 끝냈는지와 중지·오류가 표시됩니다.
- **서로 검토** — 한 질문의 답을 에이전트끼리 서로 읽고 틀린 곳·빠진 곳을 짚은 뒤 고친 답을 내게 합니다. 결과는 새 질문의 답으로 나란히 나옵니다.
- **작업 폴더 분리** — 프로젝트에서 켜면 에이전트마다 자기 사본(git worktree)에서 파일을 고쳐 서로의 변경이 섞이지 않습니다. 답마다 바뀐 파일과 차이를 보고, 고른 파일만 원래 폴더에 적용합니다. git 저장소에서만 되고, 아니면 원래 폴더에서 함께 실행합니다.
- **에이전트별 테스트 비교** — 테스트 명령(예: `npm test`)을 정해 두면 에이전트 작업 폴더마다 실행해 누구의 변경이 통과하는지 나란히 봅니다. 원래 폴더의 `node_modules` 등은 복사하지 않고 연결합니다 — 그 안에 쓰면 원래 폴더의 것이 바뀝니다.
- **파일·이미지 첨부** — 첨부 단추, 끌어다 놓기, 이미지 붙여넣기로 질문에 붙입니다 (최대 10개, 하나에 20 MB).
- **자주 쓰는 질문** — 입력한 글이나 보낸 질문을 저장해 두고, 빈 입력창에서 `/` 를 쳐서 다시 넣습니다.
- **완료 알림·상태 배지** — 창을 보고 있지 않을 때 답이 모두 오면 시스템 알림으로 알리고, 로그인이 필요하거나 사용 한도에 걸린 에이전트에는 배지를 붙입니다.
- **검색·내보내기** — 사이드바에서 모든 대화의 제목과 본문을 검색하고(Ctrl/⌘+K), 대화를 마크다운 파일로 내보냅니다.
- **자동 업데이트** — 새 버전이 나오면 알려 주고, 서명을 확인한 뒤 내려받아 설치하고 다시 띄웁니다 (0.0.2 부터).
- **한국어·영어 화면** — 설정에서 고르거나, 시스템 언어를 따릅니다.
- **권한 모드** — 읽기 전용 · 편집 허용 · 전체 자동 승인. 각 CLI 의 해당 플래그로 바꿔 실행합니다.
- **API 키** — 에이전트가 쓰는 환경 변수(API 키, 엔드포인트 등)를 앱에서 넣으면 OS 자격 증명 저장소(Windows 자격 증명 관리자, macOS 키체인, Secret Service)에 저장하고, 실행할 때만 해당 프로세스에 넘깁니다.

## 지원 에이전트

Claude Code · Codex · Gemini CLI · Qwen Code · Cursor CLI · Copilot CLI · OpenCode · Amp · Crush · Auggie · iFlow CLI · Droid · Continue · Grok CLI · Aider · Goose

기본으로 보이는 것은 Claude Code, Codex, Gemini CLI, Qwen Code 와 이 PC 에 설치된 CLI 입니다. Qwen Code 는 2026-04-15 에 무료 OAuth 사용이 끝나, API 키(Coding Plan·OpenRouter 등)를 설정에서 넣어야 합니다. CLI 자체는 앱에 들어 있지 않습니다 — 쓰는 것을 설치하거나 앱 설정에서 설치하세요. 각 CLI 의 로그인·요금은 그 CLI 의 것을 그대로 따릅니다.

## 설치

[Releases](https://github.com/mintsoft-opensource/multi-chat/releases) 에서 받습니다.

| OS | 파일 | 참고 |
|---|---|---|
| Windows | `.msi` 또는 `-setup.exe` | 코드 서명이 없어 SmartScreen 이 확인을 물을 수 있습니다 ("추가 정보" → "실행"). |
| macOS | `.dmg` (Apple silicon `aarch64`, Intel `x64`) | 공증되지 않았습니다. "손상됨"이라고 나오면 `xattr -cr "/Applications/Multi Chat.app"` 를 한 번 실행하세요. |
| Linux | `.AppImage`, `.deb`, `.rpm` | WebKitGTK 4.1 이 필요합니다. |

## 데이터는 어디에

- **대화 본문**: 앱 데이터 폴더의 `history/<대화 id>.json` (Windows `%APPDATA%\dev.multichat.desktop`, macOS `~/Library/Application Support/dev.multichat.desktop`, Linux `~/.local/share/dev.multichat.desktop`). 대화는 프로젝트 폴더에 저장하지 않습니다.
- **첨부 파일·에이전트 작업 폴더**: 앱 로컬 데이터 폴더의 `attachments/` 와 `worktrees/` (Windows `%LOCALAPPDATA%\dev.multichat.desktop`, macOS·Linux 는 위와 같은 폴더). 첨부는 원본의 사본입니다.
- **작업 폴더 분리를 켰을 때**: 프로젝트 저장소의 `.git` 에 worktree 등록 정보와 내부 스냅숏(커밋하지 않은 수정, git 이 무시하지 않는 새 파일 포함)이 기록됩니다. 앱이 원래 폴더의 파일을 고치는 것은 변경을 **적용**할 때뿐입니다. 꺼 두면 에이전트가 원래 폴더의 파일을 직접 고칩니다.
- **설정·프로젝트·대화 목록·자주 쓰는 질문**: 앱 WebView 의 localStorage.
- **API 키**: OS 자격 증명 저장소에만. 대화 파일·설정에는 들어가지 않습니다.
- 앱 자체는 대화·설정·키를 어떤 서버로도 보내지 않습니다. 네트워크를 쓰는 것은 다음뿐입니다.
  - 사용자가 고른 CLI (질문을 각자의 방식으로 보냄). 앱을 켤 때 설치된 Claude Code·Codex·Qwen Code 는 로그인 상태 확인 명령도 한 번 실행합니다
  - 설치 버튼을 눌렀을 때 실행되는 설치 명령 (npm 등)
  - 새 버전 확인: GitHub 릴리스의 `latest.json` 을 내려받습니다 (앱 시작 때와 실행 중 6시간마다, 설정에서 직접 확인할 때). 보내는 것은 일반적인 HTTP 요청뿐이고, 업데이트 파일은 서명을 확인한 뒤에만 설치됩니다.

## 직접 빌드

필요한 것: Node.js 22, Rust (stable), [Tauri 사전 요구 사항](https://tauri.app/start/prerequisites/).

```bash
npm ci
npm run app:dev     # 개발 실행
npm run app:build   # 설치 파일 만들기 (src-tauri/target/release/bundle)
```

`app:build` 는 자동 업데이트 파일(`.sig`)에 서명하므로 서명 키가 있어야 합니다: `TAURI_SIGNING_PRIVATE_KEY=<키 파일 경로>` (암호가 없으면 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""` 도 함께). 키 없이 설치 파일만 만들려면 `npm run app:build -- --no-sign`.

브라우저에서 `npm run dev` 만 실행하면 CLI 없이 흉내 낸 답으로 화면을 확인하는 데모 모드로 뜹니다.

```bash
npx tsc --noEmit -p .   # 타입 검사
npx vitest run          # 프런트엔드 테스트
cd src-tauri && cargo test
```

## 라이선스

[Apache License 2.0](LICENSE)

## English

Multi Chat sends one question to several AI coding CLIs at once (Claude Code, Codex, Gemini CLI, Qwen Code and 12 more) and shows the answers side by side, one panel per agent.

- **Ask all, or one** — broadcast a question to the agents you pick, then follow up with each agent separately (native session resume where the CLI supports it).
- **Compare** — diff two answers, mark the best answer, or ask one agent to merge the other answers into a single reviewed answer.
- **Cross-review** — have the agents read each other's answers, point out what is wrong or missing, and write a corrected answer.
- **Separate work folders** — in a git repository, each agent can work in its own copy (git worktree). Review the changes per answer and apply only the files you pick to the original folder.
- **Test comparison** — run your test command in each agent's work folder and see whose changes pass. Folders such as `node_modules` are linked, not copied, so writes inside them change the originals.
- **Attachments, saved questions, notifications** — attach files or paste images (up to 10, 20 MB each), type `/` in an empty input box to reuse a saved question, and get a system notification when all answers are in. Agents that need a login or hit a usage limit get a badge.
- **Projects and chats** — drop folders onto the window to make a project (one or more working folders), keep many saved chats per project, and switch freely while answers are still streaming.
- **Search and export** — full-text search across chats (Ctrl/⌘+K) and Markdown export.
- **Agents** — choose which agents appear, install missing CLIs with one click, add your own CLI as a custom agent; permission modes: read-only, allow edits, full auto.
- **API keys** stay in the OS credential store and are passed only to the process that needs them.
- **Auto-update** (from 0.0.2) with signed update files, and a **Korean or English UI**.
- **Local data** — chats, attachments and agent work folders live in the app's data folders. With separate work folders on, the app also records worktree entries and internal snapshots (including uncommitted changes and new files git doesn't ignore) in the project's `.git`.

Download the installer for Windows, macOS or Linux from [Releases](https://github.com/mintsoft-opensource/multi-chat/releases). The installers are not code-signed: on Windows confirm the SmartScreen prompt ("More info" → "Run anyway"); on macOS, if the app is reported as damaged, run `xattr -cr "/Applications/Multi Chat.app"` once. The CLIs themselves are not bundled; each CLI keeps its own login and billing (Qwen Code's free OAuth tier ended on 2026-04-15, so it needs an API key). The app sends nothing about your chats, settings or keys to any server — only the CLIs you run, the install commands you start, and the update check (GitHub release `latest.json`) use the network.
