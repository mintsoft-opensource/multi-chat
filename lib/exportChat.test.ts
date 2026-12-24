import { describe, expect, it } from "vitest";
import { chatToMarkdown, exportFileName, type ExportInput } from "./exportChat";
import type { Round, Turn } from "./store";

const turn = (id: string, agentId: string, over: Partial<Turn> = {}): Turn => ({
  id,
  agentId,
  prompt: "q",
  text: `${agentId} 의 답`,
  activities: [],
  warnings: [],
  stderr: [],
  raw: [],
  status: "done",
  startedAt: 1000,
  endedAt: 3500,
  ...over,
});
const round = (id: string, over: Partial<Round> = {}): Round => ({
  id,
  seq: 1,
  prompt: "테스트는 어떻게 실행해?",
  agentIds: ["claude", "codex"],
  startedAt: 1000,
  ...over,
});
const NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", qwen: "Qwen Code" };
const input = (over: Partial<ExportInput> = {}): ExportInput => ({
  title: "테스트 실행 방법",
  createdAt: 1000,
  updatedAt: 9000,
  project: { name: "api", dirs: ["D:\\api", "D:\\shared"] },
  session: { conversations: {}, rounds: [] },
  agentName: (id) => NAMES[id] ?? id,
  formatTime: (ms) => `T${ms}`,
  ...over,
});

