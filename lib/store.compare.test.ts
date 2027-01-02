import { beforeEach, describe, expect, it, vi } from "vitest";

// 디스크·프로세스·저장 창 대신 메모리 — 무엇이 저장되고 보내졌는지 지켜본다.
const disk = vi.hoisted(() => new Map<string, string>());
/** 에이전트마다 자기 출력 형식으로 "답변입니다" 한 줄을 내고 정상 종료한다. */
const answer = vi.hoisted(() => (req: { program: string }, onEvent: (e: unknown) => void) => {
  const line =
    req.program === "codex"
      ? { type: "item.completed", item: { id: "i1", type: "agent_message", text: "답변입니다" } }
      : { type: "result", subtype: "success", is_error: false, result: "답변입니다" };
  onEvent({ event: "stdout", data: { line: JSON.stringify(line) } });
  onEvent({ event: "exit", data: { code: 0, cancelled: false } });
});
const bridge = vi.hoisted(() => ({
  existingDirs: vi.fn(async (dirs: string[]) => dirs),
  detectAgents: vi.fn(async () => []),
  defaultCwd: vi.fn(async () => "C:\\home"),
  getPlatform: vi.fn(async () => "windows"),
  runProcess: vi.fn(async (req: { program: string; stdin: string | null }, onEvent: (e: unknown) => void) =>
    answer(req, onEvent),
  ),
  cancelRun: vi.fn(async () => true),
  saveChat: vi.fn(async (id: string, body: string) => {
    disk.set(id, body);
  }),
  loadChat: vi.fn(async (id: string) => disk.get(id) ?? null),
  deleteChats: vi.fn(async () => {}),
  exportMarkdown: vi.fn(async (name: string, _body: string) => `C:\\out\\${name}` as string | null),
}));
vi.mock("./bridge", async (orig) => ({
  ...(await orig<typeof import("./bridge")>()),
  ...bridge,
}));

const { useApp } = await import("./store");
const st = () => useApp.getState();
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};
const installed = (id: string) => ({ id, installed: true, version: "1", path: id, error: null });

beforeEach(() => {
  vi.clearAllMocks();
  // 앞 테스트가 바꿔 둔 동작(오류로 끝나기 등)을 되돌린다.
  bridge.runProcess.mockImplementation(async (req, onEvent) => answer(req, onEvent));
  disk.clear();
  useApp.setState({
    projects: [],
    activeProject: null,
    stash: {},
    chats: [],
    activeChat: null,
    chatLoading: false,
    chatTrash: [],
    conversations: {},
    rounds: [],
    roundSeq: 0,
    focused: null,
    cwd: null,
    toasts: [],
    compare: null,
    selected: ["claude", "codex", "qwen"],
    statuses: { claude: installed("claude"), codex: installed("codex"), qwen: installed("qwen") },
  });
  st().openFolders(["D:\\api"]);
});

/** 세 에이전트에게 묻고 답을 모두 받은 상태. */
async function askAll(prompt = "테스트는 어떻게 실행해?") {
  st().broadcast(prompt);
  await settle();
  return st().rounds.at(-1)!;
}

describe("좋은 답 표시", () => {
  it("한 질문에 하나만 표시하고, 같은 에이전트를 다시 고르면 지운다", async () => {
    const round = await askAll();
    st().setBest(round.id, "codex");
    expect(st().rounds[0].best).toBe("codex");
    st().setBest(round.id, "claude");
    expect(st().rounds[0].best).toBe("claude");
    st().setBest(round.id, "claude");
    expect(st().rounds[0].best).toBeUndefined();
    expect("best" in st().rounds[0]).toBe(false);
  });

  it("표시는 대화 파일에 저장되고 다시 열어도 남는다", async () => {
    const round = await askAll();
    const chat = st().activeChat!;
    st().setBest(round.id, "codex");
    await settle();
    expect(JSON.parse(disk.get(chat)!).rounds[0].best).toBe("codex");

    st().newChat();
    await settle();
    expect(st().rounds).toEqual([]);
    st().openChat(chat);
    await settle();
    expect(st().rounds[0].best).toBe("codex");
  });

  it("끝나지 않은 답변(오류 · 응답 중)과 모르는 질문에는 표시하지 않는다", async () => {
    bridge.runProcess.mockImplementation(async (_req, onEvent) => {
      onEvent({ event: "exit", data: { code: 1, cancelled: false } });
    });
    const round = await askAll();
    expect(st().conversations.claude.turns[0].status).toBe("error");
    st().setBest(round.id, "claude");
    st().setBest("no-such-round", "claude");
    expect(st().rounds[0].best).toBeUndefined();
  });

  it("칸을 비우면 그 에이전트에 붙은 표시도 지운다", async () => {
    const round = await askAll();
    st().setBest(round.id, "codex");
    st().resetConversation("claude");
    expect(st().rounds[0].best).toBe("codex"); // 다른 칸을 비운 것은 상관없다
    st().resetConversation("codex");
    expect(st().rounds[0].best).toBeUndefined();
  });
});

