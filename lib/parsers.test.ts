import { describe, expect, it } from "vitest";
import { createParser, prettyCommand, type ParsedEvent } from "./parsers";
import type { ParserKind } from "./agents";

/** 실제 CLI 출력(2026-12 기준 claude 2.1.351 / codex 0.169.0 / qwen 0.14.5)을 줄여 옮긴 샘플. */
function run(tool: ParserKind, lines: unknown[]): ParsedEvent[] {
  const feed = createParser(tool);
  return lines.flatMap((l) => feed(typeof l === "string" ? l : JSON.stringify(l)));
}
const textOf = (ev: ParsedEvent[]) =>
  ev
    .filter((e): e is Extract<ParsedEvent, { kind: "text" }> => e.kind === "text")
    .map((e) => e.text)
    .join("");

describe("claude stream-json", () => {
  const sid = "83cdbdfc-5c58-41ce-b301-6f69af22710f";
  const lines = [
    { type: "system", subtype: "hook_started", session_id: sid },
    { type: "system", subtype: "init", session_id: sid, model: "claude-opus-5-5", tools: ["Bash"] },
    { type: "stream_event", event: { type: "message_start", message: { id: "m1" } }, session_id: sid },
    { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking" } } },
    { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "" } } },
    { type: "assistant", message: { id: "m1", content: [{ type: "thinking", thinking: "" }] } },
    { type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } },
    { type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "hello " } } },
    { type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "world" } } },
    { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "hello world" }] } },
    { type: "stream_event", event: { type: "message_stop" } },
    { type: "rate_limit_event", rate_limit_info: { status: "allowed" } },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      result: "hello world",
      session_id: sid,
      total_cost_usd: 0.4667,
      usage: { input_tokens: 2, output_tokens: 152 },
    },
  ];

  it("델타 텍스트를 한 번만 출력한다 (전체 assistant 메시지와 중복 없음)", () => {
    expect(textOf(run("claude", lines))).toBe("hello world");
  });

  it("세션 id·모델·비용을 뽑는다", () => {
    const ev = run("claude", lines);
    expect(ev).toContainEqual({ kind: "session", id: sid });
    expect(ev).toContainEqual({ kind: "model", name: "claude-opus-5-5" });
    expect(ev).toContainEqual({ kind: "final", text: "hello world", outputTokens: 152, costUsd: 0.4667 });
  });

  it("partial 없이 assistant 메시지만 와도 텍스트를 낸다", () => {
    const ev = run("claude", [{ type: "assistant", message: { content: [{ type: "text", text: "only full" }] } }]);
    expect(textOf(ev)).toBe("only full");
  });

  it("도구 사용 뒤 텍스트는 문단을 나눈다", () => {
    const ev = run("claude", [
      { type: "stream_event", event: { type: "message_start" } },
      { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Let me check." } } },
      { type: "assistant", message: { content: [{ type: "text", text: "Let me check." }] } },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "ls -la" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", content: "..." }] } },
      { type: "stream_event", event: { type: "message_start" } },
      { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Done." } } },
    ]);
    expect(textOf(ev)).toBe("Let me check.\n\nDone.");
    expect(ev).toContainEqual({ kind: "activity", label: "Bash", detail: "ls -la" });
  });
});

describe("qwen (claude 호환)", () => {
  it("오류 result 를 error 로 바꾼다", () => {
    const ev = run("claude", [
      {
        type: "result",
        subtype: "error_during_execution",
        session_id: "a8c2",
        is_error: true,
        error: { message: "Qwen OAuth free tier was discontinued on 2026-04-15. Run /auth to switch." },
      },
    ]);
    expect(ev[0]).toEqual({ kind: "session", id: "a8c2" });
    expect(ev).toContainEqual({
      kind: "error",
      message: "Qwen OAuth free tier was discontinued on 2026-04-15. Run /auth to switch.",
    });
    expect(textOf(ev)).toBe("");
  });
});

