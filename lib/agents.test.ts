import { describe, expect, it } from "vitest";
import { PRESETS, customToDef, installCommand, splitArgs, type BuildOpts } from "./agents";
import { finalizeTurn, withHistory, type Turn } from "./store";

const preset = (id: string) => PRESETS.find((p) => p.id === id)!;
const opts = (o: Partial<BuildOpts> = {}): BuildOpts => ({
  prompt: "hi\nthere",
  sessionId: null,
  model: null,
  permission: "safe",
  extraArgs: [],
  ...o,
});

describe("프리셋 인자", () => {
  it("id 가 겹치지 않는다", () => {
    const ids = PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("claude: stdin 프롬프트 + resume + 권한", () => {
    const r = preset("claude").build(opts({ sessionId: "s1", model: "sonnet", permission: "edit" }));
    expect(r.stdin).toBe("hi\nthere");
    expect(r.args).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--model",
      "sonnet",
      "--resume",
      "s1",
      "--permission-mode",
      "acceptEdits",
    ]);
  });

  it("codex: 옵션·추가 인자는 resume 앞, `-` 는 맨 끝 (실제 CLI 로 확인한 순서)", () => {
    const r = preset("codex").build(opts({ sessionId: "t1", extraArgs: ["-c", "x=1"], permission: "full" }));
    expect(r.args).toEqual([
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--dangerously-bypass-approvals-and-sandbox",
      "-c",
      "x=1",
      "resume",
      "t1",
      "-",
    ]);
    expect(r.stdin).toBe("hi\nthere");
  });

  it("codex: 쉼표가 든 이미지 경로는 --image= 로 넘기지 않는다 (codex 가 값을 쉼표로 나눈다)", () => {
    const r = preset("codex").build(
      opts({ sessionId: "t1", images: ["C:\\att\\a.png", "C:\\att\\b,c.png", "C:\\att\\d.png"] }),
    );
    expect(r.args.slice(-4)).toEqual(["t1", "--image=C:\\att\\a.png", "--image=C:\\att\\d.png", "-"]);
    expect(r.args.join(" ")).not.toContain("b,c.png");
  });

  it("인자 방식 에이전트는 프롬프트를 마지막 인자로", () => {
    const r = preset("copilot").build(opts({ permission: "full" }));
    expect(r.stdin).toBeNull();
    expect(r.args.slice(-2)).toEqual(["-p", "hi\nthere"]);
    expect(r.args).toContain("--allow-all-tools");
  });

  it("resume 없는 에이전트는 세션 인자를 넣지 않는다", () => {
    for (const p of PRESETS.filter((x) => !x.resume)) {
      const r = p.build(opts({ sessionId: "zzz" }));
      expect(r.args.join(" ")).not.toContain("zzz");
    }
  });

  it("설치 명령: 플랫폼별, 없으면 null", () => {
    expect(installCommand(preset("gemini"), "windows")).toBe("npm install -g @google/gemini-cli");
    expect(installCommand(preset("cursor"), "windows")).toBeNull();
    expect(installCommand(preset("cursor"), "unix")).toContain("cursor.com/install");
  });
});

describe("커스텀 에이전트", () => {
  it("{prompt} 가 있으면 인자로, 따옴표 인자 유지", () => {
    const def = customToDef({
      id: "c1",
      name: "My",
      program: "my-cli",
      argsTemplate: `ask --style "very short" {prompt}`,
      parser: "text",
      color: "#fff",
    });
    expect(def.build(opts())).toEqual({ args: ["ask", "--style", "very short", "hi\nthere"], stdin: null });
  });

  it("{prompt} 가 없으면 stdin, {model} 은 비면 빠진다", () => {
    const def = customToDef({ id: "c2", name: "", program: "x", argsTemplate: "--json --model {model}", parser: "claude", color: "#fff" });
    expect(def.build(opts())).toEqual({ args: ["--json", "--model"], stdin: "hi\nthere" });
    expect(def.build(opts({ model: "m1" })).args).toEqual(["--json", "--model", "m1"]);
    expect(def.name).toBe("x");
  });

  it("splitArgs", () => {
    expect(splitArgs(` -a 'b c'  "d e" f `)).toEqual(["-a", "b c", "d e", "f"]);
    expect(splitArgs("")).toEqual([]);
  });
});

describe("턴 확정", () => {
  const base: Turn = {
    id: "t",
    agentId: "a",
    prompt: "q",
    text: "",
    activities: [],
    warnings: [],
    stderr: [],
    raw: [],
    status: "running",
    startedAt: 0,
  };

  it("0 이 아닌 종료 코드는 본문이 있어도 오류 + stderr 꼬리", () => {
    const t = finalizeTurn({ ...base, text: "partial\n", stderr: ["boom"] }, 1, false);
    expect(t.status).toBe("error");
    expect(t.text).toBe("partial");
    expect(t.error).toBe("종료 코드 1\nboom");
  });

  it("JSON 아닌 출력만 있으면 raw 를 본문으로", () => {
    expect(finalizeTurn({ ...base, raw: ["a", "b"] }, 0, false)).toMatchObject({ status: "done", text: "a\nb" });
  });

  it("취소 우선", () => {
    expect(finalizeTurn({ ...base, error: "x" }, null, true).status).toBe("cancelled");
  });

  it("이전 대화 첨부는 완료된 턴만", () => {
    const r = withHistory(
      [
        { ...base, prompt: "first", text: "one", status: "done" },
        { ...base, prompt: "failed", text: "", status: "error" },
      ],
      "next",
    );
    expect(r.used).toBe(true);
    expect(r.prompt).toContain("User:\nfirst\n\nAssistant:\none");
    expect(r.prompt).not.toContain("failed");
    expect(r.prompt.endsWith("Current question:\nnext")).toBe(true);
  });
});

describe("API 키 환경 변수", () => {
  it("qwen: OPENAI_API_KEY 가 저장돼 있을 때만 --auth-type openai", () => {
    expect(preset("qwen").build(opts()).args).not.toContain("--auth-type");
    const args = preset("qwen").build(opts({ env: ["OPENAI_API_KEY"] })).args;
    expect(args.slice(args.indexOf("--auth-type"), args.indexOf("--auth-type") + 2)).toEqual(["--auth-type", "openai"]);
  });

  it("같은 변수는 한 번만, 쓰는 에이전트를 모은다", async () => {
    const { envCatalog } = await import("./agents");
    const cat = envCatalog(PRESETS);
    const names = cat.map((c) => c.spec.name);
    expect(new Set(names).size).toBe(names.length);
    const anthropic = cat.find((c) => c.spec.name === "ANTHROPIC_API_KEY")!;
    expect(anthropic.agents.map((a) => a.id)).toEqual(expect.arrayContaining(["claude", "opencode", "aider"]));
    expect(cat.find((c) => c.spec.name === "OPENAI_BASE_URL")!.spec.secret).toBe(false);
  });

  it("커스텀 에이전트: 쉼표·공백 구분, 잘못된 이름은 카탈로그에서 제외", async () => {
    const { envCatalog } = await import("./agents");
    const def = customToDef({
      id: "c3",
      name: "X",
      program: "x",
      argsTemplate: "",
      parser: "text",
      color: "#fff",
      envKeys: "MY_KEY, OTHER_TOKEN bad-name",
    });
    expect(def.env?.map((e) => e.name)).toEqual(["MY_KEY", "OTHER_TOKEN", "bad-name"]);
    expect(envCatalog([def]).map((c) => c.spec.name)).toEqual(["MY_KEY", "OTHER_TOKEN"]);
  });
});
