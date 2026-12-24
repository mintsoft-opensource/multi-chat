import { beforeEach, describe, expect, it, vi } from "vitest";

// 첨부 — 파일 복사·보내기는 흉내 내고, 전송창 상태와 CLI 에 넘긴 인자를 지켜본다.
type Req = { program: string; args: string[]; stdin: string | null };
const bridge = vi.hoisted(() => ({
  existingDirs: vi.fn(async (dirs: string[]) => dirs),
  runProcess: vi.fn(async (_req: Req, onEvent: (e: unknown) => void) => {
    onEvent({ event: "stdout", data: { line: "답" } });
    onEvent({ event: "exit", data: { code: 0, cancelled: false } });
  }),
  saveChat: vi.fn(async () => {}),
  cancelRun: vi.fn(async () => true),
  attachmentsDir: vi.fn(async () => "C:\\app\\attachments"),
  attachFiles: vi.fn(async (paths: string[]) => ({
    files: paths.map((p) => {
      const name = p.split("\\").at(-1)!;
      return { path: `C:\\app\\attachments\\${name}`, name, size: 10, kind: /\.png$/.test(name) ? "image" : "file" };
    }),
    errors: [] as string[],
  })),
  savePastedImage: vi.fn(async (bytes: Uint8Array, ext: string) => ({
    path: `C:\\app\\attachments\\pasted.${ext}`,
    name: `pasted.${ext}`,
    size: bytes.length,
    kind: "image" as const,
  })),
  discardAttachments: vi.fn(async (paths: string[]) => paths.length),
}));
vi.mock("./bridge", async (orig) => ({ ...(await orig<typeof import("./bridge")>()), ...bridge }));

const { MAX_ATTACHMENTS, attachmentsPreamble } = await import("./attachments");
const { PRESETS } = await import("./agents");
const { useApp } = await import("./store");
type Attachment = import("./tools").Attachment;

const st = () => useApp.getState();
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};
const installed = (id: string) => ({ id, installed: true, version: "1", path: id, error: null });
const lastToast = () => st().toasts.at(-1)?.text ?? "";
const callTo = (program: string) => bridge.runProcess.mock.calls.find(([r]) => r.program === program)?.[0];
const att = (name: string, kind: Attachment["kind"] = "file"): Attachment => ({
  path: `C:\\app\\attachments\\${name}`,
  name,
  size: 10,
  kind,
});

beforeEach(() => {
  vi.clearAllMocks();
  useApp.setState({
    platform: "windows",
    projects: [{ id: "p", name: "p", dirs: ["D:\\work"] }],
    activeProject: "p",
    cwd: "D:\\work",
    stash: {},
    chats: [],
    activeChat: null,
    chatLoading: false,
    conversations: {},
    rounds: [],
    roundSeq: 0,
    toasts: [],
    updating: false,
    attachments: [],
    selected: ["claude", "codex"],
    statuses: { claude: installed("claude"), codex: installed("codex"), copilot: installed("copilot") },
    settings: { permission: "safe", agents: { copilot: { enabled: true } }, custom: [] },
  });
});

describe("전송창 첨부 넣기·빼기", () => {
  it("파일을 첨부 폴더로 복사해 넣고, 빼면 사본도 지운다", async () => {
    await st().attachPaths(["D:\\docs\\spec.md", "D:\\img\\shot.png", "D:\\docs\\spec.md"]);
    expect(bridge.attachFiles).toHaveBeenCalledWith(["D:\\docs\\spec.md", "D:\\img\\shot.png"]);
    expect(st().attachments.map((a) => [a.name, a.kind])).toEqual([
      ["spec.md", "file"],
      ["shot.png", "image"],
    ]);
    st().removeAttachment("C:\\app\\attachments\\spec.md");
    expect(st().attachments.map((a) => a.name)).toEqual(["shot.png"]);
    expect(bridge.discardAttachments).toHaveBeenCalledWith(["C:\\app\\attachments\\spec.md"]);
  });

  it(`최대 ${MAX_ATTACHMENTS}개 — 넘치는 것은 넣지 않고 알린다`, async () => {
    useApp.setState({ attachments: Array.from({ length: 8 }, (_, i) => att(`f${i}.txt`)) });
    await st().attachPaths(["D:\\a.txt", "D:\\b.txt", "D:\\c.txt", "D:\\d.txt"]);
    expect(bridge.attachFiles).toHaveBeenCalledWith(["D:\\a.txt", "D:\\b.txt"]);
    expect(st().attachments).toHaveLength(MAX_ATTACHMENTS);
    expect(st().toasts.map((t) => t.text)).toContain("첨부는 10개까지라 2개는 넣지 않았습니다");
    await st().attachPaths(["D:\\e.txt"]);
    expect(lastToast()).toBe("첨부는 10개까지 넣을 수 있습니다");
    await st().attachPasted(new Uint8Array(3), "png");
    expect(bridge.savePastedImage).not.toHaveBeenCalled();
    expect(st().attachments).toHaveLength(MAX_ATTACHMENTS);
  });

  it("복사하는 사이 자리가 차면 넘친 사본은 지운다", async () => {
    let release!: () => void;
    bridge.attachFiles.mockImplementationOnce(
      (paths: string[]) =>
        new Promise((r) => (release = () => r({ files: paths.map((p) => att(p.split("\\").at(-1)!)), errors: [] }))),
    );
    useApp.setState({ attachments: Array.from({ length: 8 }, (_, i) => att(`f${i}.txt`)) });
    const pending = st().attachPaths(["D:\\a.txt", "D:\\b.txt"]);
    await st().attachPasted(new Uint8Array(3), "png"); // 9개
    release();
    await pending;
    expect(st().attachments).toHaveLength(MAX_ATTACHMENTS);
    expect(bridge.discardAttachments).toHaveBeenCalledWith(["C:\\app\\attachments\\b.txt"]);
  });

  it("붙여 넣은 이미지는 바이트와 확장자로 저장한다 · 복사하지 못한 파일은 알린다", async () => {
    await st().attachPasted(new Uint8Array([1, 2, 3]), "png");
    expect(bridge.savePastedImage).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]), "png");
    expect(st().attachments).toEqual([
      { path: "C:\\app\\attachments\\pasted.png", name: "pasted.png", size: 3, kind: "image" },
    ]);
    bridge.attachFiles.mockResolvedValueOnce({ files: [], errors: ["big.iso: 너무 큽니다"] });
    await st().attachPaths(["D:\\big.iso"]);
    expect(lastToast()).toBe("파일을 첨부하지 못했습니다: big.iso: 너무 큽니다");
  });
});

