# Multi Chat

> 한 번 물으면 여러 AI 코딩 CLI 가 나란히 답합니다 — Claude Code, Codex, Gemini CLI, Qwen Code 를 비롯한 16종을 동시에.
> macOS · Windows · Linux 데스크톱 앱 (Tauri + Next.js).

Ask several AI coding CLIs the same question at once and compare their answers side by side. The UI is in Korean.

Apache-2.0 · Maintained by MintSoft · 독립 프로젝트이며 Anthropic, OpenAI, Google, Alibaba, GitHub 등 각 CLI 제공사와 관계가 없습니다.

## 할 수 있는 것

- **동시 질문** — 아래 입력창에서 고른 에이전트들에게 한 번에 보내고, 답을 칸마다 나란히 봅니다. 누가 먼저 첫 출력을 냈고 누가 먼저 끝냈는지 질문 띠에 표시됩니다.
- **개별 질문** — 칸마다 따로 이어서 물을 수 있습니다. CLI 가 세션 이어가기를 지원하면 그 세션으로, 아니면 이전 대화를 붙여 보냅니다.
- **에이전트 선택** — 설정에서 목록에 보일 에이전트를 고르고, 설치되지 않은 CLI 는 버튼 하나로 설치합니다. 직접 만든 CLI 명령도 커스텀 에이전트로 추가할 수 있습니다.
- **프로젝트** — 폴더를 창에 끌어다 놓으면 그 폴더가 작업 폴더인 프로젝트가 됩니다. 추가 폴더를 더해 여러 디렉터리를 함께 다룰 수 있고, 지원하는 CLI 에는 `--add-dir` / `--include-directories` 로 넘깁니다.
- **대화 저장** — 프로젝트마다 여러 대화를 두고 사이드바에서 골라 다시 엽니다. 응답 중에도 다른 대화·프로젝트로 옮길 수 있고, 답변은 질문한 대화에 계속 쌓입니다.
- **권한 모드** — 읽기 전용 · 편집 허용 · 전체 자동 승인. 각 CLI 의 해당 플래그로 바꿔 실행합니다.
- **API 키** — 에이전트가 쓰는 환경 변수(API 키, 엔드포인트 등)를 앱에서 넣으면 OS 자격 증명 저장소(Windows 자격 증명 관리자, macOS 키체인, Secret Service)에 저장하고, 실행할 때만 해당 프로세스에 넘깁니다.

## 지원 에이전트

Claude Code · Codex · Gemini CLI · Qwen Code · Cursor CLI · Copilot CLI · OpenCode · Amp · Crush · Auggie · iFlow CLI · Droid · Continue · Grok CLI · Aider · Goose

기본으로 보이는 것은 Claude Code, Codex, Gemini CLI, Qwen Code 와 이 PC 에 설치된 CLI 입니다. CLI 자체는 앱에 들어 있지 않습니다 — 쓰는 것을 설치하거나 앱 설정에서 설치하세요. 각 CLI 의 로그인·요금은 그 CLI 의 것을 그대로 따릅니다.

## 설치

[Releases](https://github.com/mintsoft-opensource/multi-chat/releases) 에서 받습니다.

| OS | 파일 | 참고 |
|---|---|---|
| Windows | `.msi` 또는 `-setup.exe` | 코드 서명이 없어 SmartScreen 이 확인을 물을 수 있습니다 ("추가 정보" → "실행"). |
| macOS | `.dmg` (Apple silicon `aarch64`, Intel `x64`) | 공증되지 않았습니다. "손상됨"이라고 나오면 `xattr -cr "/Applications/Multi Chat.app"` 를 한 번 실행하세요. |
| Linux | `.AppImage`, `.deb`, `.rpm` | WebKitGTK 4.1 이 필요합니다. |

## 데이터는 어디에

- **대화 본문**: 앱 데이터 폴더의 `history/<대화 id>.json` (Windows `%APPDATA%\dev.multichat.desktop`, macOS `~/Library/Application Support/dev.multichat.desktop`, Linux `~/.local/share/dev.multichat.desktop`). 프로젝트 폴더에는 아무것도 만들지 않습니다.
- **설정·프로젝트·대화 목록**: 앱 WebView 의 localStorage.
- **API 키**: OS 자격 증명 저장소에만. 대화 파일·설정에는 들어가지 않습니다.
- 앱 자체는 어떤 서버로도 데이터를 보내지 않습니다. 네트워크를 쓰는 것은 사용자가 고른 CLI(질문을 각자의 방식으로 보냄)와, 설치 버튼을 눌렀을 때 실행되는 설치 명령(npm 등)뿐입니다.

## 직접 빌드

필요한 것: Node.js 22, Rust (stable), [Tauri 사전 요구 사항](https://tauri.app/start/prerequisites/).

```bash
npm ci
npm run app:dev     # 개발 실행
npm run app:build   # 설치 파일 만들기 (src-tauri/target/release/bundle)
```

브라우저에서 `npm run dev` 만 실행하면 CLI 없이 흉내 낸 답으로 화면을 확인하는 데모 모드로 뜹니다.

```bash
npx tsc --noEmit -p .   # 타입 검사
npx vitest run          # 프런트엔드 테스트
cd src-tauri && cargo test
```

## 라이선스

[Apache License 2.0](LICENSE)