describe("codex exec --json", () => {
  const lines = [
    { type: "thread.started", thread_id: "01a28732-e2d1-7cd0-8f0e-5b20cdfded42" },
    { type: "item.completed", item: { id: "item_0", type: "error", message: "Codex is ignoring 10 unrecognized configuration settings." } },
    { type: "turn.started" },
    { type: "item.started", item: { id: "item_1", type: "command_execution", command: "git status", status: "in_progress" } },
    { type: "item.completed", item: { id: "item_1", type: "command_execution", command: "git status", exit_code: 0, status: "completed" } },
    { type: "item.completed", item: { id: "item_2", type: "agent_message", text: "hello world" } },
    { type: "turn.completed", usage: { input_tokens: 27834, output_tokens: 6 } },
  ];

  it("thread_id 를 세션으로, agent_message 를 본문으로 쓴다", () => {
    const ev = run("codex", lines);
    expect(ev).toContainEqual({ kind: "session", id: "01a28732-e2d1-7cd0-8f0e-5b20cdfded42" });
    expect(textOf(ev)).toBe("hello world");
    expect(ev).toContainEqual({ kind: "final", outputTokens: 6 });
  });

  it("설정 경고는 오류가 아닌 warning, 명령 실행은 한 번만 활동으로", () => {
    const ev = run("codex", lines);
    expect(ev.filter((e) => e.kind === "error")).toHaveLength(0);
    expect(ev.filter((e) => e.kind === "warning")).toHaveLength(1);
    expect(ev.filter((e) => e.kind === "activity")).toEqual([{ kind: "activity", label: "셸", detail: "git status" }]);
  });

  it("turn.failed 는 error", () => {
    expect(run("codex", [{ type: "turn.failed", error: { message: "rate limited" } }])).toEqual([
      { kind: "error", message: "rate limited" },
    ]);
  });
});

describe("gemini stream-json", () => {
  it("델타 메시지를 이어 붙이고 init 에서 세션을 얻는다", () => {
    const ev = run("gemini", [
      { type: "init", session_id: "g-1", model: "gemini-2.5-pro" },
      { type: "message", role: "user", content: "hi" },
      { type: "message", role: "assistant", content: "Hel", delta: true },
      { type: "message", role: "assistant", content: "lo", delta: true },
      { type: "tool_use", tool_name: "read_file", tool_id: "t1", parameters: { absolute_path: "/a.txt" } },
      { type: "tool_result", tool_id: "t1", status: "success" },
      { type: "message", role: "assistant", content: "Done", delta: true },
      { type: "result", status: "success", stats: { output_tokens: 9 } },
    ]);
    expect(ev).toContainEqual({ kind: "session", id: "g-1" });
    expect(textOf(ev)).toBe("Hello\n\nDone");
    expect(ev).toContainEqual({ kind: "activity", label: "read_file", detail: "/a.txt" });
    expect(ev).toContainEqual({ kind: "final", outputTokens: 9 });
  });
});

describe("형식 밖 출력", () => {
  it("JSON 이 아닌 줄은 ANSI 를 지우고 raw 로 보존한다", () => {
    expect(run("gemini", ["\u001b[31mLoaded cached credentials.\u001b[0m"])).toEqual([
      { kind: "raw", text: "Loaded cached credentials." },
    ]);
  });
  it("깨진 JSON 도 raw", () => {
    expect(run("claude", ["{not json"])).toEqual([{ kind: "raw", text: "{not json" }]);
  });
});

describe("셸 명령 표시 (prettyCommand)", () => {
  it("Codex 가 Windows 에서 보내는 PowerShell 감싸기를 벗긴다 (실제 출력, codex 0.169)", () => {
    // JSON 을 풀면 경로의 역슬래시가 두 번씩 남아 있다.
    const fromCodex = String.raw`"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command 'Get-ChildItem -Force -File -Name'`;
    expect(prettyCommand(fromCodex)).toBe("Get-ChildItem -Force -File -Name");
    const ev = run("codex", [
      { type: "item.started", item: { id: "c1", type: "command_execution", command: fromCodex, status: "in_progress" } },
      { type: "item.completed", item: { id: "c1", type: "command_execution", command: fromCodex, exit_code: 0 } },
    ]);
    expect(ev).toEqual([{ kind: "activity", label: "셸", detail: "Get-ChildItem -Force -File -Name" }]);
  });
  it("작은따옴표 안의 '' 는 ' 로, 옵션이 붙은 PowerShell 도", () => {
    expect(prettyCommand(`pwsh.exe -NoProfile -Command 'Write-Output ''hi'''`)).toBe("Write-Output 'hi'");
  });
  it("macOS·Linux 의 bash -lc 감싸기도 벗긴다", () => {
    expect(prettyCommand(`/bin/bash -lc 'ls -la src'`)).toBe("ls -la src");
    expect(prettyCommand(`bash -lc "echo \\"a\\" \\$HOME"`)).toBe(`echo "a" $HOME`);
  });
  it("감싼 셸이 아니면 두 번 찍힌 역슬래시만 한 번으로", () => {
    expect(prettyCommand(String.raw`type C:\\tmp\\a.txt`)).toBe(String.raw`type C:\tmp\a.txt`);
    expect(prettyCommand("git status")).toBe("git status");
  });
});
