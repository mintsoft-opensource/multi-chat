/** 에이전트에게 허용할 권한. */
export type Permission = "safe" | "edit" | "full";

/** 백엔드 detect_agents 결과. */
export interface AgentStatus {
  id: string;
  installed: boolean;
  path: string | null;
  version: string | null;
  error: string | null;
}

export interface ProcessRequest {
  runId: string;
  program: string;
  exePath: string | null;
  args: string[];
  stdin: string | null;
  cwd: string | null;
  /** OS 자격 증명 저장소에서 꺼내 이 프로세스에만 넣을 환경 변수 이름. */
  envKeys: string[];
}

export interface SecretStatus {
  name: string;
  /** 앱(OS 자격 증명 저장소)에 저장돼 있는지. */
  stored: boolean;
  /** 비밀 값은 끝 4자리만, 아니면 전체. */
  preview: string | null;
  /** 앱 밖(시스템·사용자 환경 변수)에 값이 있는지. */
  system: boolean;
  /** 저장소를 읽지 못한 이유 (잠긴 키체인 등) — "저장된 값 없음"이 아니다. */
  error?: string | null;
}

/** 작업 폴더 분리(git worktree): workspace_prepare 결과. */
export interface WorkspaceInfo {
  /** 이 대화·에이전트의 worktree 루트 (capture·diff·apply 에 넘긴다). */
  root: string;
  /** CLI 를 띄울 폴더 — 원래 작업 폴더가 저장소 안 하위 폴더면 worktree 안의 같은 하위 폴더. */
  dir: string;
  /** 실행 직전 worktree 의 커밋 — 이 턴의 변경을 견줄 기준. */
  head: string;
  /** 이어 쓰는 worktree 에 앞 턴에서 기록하지 못한 변경이 남아 있다 — 이번 턴의 변경에 함께 들어간다. 없으면 필드도 없다. */
  carried?: true;
  /**
   * worktree 를 새로 만들 때 원래 폴더에서 옮기지 못한 큰 새 파일(WORKSPACE_SKIP_LIMIT 초과)의 경로.
   * 새로 만들 때만, 있을 때만 온다.
   */
  skipped?: string[];
}

/** workspace_sync 결과: 원래 폴더에 맞춘 worktree 수와, 원래 폴더에서 옮기지 못한 큰 새 파일(있을 때만). */
export interface WorkspaceSync {
  synced: number;
  skipped?: string[];
}

/** worktree 에서 바뀐 파일 하나. added·removed 는 바이너리면 null. */
export interface FileChange {
  path: string;
  /** 이름 바꾼 파일(R)의 옛 경로. R 일 때만 온다 — 적용할 파일은 새 경로(path)로 고르고, 백엔드가 옛 경로도 함께 옮긴다. */
  oldPath?: string;
  /** A 추가 · M 수정 · D 삭제 · R 이름 바꿈 */
  status: "A" | "M" | "D" | "R";
  added: number | null;
  removed: number | null;
  /**
   * 턴이 끝났을 때 이 파일의 내용을 가리키는 값 — 다른 에이전트의 같은 파일과 결과가 같은지 견줄 때만 쓴다.
   * 지운 파일과 예전 기록에는 없다.
   */
  blob?: string;
}

/**
 * workspace_test 요청 — 에이전트 작업 폴더(root) 안의 원래 폴더(source) 자리에서 테스트 명령을 돌린다 (원래 폴더가 저장소의
 * 하위 폴더면 사본의 같은 하위 폴더). 출력은 RunEvent 로, cancel_run(runId) 로 중지. 화면 토큰(owner)은 bridge 가 붙인다.
 */
export interface TestRequest {
  runId: string;
  source: string;
  root: string;
  command: string;
}

/**
 * agent_auth_status 결과 — 로그인 상태 확인 명령의 종료 코드와 표준 출력. `code` 가 null 이면 신호로 끝난 것이다.
 * 시간 초과(20초)·실행 실패는 백엔드 오류라 래퍼(agentAuthStatus)가 결과 전체를 null 로 돌려준다.
 */
export interface AuthProbeResult {
  code: number | null;
  stdout: string;
}

/** 백엔드가 보내는 앱 알림 줄 머리 (runner.rs 와 같음) — 테스트 출력에 앱이 직접 적는 줄에도 붙인다. */
export const APP_NOTICE = "[multi-chat] ";

/** 백엔드 오류 글의 머리 표식 ([not-git] 등)과 그 앞의 "Error: " 를 뗀다 — 화면에는 설명만 보인다. */
export const untag = (msg: string) => msg.replace(/^(?:Error:\s*)?\[[a-z-]+\]\s*/i, "");

/**
 * workspace_capture 가 기록에서 빼는 새 파일의 크기 한도(바이트) — 백엔드 workspace.rs 의 UNTRACKED_FILE_LIMIT 과 같은 값.
 * 화면이 "얼마보다 큰 파일이 빠졌는지"를 적을 때만 쓴다.
 */
export const WORKSPACE_SKIP_LIMIT = 50 * 1024 * 1024;

/** workspace_capture 결과 — 턴이 끝난 뒤의 worktree 상태를 커밋으로 남긴 것. */
export interface WorkspaceCapture {
  head: string;
  files: FileChange[];
  /**
   * 너무 커서(WORKSPACE_SKIP_LIMIT 초과) 기록에서 뺀 새 파일의 경로 — 에이전트 작업 폴더에만 남고 원래 폴더에는
   * 적용되지 않는다. 뺀 파일이 없으면 필드 자체가 없다.
   */
  skipped?: string[];
}

/** workspace_link 결과. */
export interface WorkspaceLinks {
  /** 이번에 연결했거나 이미 연결돼 있는 경로 (원래 폴더 기준, `/` 로 이은 꼴). */
  linked: string[];
  /**
   * 올바르지 않아(절대 경로·저장소 밖·원래 폴더 자신이나 그 위 등) 건너뛴 항목마다 그 까닭 한 줄 (지금 언어). 나머지는
   * 그대로 연결한다. 없으면 필드 자체가 없다.
   */
  skipped?: string[];
}

/** workspace_diff 결과 — 너무 길면 백엔드가 잘라 보낸다. */
export interface WorkspaceDiff {
  text: string;
  truncated: boolean;
}

/** 한 파일을 두 에이전트가 어떻게 다르게 남겼는지 (왼쪽 결과 → 오른쪽 결과). */
export interface WorkspaceCompare extends WorkspaceDiff {
  /** 두 턴이 같은 내용에서 시작했는지. 아니면 차이에 이 질문 전부터 다르던 것도 들어 있다. */
  sameBase: boolean;
}

/** 견줄 한쪽 — 한 에이전트의 한 턴. */
export interface WorkspaceSide {
  root: string;
  base: string;
  head: string;
}

/** 첨부 파일 — 백엔드가 앱의 첨부 폴더로 복사해 둔 사본. path 는 그 사본의 절대 경로. */
export interface Attachment {
  path: string;
  /** 원래 파일 이름 (표시용). */
  name: string;
  /** 바이트. */
  size: number;
  kind: "image" | "file";
}

export type RunEvent =
  | { event: "started"; data: { pid: number | null; command: string } }
  | { event: "stdout"; data: { line: string } }
  | { event: "stderr"; data: { line: string } }
  | { event: "exit"; data: { code: number | null; cancelled: boolean } };