describe("합쳐 정리하기", () => {
  it("고른 에이전트에게 질문과 다른 답변들을 보내고, 질문 자리에는 짧은 표시말을 남긴다", async () => {
    const round = await askAll();
    bridge.runProcess.mockClear();
    expect(await st().synthesize("claude", round.id, ["claude", "codex", "qwen"])).toBe(true);
    await settle();

    expect(bridge.runProcess).toHaveBeenCalledTimes(1);
    const sent = bridge.runProcess.mock.calls[0][0].stdin!;
    expect(sent).toContain("<question>\n테스트는 어떻게 실행해?\n</question>");
    expect(sent).toContain('<answer agent="Codex">\n답변입니다\n</answer>');
    expect(sent).toContain('<answer agent="Qwen Code">');

    const turns = st().conversations.claude.turns;
    expect(turns).toHaveLength(2);
    expect(turns[1].label).toBe("합쳐 정리하기: 내 답변과 Codex · Qwen Code 답변 비교");
    // 세션이 없으면 자기 답변을 맨 앞에 직접 넣고 앞선 문답은 붙이지 않는다 — 앞선 문답은 최근 몇 턴만 붙으니
    // 오래된 라운드의 답이면 조용히 빠진다 (길이 제한이 없어도).
    expect(sent.indexOf('<answer agent="Claude Code">\n답변입니다\n</answer>')).toBeGreaterThan(-1);
    expect(sent.indexOf('agent="Claude Code"')).toBeLessThan(sent.indexOf('agent="Codex"'));
    expect(sent).toMatch(/당신\(Claude Code\)과 다른 AI 에이전트들이/);
    expect(sent).not.toContain("Previous conversation");
    expect(sent).toBe(turns[1].prompt);
    expect(turns[1]).toMatchObject({ noHistory: true, usedHistoryFallback: false });
    expect(turns[1].prompt.startsWith("아래는 같은 질문에")).toBe(true);
    // 질문(라운드)의 답을 바꾸지 않는다 — 이 칸의 다음 답변일 뿐이다.
    expect(turns[1].roundId).toBeUndefined();
    expect(st().conversations.codex.turns).toHaveLength(1);
    // 목록의 마지막 질문에는 긴 프롬프트 대신 표시말
    expect(st().chats[0].lastPrompt).toBe(turns[1].label);
  });

  it("그 질문에 답하지 않은 에이전트에게도 맡길 수 있다 (다른 답변이 2개 이상일 때)", async () => {
    useApp.setState({ selected: ["codex", "qwen"] });
    const round = await askAll();
    bridge.runProcess.mockClear();
    expect(await st().synthesize("claude", round.id, ["codex", "qwen"])).toBe(true);
    await settle();
    const sent = bridge.runProcess.mock.calls[0][0].stdin!;
    expect(sent).not.toMatch(/당신이 한 답변/);
    expect(st().conversations.claude.turns[0].label).toBe("합쳐 정리하기: Codex · Qwen Code 답변 비교");
  });

  it("끝난 답변이 2개가 안 되면 보내지 않고 이유를 알린다", async () => {
    useApp.setState({ selected: ["claude"] });
    const round = await askAll();
    bridge.runProcess.mockClear();
    expect(await st().synthesize("claude", round.id, ["claude"])).toBe(false);
    expect(await st().synthesize("codex", round.id, ["claude"])).toBe(false); // 다른 답변 1개뿐
    expect(bridge.runProcess).not.toHaveBeenCalled();
    expect(st().toasts.at(-1)?.text).toContain("2개 이상");
  });

  it("끝나지 않은 답변은 보내는 목록에서 빠진다", async () => {
    let n = 0;
    bridge.runProcess.mockImplementation(async (req, onEvent) => {
      // 세 번째(qwen)만 오류로 끝난다
      if (++n === 3) return onEvent({ event: "exit", data: { code: 1, cancelled: false } });
      answer(req, onEvent);
    });
    const round = await askAll();
    expect(st().conversations.qwen.turns[0].status).toBe("error");
    bridge.runProcess.mockClear();
    expect(await st().synthesize("claude", round.id, ["codex", "qwen"])).toBe(true);
    await settle();
    const sent = bridge.runProcess.mock.calls[0][0].stdin!;
    expect(sent).toContain('agent="Codex"');
    expect(sent).not.toContain('agent="Qwen Code"');
  });

  it("응답 중인 에이전트에게는 맡기지 않는다", async () => {
    const round = await askAll();
    bridge.runProcess.mockImplementationOnce(async () => {}); // 끝나지 않는 실행
    void st().ask("claude", "이어서");
    await settle();
    bridge.runProcess.mockClear();
    expect(await st().synthesize("claude", round.id, ["codex", "qwen"])).toBe(false);
    expect(bridge.runProcess).not.toHaveBeenCalled();
    expect(st().toasts.at(-1)?.text).toContain("응답 중");
  });

  it("다시 시도해도 표시말이 유지된다", async () => {
    const round = await askAll();
    bridge.runProcess.mockImplementationOnce(async (_req, onEvent) => {
      onEvent({ event: "exit", data: { code: 1, cancelled: false } });
    });
    await st().synthesize("claude", round.id, ["codex", "qwen"]);
    await settle();
    expect(st().conversations.claude.turns.at(-1)?.status).toBe("error");
    st().retry("claude");
    await settle();
    const last = st().conversations.claude.turns.at(-1)!;
    expect(last.status).toBe("done");
    expect(last.label).toMatch(/^합쳐 정리하기/);
    expect(last.prompt).toContain("<question>");
  });
});

