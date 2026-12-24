import { describe, expect, it } from "vitest";
import { serializeChat } from "./chats";
import {
  mockWorkspaceCapture,
  mockWorkspaceCopies,
  mockWorkspaceDiff,
  mockWorkspacePrepare,
  mockWorkspaceRemove,
} from "./mock";
import type { Conversation, Turn } from "./store";

describe("데모 작업 폴더 분리 — 어느 대화에 에이전트 작업 폴더가 있는지", () => {
  const none = () => null;
  const turn = (over: Partial<Turn> = {}): Turn => ({
    id: "t1",
    agentId: "claude",
    prompt: "질문",
    text: "답",
    activities: [],
    warnings: [],
    stderr: [],
    raw: [],
    status: "done",
    startedAt: 1,
    endedAt: 2,
    ...over,
  });
  const workspace = { source: "D:\\work", root: "D:\\wt\\claude", base: "base1", head: "head1", files: [] };
  /** 앱이 실제로 저장하는 모양 그대로. */
  const saved = (conversations: Record<string, Conversation>) =>
    serializeChat({ conversations, rounds: [], roundSeq: 0 }, "D:\\work");

  it("준비한 대화만 돌려주고, 지운 뒤에는 돌려주지 않는다", async () => {
    await mockWorkspacePrepare("D:\\work", "copies-a", "claude");
    await mockWorkspacePrepare("D:\\work", "copies-a", "codex");
    await mockWorkspacePrepare("D:\\work", "copies-b", "claude");
    expect(await mockWorkspaceCopies(["copies-a", "copies-x", "copies-b"], none)).toEqual(["copies-a", "copies-b"]);
    expect(await mockWorkspaceRemove(["copies-a"])).toBe(2);
    expect(await mockWorkspaceCopies(["copies-a", "copies-x", "copies-b"], none)).toEqual(["copies-b"]);
    await mockWorkspaceRemove(["copies-b"]);
    expect(await mockWorkspaceCopies([], none)).toEqual([]);
  });

  it("새로 고쳐 메모리의 사본이 없으면 저장된 대화 기록으로 답한다", async () => {
    const files: Record<string, string> = {
      plain: saved({ claude: { sessionId: "s1", turns: [turn()] } }),
      changed: saved({ claude: { sessionId: "s1", turns: [turn()] }, codex: { sessionId: "s2", turns: [turn({ workspace })] } }),
      // 바뀐 내용을 확인하지 못한 기록(head 없음)도 작업 폴더는 있다
      unchecked: saved({ claude: { sessionId: "s1", turns: [turn({ workspace: { ...workspace, head: undefined } })] } }),
      // 오래된 턴이 잘려 나갔어도 세션을 분리해서 만들었으면 작업 폴더가 있다
      session: saved({ claude: { sessionId: "s1", turns: [], isolated: true } }),
      broken: "{",
      empty: "",
      list: "[]",
      nothing: '{"conversations":null}',
      odd: '{"conversations":{"claude":null,"codex":{"turns":"x"},"qwen":{"turns":[null,1,{"workspace":true}]}}}',
    };
    const ids = [...Object.keys(files), "missing"];
    expect(await mockWorkspaceCopies(ids, (id) => files[id] ?? null)).toEqual(["changed", "unchecked", "session"]);
  });
});

describe("데모 작업 폴더 분리 — 흉내 낸 차이가 스스로 맞는다", () => {
  it("묶음 머리(@@)의 줄 수와 파일마다 +/− 수가 실제 차이 줄과 같다", async () => {
    const cap = await mockWorkspaceCapture("C:\\demo\\.multi-chat\\c\\claude", "demo0000001");
    const { text } = await mockWorkspaceDiff("C:\\demo\\.multi-chat\\c\\claude", "demo0000001", cap.head);
    const sections = text.split(/^(?=diff --git )/m);
    expect(sections.map((s) => /^diff --git a\/(\S+)/.exec(s)?.[1])).toEqual(cap.files.map((f) => f.path));

    for (const [i, section] of sections.entries()) {
      const file = cap.files[i];
      const lines = section.split("\n");
      const start = lines.findIndex((l) => l.startsWith("@@"));
      if (start < 0) {
        // 바이너리: 줄 수를 세지 않는다
        expect(section).toContain("Binary files");
        expect([file.added, file.removed]).toEqual([null, null]);
        continue;
      }
      let added = 0;
      let removed = 0;
      let hunk: { old: number; new: number } | null = null;
      const close = () => expect(hunk).toEqual({ old: 0, new: 0 });
      for (const line of lines.slice(start)) {
        const head = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
        if (head) {
          if (hunk) close();
          hunk = { old: Number(head[1] ?? 1), new: Number(head[2] ?? 1) };
          continue;
        }
        if (!hunk || line === "") continue;
        if (line.startsWith("+")) {
          added++;
          hunk.new--;
        } else if (line.startsWith("-")) {
          removed++;
          hunk.old--;
        } else {
          hunk.old--;
          hunk.new--;
        }
      }
      close();
      expect({ path: file.path, added, removed }).toEqual({ path: file.path, added: file.added, removed: file.removed });
    }
  });
});
