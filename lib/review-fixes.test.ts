import { beforeEach, describe, expect, it } from "vitest";
import { pathKey, splitDirsForFlag } from "./projects";
import { computeRace } from "./race";
import { allAgents, type CustomAgent } from "./agents";
import { createParser } from "./parsers";
import {
  applyEvent,
  runningChatIds,
  summarizeProjects,
  useApp,
  visibleAgents,
  type Conversation,
  type Round,
  type Turn,
} from "./store";

const turn = (id: string, status: Turn["status"], roundId?: string): Turn => ({
  id,
  agentId: "claude",
  prompt: "q",
  text: "a",
  activities: [],
  warnings: [],
  stderr: [],
  raw: [],
  status,
  startedAt: 0,
  endedAt: status === "running" ? undefined : 1000,
  roundId,
});
const st = () => useApp.getState();
const chat = (id: string, projectId: string, updatedAt = 1) => ({
  id,
  projectId,
  title: id,
  createdAt: 0,
  updatedAt,
  lastPrompt: `${id} 질문`,
  asks: 1,
});

beforeEach(() => {
  useApp.setState({
    projects: [],
    activeProject: null,
    stash: {},
    chats: [],
    activeChat: null,
    chatLoading: false,
    conversations: {},
    rounds: [],
    roundSeq: 0,
    focused: null,
    cwd: null,
    toasts: [],
    selected: ["claude", "codex"],
  });
});

describe("턴 오류 쌓기", () => {
  const feed = (lines: unknown[]) => {
    const parse = createParser("codex");
    return lines.flatMap((l) => parse(JSON.stringify(l))).reduce(applyEvent, { ...turn("t", "running"), text: "" });
  };
  const limit = "You've hit your usage limit. Upgrade to Pro or try again at Dec 27th, 2026 9:00 AM.";

  it("Codex 가 같은 오류를 error 와 turn.failed 로 두 번 보내도 한 줄만 남긴다", () => {
    expect(feed([{ type: "error", message: limit }, { type: "turn.failed", error: { message: limit } }]).error).toBe(
      limit,
    );
  });

  it("다른 오류는 줄을 바꿔 이어 쌓고, 바로 앞과 같을 때만 건너뛴다", () => {
    const t = feed([
      { type: "error", message: "stream disconnected" },
      { type: "error", message: limit },
      { type: "turn.failed", error: { message: limit } },
      { type: "error", message: "stream disconnected" },
    ]);
    expect(t.error).toBe(`stream disconnected\n${limit}\nstream disconnected`);
  });

  it("여러 줄 오류 뒤에 그 마지막 줄과 같은 다른 오류가 오면 버리지 않는다 — 바로 앞 오류 글 전체와 같을 때만 건너뛴다", () => {
    const multi = "stream error: connection reset\nretrying";
    const t = feed([
      { type: "error", message: multi },
      { type: "error", message: "retrying" },
      { type: "turn.failed", error: { message: "retrying" } },
    ]);
    expect(t.error).toBe(`${multi}\nretrying`);
  });

  it("턴마다 새 파서 — 앞 턴에 낸 오류라도 다음 턴에는 다시 남긴다", () => {
    expect(feed([{ type: "error", message: limit }]).error).toBe(limit);
    expect(feed([{ type: "error", message: limit }]).error).toBe(limit);
  });
});

describe("추가 폴더 플래그 분리", () => {
  it("--include-directories 는 쉼표가 든 경로를 플래그로 보내지 않는다", () => {
    expect(splitDirsForFlag("--include-directories", ["D:\\a", "D:\\x,y"])).toEqual({
      flagged: ["D:\\a"],
      other: ["D:\\x,y"],
    });
  });
  it("--add-dir 는 그대로, 플래그가 없으면 전부 머리말로", () => {
    expect(splitDirsForFlag("--add-dir", ["D:\\x,y"])).toEqual({ flagged: ["D:\\x,y"], other: [] });
    expect(splitDirsForFlag(undefined, ["D:\\a"])).toEqual({ flagged: [], other: ["D:\\a"] });
  });
});

describe("경로 비교", () => {
  it("유닉스 한 글자 폴더와 루트", () => {
    expect(pathKey("/a/")).toBe(pathKey("/a"));
    expect(pathKey("/")).toBe("/");
    expect(pathKey("C:\\")).toBe("c:\\");
    expect(pathKey("C:\\a\\")).toBe("c:\\a");
  });
});

describe("응답 중인 에이전트 보호", () => {
  it("응답 중이면 선택 해제·끄기·삭제를 막고 알린다", () => {
    useApp.setState({ conversations: { claude: { sessionId: null, turns: [turn("t1", "running")] } } });
    st().toggleAgent("claude");
    expect(st().selected).toContain("claude");
    st().setAgentPrefs("claude", { enabled: false });
    expect(st().settings.agents.claude?.enabled).not.toBe(false);
    expect(st().toasts.at(-1)?.tone).toBe("danger");
    // 응답 중이 아닌 에이전트는 그대로 빠진다.
    st().toggleAgent("codex");
    expect(st().selected).not.toContain("codex");
  });
});

