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
}

export type RunEvent =
  | { event: "started"; data: { pid: number | null; command: string } }
  | { event: "stdout"; data: { line: string } }
  | { event: "stderr"; data: { line: string } }
  | { event: "exit"; data: { code: number | null; cancelled: boolean } };