describe("첨부와 함께 보내기", () => {
  const files = [att("spec.md"), att("shot.png", "image")];

  it("경로 목록을 질문 앞에 붙여 보내고, 턴·라운드에 기록하고, 보냈으면 전송창 첨부를 비운다", async () => {
    useApp.setState({ attachments: files });
    expect(st().broadcast("이 스펙대로 고쳐 줘")).toBe(true);
    expect(st().attachments).toEqual([]);
    expect(st().rounds.at(-1)?.attachments).toEqual(files);
    await settle();
    const claude = callTo("claude")!;
    expect(claude.stdin).toBe(
      "첨부 파일 — 필요하면 직접 읽어서 참고하세요:\n- C:\\app\\attachments\\spec.md\n- C:\\app\\attachments\\shot.png\n\n이 스펙대로 고쳐 줘",
    );
    // 추가 폴더 플래그를 받는 CLI 에는 첨부 폴더를 넘긴다
    expect(claude.args.join(" ")).toContain("--add-dir C:\\app\\attachments");
    const turn = st().conversations.claude.turns[0];
    expect(turn.prompt).toBe("이 스펙대로 고쳐 줘");
    expect(turn.attachments).toEqual(files);
    // 보낸 것은 지우지 않는다 (턴이 쓴다)
    expect(bridge.discardAttachments).not.toHaveBeenCalled();
  });

  it("Codex 에는 이미지를 --image=<경로> 로 `-` 바로 앞에 — 이어 묻기면 resume <id> 뒤에", async () => {
    useApp.setState({ attachments: files });
    st().broadcast("보이는 대로 설명해 줘");
    await settle();
    const first = callTo("codex")!.args;
    expect(first.slice(-2)).toEqual(["--image=C:\\app\\attachments\\shot.png", "-"]);
    expect(first.filter((a) => a.startsWith("--image"))).toHaveLength(1); // 이미지가 아닌 첨부는 넘기지 않는다
    expect(first).toContain("--add-dir");

    const codex = PRESETS.find((d) => d.id === "codex")!;
    const resumed = codex.build({
      prompt: "p",
      sessionId: "s1",
      model: null,
      permission: "safe",
      extraArgs: [],
      images: ["C:\\a.png", "C:\\b.png"],
    }).args;
    expect(resumed.slice(-5)).toEqual(["resume", "s1", "--image=C:\\a.png", "--image=C:\\b.png", "-"]);
  });

  it("보내지 못하면 (모두 길이 초과) 첨부를 그대로 둔다 — 첨부 머리말도 길이에 넣는다", () => {
    useApp.setState({ selected: ["copilot"], attachments: files });
    const pre = attachmentsPreamble(files).length;
    const over = "q".repeat(7000 - 2 - pre + 1);
    expect(st().broadcast(over)).toBe(false);
    expect(st().attachments).toEqual(files);
    expect(st().rounds).toEqual([]);
    expect(st().broadcast(over.slice(1))).toBe(true);
    expect(st().attachments).toEqual([]);
  });

  it("질문 글 없이 첨부만으로는 보내지 않는다", () => {
    useApp.setState({ attachments: files });
    expect(st().broadcast("   ")).toBe(false);
    expect(lastToast()).toBe("첨부와 함께 보낼 질문을 입력하세요");
    expect(st().attachments).toEqual(files);
    expect(bridge.runProcess).not.toHaveBeenCalled();
  });

  it("다시 시도하면 같은 첨부를 다시 보낸다", async () => {
    useApp.setState({ attachments: files, selected: ["claude"] });
    st().broadcast("질문");
    await settle();
    bridge.runProcess.mockClear();
    st().retry("claude");
    await settle();
    expect(callTo("claude")!.stdin).toContain("- C:\\app\\attachments\\spec.md");
    expect(st().conversations.claude.turns.at(-1)?.attachments).toEqual(files);
  });
});