describe("프로젝트", () => {
  it("활성 프로젝트가 없던 상태의 대화는 첫 프로젝트로 넘어간다", () => {
    const conversations: Record<string, Conversation> = { claude: { sessionId: "s1", turns: [turn("t1", "done")] } };
    useApp.setState({ conversations, roundSeq: 2 });
    st().openFolders(["D:\\api"]);
    expect(st().conversations.claude.turns).toHaveLength(1);
    expect(st().roundSeq).toBe(2);
  });

  it("비활성 프로젝트의 작업 폴더를 바꾸면 보관된 세션도 끊긴다", () => {
    st().openFolders(["D:\\api"]);
    const api = st().activeProject!;
    useApp.setState({
      conversations: { claude: { sessionId: "s1", turns: [turn("t1", "done")] } },
      chats: [chat("c1", api)],
      activeChat: "c1",
    });
    st().openFolders(["D:\\web"]);
    st().setProjectRoot(api, "D:\\api2");
    expect(st().stash.c1.conversations.claude.sessionId).toBeNull();
    expect(st().cwd).toBe("D:\\web");
  });
});

describe("질문 띠 집계", () => {
  it("같은 라운드를 다시 시도하면 마지막 시도로 집계한다", () => {
    const round: Round = { id: "r1", seq: 1, prompt: "q", agentIds: ["claude"], startedAt: 0 };
    const convs: Record<string, Conversation> = {
      claude: { sessionId: null, turns: [turn("t1", "error", "r1"), turn("t2", "done", "r1")] },
    };
    const race = computeRace(round, convs, 2000)!;
    expect(race.entries.claude.turn.id).toBe("t2");
    expect(race.entries.claude.rank).toBe(1);
  });
});

describe("답변 칸 목록 (visibleAgents)", () => {
  // 커스텀 에이전트 정의는 계산할 때마다 새 객체다 — 참조가 아니라 id 로 비교해야 한다.
  const custom: CustomAgent = {
    id: "custom-x",
    name: "X",
    program: "x",
    argsTemplate: "{prompt}",
    parser: "text",
    color: "#888888",
  };
  const fresh = () => allAgents([custom]);

  it("선택된 커스텀 에이전트가 응답 중이어도 한 번만 들어간다", () => {
    const all = fresh();
    const enabled = fresh(); // 다른 훅 인스턴스에서 온 것처럼 별개 객체
    const conversations: Record<string, Conversation> = {
      "custom-x": { sessionId: null, turns: [turn("t1", "running")] },
    };
    const ids = visibleAgents(all, enabled, ["custom-x"], {}, conversations).map((a) => a.id);
    expect(ids).toEqual(["custom-x"]);
  });

  it("선택에서 빠졌거나 설치 안 됨이어도 응답 중이면 칸을 남긴다", () => {
    const conversations: Record<string, Conversation> = {
      codex: { sessionId: null, turns: [turn("t1", "running")] },
    };
    const ids = visibleAgents(fresh(), fresh(), ["claude"], { claude: { installed: true } }, conversations).map(
      (a) => a.id,
    );
    expect(ids).toEqual(["claude", "codex"]);
    const idle = visibleAgents(fresh(), fresh(), ["claude"], {}, {}).map((a) => a.id);
    expect(idle).toEqual(["claude"]);
  });
});

describe("커스텀 에이전트 삭제", () => {
  const custom: CustomAgent = {
    id: "custom-y",
    name: "Y",
    program: "y",
    argsTemplate: "{prompt}",
    parser: "text",
    color: "#888888",
  };

  it("응답 중이면 막고, 끝난 뒤 지우면 대화·보관 대화·칸 초안도 함께 지운다", () => {
    useApp.setState((s) => ({
      settings: { ...s.settings, custom: [custom] },
      conversations: { "custom-y": { sessionId: "s", turns: [turn("t1", "running")] } },
      stash: {
        p1: { conversations: { "custom-y": { sessionId: "s", turns: [] } }, rounds: [], roundSeq: 0, focused: null },
      },
      panelDrafts: { "custom-y": "쓰던 글" },
    }));
    st().removeCustom("custom-y");
    expect(st().settings.custom).toHaveLength(1);
    expect(st().toasts.at(-1)?.tone).toBe("danger");

    useApp.setState({ conversations: { "custom-y": { sessionId: "s", turns: [turn("t1", "done")] } } });
    st().removeCustom("custom-y");
    expect(st().settings.custom).toHaveLength(0);
    expect(st().conversations["custom-y"]).toBeUndefined();
    expect(st().stash.p1.conversations["custom-y"]).toBeUndefined();
    expect(st().panelDrafts["custom-y"]).toBeUndefined();
  });
});

describe("사이드바 프로젝트 요약 (summarizeProjects)", () => {
  it("가장 최근 대화의 마지막 질문과 대화 수, 응답 중 표시는 뒤에서 도는 대화까지", () => {
    const idle = {
      conversations: { claude: { sessionId: null, turns: [turn("t1", "done")] } },
      rounds: [],
      roundSeq: 0,
      focused: null,
    };
    const bg = { ...idle, conversations: { claude: { sessionId: null, turns: [turn("t3", "running")] } } };
    const s = {
      activeProject: "a",
      activeChat: "new",
      conversations: { claude: { sessionId: null, turns: [turn("t2", "running")] } },
      stash: { old: idle, b1: bg },
      chats: [chat("old", "a", 100), chat("new", "a", 500), chat("b1", "b", 50), chat("c1", "c", 10)],
    };
    const running = runningChatIds(s);
    expect(running).toEqual(["b1", "new"]);
    const [a, b, c, none] = summarizeProjects(["a", "b", "c", "none"], s.chats, new Set(running));
    expect(a).toEqual({ lastPrompt: "new 질문", lastAt: 500, running: true, chats: 2 });
    expect(b).toEqual({ lastPrompt: "b1 질문", lastAt: 50, running: true, chats: 1 });
    expect(c.running).toBe(false);
    expect(none).toEqual({ lastPrompt: null, lastAt: null, running: false, chats: 0 });
  });
});
