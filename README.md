<div align="center">

<img src="src-tauri/icons/128x128.png" width="88" alt="Multi Chat">

# Multi Chat

**한 번 물으면 여러 AI 코딩 CLI 가 나란히 답합니다**

[![Release](https://img.shields.io/github/v/release/mintsoft-opensource/multi-chat)](https://github.com/mintsoft-opensource/multi-chat/releases/latest)
[![CI](https://github.com/mintsoft-opensource/multi-chat/actions/workflows/ci.yml/badge.svg)](https://github.com/mintsoft-opensource/multi-chat/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/mintsoft-opensource/multi-chat)](LICENSE)

[**다운로드**](https://github.com/mintsoft-opensource/multi-chat/releases/latest) · [시작하기](#시작하기) · [기능](#기능) · [English](README.en.md)

<img src="docs/demo.gif" alt="실패하는 테스트를 두 에이전트에게 고치게 하고, 테스트로 견준 뒤 한쪽 변경을 적용하는 화면">

<sub>실제 Claude Code 와 Codex 로 녹화했습니다. 답을 기다리는 구간은 빨리 감거나 잘랐습니다. [고화질 영상](docs/demo.mp4)</sub>

</div>

Claude Code, Codex, Gemini CLI, Qwen Code 를 비롯한 CLI 16종에 같은 질문을 동시에 보내고, 답과 코드 변경을 견줘 마음에 드는 것만 가져오는 데스크톱 앱입니다. macOS · Windows · Linux 에서 돌고, 이미 쓰는 CLI 의 로그인과 요금제를 그대로 씁니다.

## 시작하기

1. [Releases](https://github.com/mintsoft-opensource/multi-chat/releases/latest) 에서 받아 설치합니다. 처음 열 때 경고가 나오면 [설치](#설치)를 보세요.
2. 작업할 폴더를 창에 끌어다 놓습니다. 설치된 CLI 는 자동으로 찾고, 없는 것은 설정에서 설치합니다.
3. 질문을 쓰고 Enter 를 누릅니다.

위 영상처럼 코드를 고치게 하려면 상단 바에서 권한을 **편집 허용**으로 바꾸고 **폴더 분리**를 켜세요. 테스트 명령(예: `npm test`)도 폴더 분리 메뉴에서 정합니다.

## 기능

### 묻고 견주기

![Claude Code 와 Codex 의 답과 테스트 결과를 나란히 견주는 화면](docs/compare.png)

- **동시 질문** — 고른 에이전트들에게 한 번에 보내고 칸마다 나란히 봅니다. 누가 먼저 끝냈는지 시간 막대로 보입니다.
- **개별 질문** — 한 에이전트에게만 이어서 묻습니다. CLI 가 지원하면 그 세션을 잇고, 아니면 이전 대화를 붙여 보냅니다.
- **차이 보기 · 좋은 답** — 두 답의 다른 곳만 짚어 보고, 마음에 드는 답에 표시합니다.
- **합쳐 정리하기** — 한 에이전트에게 다른 답들을 보내 어긋나는 곳을 짚고 최종 답 하나로 정리하게 합니다.
- **서로 검토** — 에이전트끼리 서로의 답을 읽고 틀린 곳과 빠진 곳을 짚은 뒤 고친 답을 냅니다. 작업 폴더를 분리했으면 서로가 바꾼 코드의 차이까지 읽고 어느 변경을 적용할지 권합니다 (합쳐 정리하기도 같습니다).

### 코드 변경 고르기

![에이전트가 바꾼 파일의 차이를 보고 적용할 파일을 고르는 화면](docs/changes.png)

- **작업 폴더 분리** — 에이전트마다 자기 사본(git worktree)에서 고쳐 서로의 변경이 섞이지 않습니다. git 저장소에서만 되고, 아니면 원래 폴더에서 함께 실행합니다.
- **골라 적용** — 답마다 바뀐 파일과 차이를 보고, 고른 파일만 원래 폴더에 적용합니다.
- **적용 되돌리기** — 적용한 변경을 한꺼번에, 또는 파일 하나씩 원래 폴더에서 되돌립니다. 적용한 뒤 같은 곳을 직접 고쳤다면 되돌리지 않고 알립니다.
- **변경 견주기** — 어느 에이전트가 어느 파일을 바꿨는지 한 표로 보고, 여럿이 바꾼 파일은 두 결과의 차이를 바로 봅니다.
- **테스트 비교** — 에이전트 작업 폴더마다 테스트를 돌려 누구의 변경이 통과하는지 나란히 봅니다. 답이 끝나면 자동으로 돌게 할 수도 있고, 결과는 서로 검토에도 들어갑니다. 원래 폴더의 `node_modules` 는 복사하지 않고 연결하므로, 그 안에 쓰면 원래 폴더의 것이 바뀝니다.
- **권한 모드** — 읽기 전용 · 편집 허용 · 전체 자동 승인. 각 CLI 의 해당 플래그로 바꿔 실행합니다. 읽기 전용에서 Codex 는 읽기 전용 샌드박스로 돌고, 다른 CLI 는 자기 기본 확인을 따릅니다. OpenCode·Goose 처럼 권한 단계를 전달할 수 없는 CLI 는 설정의 권한에 표시합니다.

### 편하게 쓰기

- **프로젝트와 대화** — 프로젝트마다 여러 폴더와 대화를 둡니다. 응답 중에 다른 대화로 옮겨도 답은 계속 쌓입니다.
- **첨부** — 파일과 이미지를 끌어다 놓거나 붙여넣습니다 (최대 10개, 하나에 20 MB).
- **자주 쓰는 질문** — 저장해 두고 빈 입력창에서 `/` 로 다시 넣습니다.
- **검색 · 내보내기** — 모든 대화를 검색하고(Ctrl/⌘+K) 마크다운으로 내보냅니다.
- **알림 · 상태 배지** — 창을 보고 있지 않을 때 답이 모두 오면 알리고, 로그인이 필요하거나 한도에 걸린 에이전트를 표시합니다.
- **단축키** — Ctrl/⌘+L 은 모두에게 보내는 입력창, F6 은 다음 답변 칸으로 갑니다.
- **커스텀 에이전트** — 직접 만든 CLI 명령도 추가합니다.
- **API 키** — OS 자격 증명 저장소에만 두고, 실행할 때 그 키를 쓰는 프로세스에만 넘깁니다.
- **자동 업데이트** · **한국어·영어 화면**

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

## 데이터는 어디에 저장되나요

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

[Apache License 2.0](LICENSE) · Maintained by MintSoft

독립 프로젝트이며 Anthropic, OpenAI, Google, Alibaba, GitHub 등 각 CLI 제공사와 관계가 없습니다.