describe("마크다운 내보내기", () => {
  it("제목 · 날짜 · 프로젝트 폴더를 머리에 적는다", () => {
    const md = chatToMarkdown(input());
    expect(md.startsWith("# 테스트 실행 방법\n")).toBe(true);
    expect(md).toContain("- 만든 날: T1000");
    expect(md).toContain("- 마지막 질문: T9000");
    expect(md).toContain("- 프로젝트: api");
    expect(md).toContain("- 작업 폴더: `D:\\api`");
    expect(md).toContain("- 추가 폴더: `D:\\shared`");
    expect(md).toContain("_(아직 질문이 없는 대화입니다)_");
  });

  it("질문마다 에이전트별 답변을 이름 · 모델 · 걸린 시간 · 좋은 답 표시와 함께 적는다", () => {
    const md = chatToMarkdown(
      input({
        session: {
          rounds: [round("r1", { best: "codex" })],
          conversations: {
            claude: {
              sessionId: "s",
              turns: [turn("t1", "claude", { roundId: "r1", model: "sonnet", outputTokens: 1234, costUsd: 0.0123 })],
            },
            codex: { sessionId: null, turns: [turn("t2", "codex", { roundId: "r1", endedAt: 2000 })] },
          },
        },
      }),
    );
    expect(md).toContain("- 에이전트: Claude Code, Codex");
    expect(md).toContain("## 질문 1\n\n> 테스트는 어떻게 실행해?");
    expect(md).toContain("### Claude Code\n\n_모델 sonnet · 2.5초 · 1,234 토큰 · $0.0123_\n\nclaude 의 답");
    expect(md).toContain("### Codex ★ 좋은 답\n\n_1.0초_\n\ncodex 의 답");
    // 라운드에 보낸 순서대로
    expect(md.indexOf("### Claude Code")).toBeLessThan(md.indexOf("### Codex"));
  });

  it("여러 줄 질문은 줄마다 인용으로 적는다", () => {
    const md = chatToMarkdown(
      input({
        session: {
          rounds: [round("r1", { prompt: "첫 줄\n\n셋째 줄", agentIds: ["claude"] })],
          conversations: { claude: { sessionId: null, turns: [turn("t1", "claude", { roundId: "r1" })] } },
        },
      }),
    );
    expect(md).toContain("> 첫 줄\n>\n> 셋째 줄");
  });

  it("한 에이전트에게만 이어서 물은 것은 바로 앞 질문 아래에, 시간 순서대로 둔다", () => {
    const md = chatToMarkdown(
      input({
        session: {
          rounds: [round("r1"), round("r2", { seq: 2, prompt: "두 번째 질문", startedAt: 5000 })],
          conversations: {
            claude: {
              sessionId: null,
              turns: [
                turn("t1", "claude", { roundId: "r1" }),
                turn("t3", "claude", { prompt: "더 자세히", text: "자세한 답", startedAt: 3000, endedAt: 4000 }),
                turn("t4", "claude", { roundId: "r2", startedAt: 5000, endedAt: 6000, text: "둘째 답" }),
              ],
            },
            codex: {
              sessionId: null,
              turns: [
                turn("t2", "codex", { roundId: "r1" }),
                turn("t5", "codex", { roundId: "r2", startedAt: 5000, endedAt: 6000 }),
                turn("t6", "codex", { prompt: "마지막 확인", text: "확인했습니다", startedAt: 7000, endedAt: 8000 }),
              ],
            },
          },
        },
      }),
    );
    const at = (s: string) => {
      const i = md.indexOf(s);
      expect(i, s).toBeGreaterThanOrEqual(0);
      return i;
    };
    expect(at("## 질문 1")).toBeLessThan(
      at("### Claude Code에게만 이어서 물음\n\n> 더 자세히\n\n_1.0초_\n\n자세한 답"),
    );
    expect(at("자세한 답")).toBeLessThan(at("## 질문 2\n\n> 두 번째 질문"));
    expect(at("## 질문 2")).toBeLessThan(at("### Codex에게만 이어서 물음\n\n> 마지막 확인"));
  });

  it("첫 질문보다 앞서 한 에이전트에게만 물은 것은 '개별 질문'으로 모은다", () => {
    const md = chatToMarkdown(
      input({
        session: {
          rounds: [round("r1", { startedAt: 5000, agentIds: ["claude"] })],
          conversations: {
            claude: {
              sessionId: null,
              turns: [
                turn("t0", "claude", { prompt: "먼저 물은 것", startedAt: 100, endedAt: 200 }),
                turn("t1", "claude", { roundId: "r1", startedAt: 5000, endedAt: 6000 }),
              ],
            },
          },
        },
      }),
    );
    expect(md.indexOf("## 개별 질문")).toBeLessThan(md.indexOf("## 질문 1"));
    expect(md).toContain("### Claude Code에게만 이어서 물음\n\n> 먼저 물은 것");
  });

  it("같은 질문을 다시 시도했으면 마지막 답만 적는다", () => {
    const md = chatToMarkdown(
      input({
        session: {
          rounds: [round("r1", { agentIds: ["claude"] })],
          conversations: {
            claude: {
              sessionId: null,
              turns: [
                turn("t1", "claude", { roundId: "r1", status: "error", error: "종료 코드 1", text: "" }),
                turn("t2", "claude", { roundId: "r1", text: "다시 받은 답" }),
              ],
            },
          },
        },
      }),
    );
    expect(md).toContain("다시 받은 답");
    expect(md).not.toContain("종료 코드 1");
  });

  it("오류 · 중지 · 받는 중인 답변은 상태를 적는다", () => {
    const md = chatToMarkdown(
      input({
        session: {
          rounds: [round("r1", { agentIds: ["claude", "codex", "qwen"] })],
          conversations: {
            claude: {
              sessionId: null,
              turns: [turn("t1", "claude", { roundId: "r1", status: "error", error: "종료 코드 1\nboom", text: "" })],
            },
            codex: {
              sessionId: null,
              turns: [turn("t2", "codex", { roundId: "r1", status: "cancelled", text: "쓰다 만" })],
            },
            qwen: {
              sessionId: null,
              turns: [turn("t3", "qwen", { roundId: "r1", status: "running", endedAt: undefined, text: "" })],
            },
          },
        },
      }),
    );
    expect(md).toContain("> **오류** 종료 코드 1\n> boom");
    expect(md).toContain("쓰다 만\n\n_(중지한 답변입니다)_");
    expect(md).toContain("### Qwen Code\n\n_(내보낼 때 아직 답변을 받는 중이었습니다)_");
  });

  it("합쳐 정리하기 턴은 긴 프롬프트 대신 표시말을 질문으로 적는다", () => {
    const md = chatToMarkdown(
      input({
        session: {
          rounds: [round("r1", { agentIds: ["claude"] })],
          conversations: {
            claude: {
              sessionId: null,
              turns: [
                turn("t1", "claude", { roundId: "r1" }),
                turn("t2", "claude", {
                  prompt: '<answer agent="Codex">아주 긴 원문</answer>',
                  label: "합쳐 정리하기: 내 답변과 Codex 답변 비교",
                  text: "합친 답",
                  startedAt: 2000,
                  endedAt: 3000,
                }),
              ],
            },
          },
        },
      }),
    );
    expect(md).toContain("> 합쳐 정리하기: 내 답변과 Codex 답변 비교");
    expect(md).not.toContain("아주 긴 원문");
    expect(md).toContain("합친 답");
  });

  it("라운드 목록에서 밀려난 오래된 질문도 턴에 남은 정보로 적는다", () => {
    const md = chatToMarkdown(
      input({
        session: {
          rounds: [],
          conversations: {
            claude: { sessionId: null, turns: [turn("t1", "claude", { roundId: "old", prompt: "오래된 질문" })] },
            codex: { sessionId: null, turns: [turn("t2", "codex", { roundId: "old", prompt: "오래된 질문" })] },
          },
        },
      }),
    );
    expect(md).toContain("## 질문 1\n\n> 오래된 질문");
    expect(md).toContain("### Claude Code");
    expect(md).toContain("### Codex");
    expect(md.match(/## 질문/g)).toHaveLength(1);
  });

  it("질문 아래에 첨부 이름을, 답변 아래에 바뀐 파일을 적는다 (많으면 줄여서, 적용했으면 표시)", () => {
    const files = Array.from({ length: 12 }, (_, i) => ({
      path: `src/f${i}.ts`,
      status: "M" as const,
      added: 1,
      removed: 0,
    }));
    const md = chatToMarkdown(
      input({
        session: {
          rounds: [
            round("r1", {
              attachments: [
                { path: "C:\\att\\spec.md", name: "spec.md", size: 1, kind: "file" },
                { path: "C:\\att\\shot.png", name: "shot.png", size: 1, kind: "image" },
              ],
            }),
          ],
          conversations: {
            claude: {
              sessionId: null,
              turns: [
                turn("t1", "claude", {
                  roundId: "r1",
                  workspace: { source: "D:\\api", root: "D:\\wt", base: "b", head: "h", files, appliedAt: 5 },
                }),
              ],
            },
            codex: {
              sessionId: null,
              turns: [
                turn("t2", "codex", {
                  roundId: "r1",
                  workspace: { source: "D:\\api", root: "D:\\wt2", base: "b", head: "h", files: files.slice(0, 1) },
                }),
              ],
            },
          },
        },
      }),
    );
    expect(md).toContain("> 테스트는 어떻게 실행해?\n\n첨부: `spec.md`, `shot.png`");
    expect(md).toContain(
      "_바뀐 파일 12개: `src/f0.ts`, `src/f1.ts`, `src/f2.ts`, `src/f3.ts`, `src/f4.ts`, `src/f5.ts`, `src/f6.ts`, `src/f7.ts`, `src/f8.ts`, `src/f9.ts`, 외 2개 · 원래 폴더에 적용함_",
    );
    expect(md).toContain("codex 의 답\n\n_바뀐 파일 1개: `src/f0.ts`_");
  });

  it("고른 파일만 적용한 턴은 몇 개를 적용했는지 적는다 — 전부 적용했으면 그냥 적용함", () => {
    const files = ["a.ts", "b.ts", "c.ts"].map((path) => ({ path, status: "M" as const, added: 1, removed: 0 }));
    const ws = { source: "D:\\api", root: "D:\\wt", base: "b", head: "h", files, appliedAt: 5 };
    const md = chatToMarkdown(
      input({
        session: {
          rounds: [round("r1")],
          conversations: {
            claude: { sessionId: null, turns: [turn("t1", "claude", { roundId: "r1", workspace: { ...ws, applied: ["b.ts"] } })] },
            codex: { sessionId: null, turns: [turn("t2", "codex", { roundId: "r1", workspace: { ...ws, applied: ["a.ts", "b.ts", "c.ts"] } })] },
          },
        },
      }),
    );
    expect(md).toContain("_바뀐 파일 3개: `a.ts`, `b.ts`, `c.ts` · 원래 폴더에 3개 중 1개 적용함_");
    expect(md).toContain("codex 의 답\n\n_바뀐 파일 3개: `a.ts`, `b.ts`, `c.ts` · 원래 폴더에 적용함_");
  });

  it("서로 검토 라운드는 표시말과 함께 검토 요청이라고 적는다 (라운드 기록이 밀려나도 턴의 표시말로)", () => {
    const md = chatToMarkdown(
      input({
        session: {
          rounds: [round("r2", { prompt: "R1 답변 서로 검토", kind: "review", source: "r1" })],
          conversations: {
            claude: { sessionId: null, turns: [turn("t1", "claude", { roundId: "r2", prompt: "아주 긴 검토 프롬프트" })] },
            codex: {
              sessionId: null,
              turns: [turn("t2", "codex", { roundId: "old", prompt: "아주 긴 검토 프롬프트", label: "R0 검토: Claude Code 답변" })],
            },
          },
        },
      }),
    );
    expect(md).toContain("> R1 답변 서로 검토\n\n_(이 질문의 답변들을 에이전트끼리 서로 검토하게 한 요청)_");
    expect(md).toContain("> R0 검토: Claude Code 답변");
    expect(md).not.toContain("아주 긴 검토 프롬프트");
  });

  it("프로젝트를 모르면 폴더 줄을 빼고, 제목이 비면 이름 없는 대화로 적는다", () => {
    const md = chatToMarkdown(input({ title: "  \n ", project: null }));
    expect(md.startsWith("# 이름 없는 대화\n")).toBe(true);
    expect(md).not.toContain("프로젝트:");
  });
});

describe("내보내기 파일 이름", () => {
  it("파일 이름에 못 쓰는 글자를 빼고 날짜를 붙인다", () => {
    const at = new Date(2026, 11, 19, 10, 30).getTime();
    expect(exportFileName('a/b:c*d?"e"<f>|g\\h', at)).toBe("a b c d e f g h-2026-12-19.md");
    expect(exportFileName("여러 줄\n제목.", at)).toBe("여러 줄 제목-2026-12-19.md");
    expect(exportFileName("   ", at)).toBe("대화-2026-12-19.md");
    expect(exportFileName("가".repeat(200), at)).toBe(`${"가".repeat(60)}-2026-12-19.md`);
  });
});