describe("마크다운 내보내기", () => {
  it("열린 대화를 내보내고 저장한 경로를 알린다", async () => {
    const round = await askAll();
    st().setBest(round.id, "codex");
    const chat = st().activeChat!;
    await st().exportChat(chat);

    expect(bridge.exportMarkdown).toHaveBeenCalledTimes(1);
    const [name, body] = bridge.exportMarkdown.mock.calls[0];
    expect(name).toMatch(/^테스트는 어떻게 실행해-\d{4}-\d{2}-\d{2}\.md$/);
    expect(body).toContain("# 테스트는 어떻게 실행해?");
    expect(body).toContain("- 작업 폴더: `D:\\api`");
    expect(body).toContain("### Codex ★ 좋은 답");
    expect(body).toContain("답변입니다");
    expect(st().toasts.at(-1)).toMatchObject({ tone: "ok" });
    expect(st().toasts.at(-1)?.text).toContain(`C:\\out\\${name}`);
  });

  it("열려 있지 않은 대화는 파일에서 읽어 내보낸다", async () => {
    await askAll("첫 대화 질문");
    const first = st().activeChat!;
    st().newChat();
    await settle();
    expect(st().stash[first]).toBeUndefined(); // 메모리에 없다 → 파일에서 읽어야 한다
    bridge.loadChat.mockClear();

    await st().exportChat(first);
    expect(bridge.loadChat).toHaveBeenCalledWith(first);
    expect(bridge.exportMarkdown.mock.calls[0][1]).toContain("> 첫 대화 질문");
    // 내보내기는 열려 있는 대화를 바꾸지 않는다
    expect(st().activeChat).toBeNull();
    expect(st().conversations).toEqual({});
  });

  it("저장 창에서 취소하면 아무것도 알리지 않는다", async () => {
    await askAll();
    bridge.exportMarkdown.mockResolvedValueOnce(null);
    const before = st().toasts.length;
    await st().exportChat(st().activeChat!);
    expect(st().toasts).toHaveLength(before);
  });

  it("저장하지 못하면 오류를 알린다", async () => {
    await askAll();
    bridge.exportMarkdown.mockRejectedValueOnce(new Error("디스크가 가득 찼습니다"));
    await st().exportChat(st().activeChat!);
    expect(st().toasts.at(-1)).toMatchObject({ tone: "danger" });
    expect(st().toasts.at(-1)?.text).toContain("디스크가 가득 찼습니다");
  });
});

describe("뒤에서 도는 대화까지 모두 중지", () => {
  it("열린 대화와 다른 대화의 응답 중인 실행을 모두 중지한다", async () => {
    bridge.runProcess.mockImplementation(async (_req, onEvent) => {
      onEvent({ event: "started", data: { pid: 1, command: "x" } });
    });
    useApp.setState({ selected: ["claude"] });
    st().broadcast("첫 대화");
    await settle();
    const background = st().conversations.claude.turns[0].id;
    st().newChat();
    st().broadcast("둘째 대화");
    await settle();
    const open = st().conversations.claude.turns[0].id;

    st().cancelEverywhere();
    expect(bridge.cancelRun.mock.calls.map((c) => (c as unknown as string[])[0]).sort()).toEqual(
      [background, open].sort(),
    );
  });
});
