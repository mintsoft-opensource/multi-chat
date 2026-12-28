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

  it("codex: 읽기 전용은 -s read-only 로 넘기고, 추가 인자로 샌드박스를 정했으면 넘기지 않는다", () => {
    const args = (o: Partial<BuildOpts>) => preset("codex").build(opts(o)).args;
    const base = ["exec", "--json", "--skip-git-repo-check"];
    expect(args({})).toEqual([...base, "-s", "read-only", "-"]);
    expect(args({ sessionId: "t1" })).toEqual([...base, "-s", "read-only", "resume", "t1", "-"]);
    expect(args({ permission: "edit" })).toEqual([...base, "-s", "workspace-write", "-"]);
    for (const extraArgs of [
      ["-s", "workspace-write"],
      ["--sandbox=workspace-write"],
      ["-c", 'sandbox_mode="workspace-write"'],
      ["--dangerously-bypass-approvals-and-sandbox"],
    ])
      expect(args({ extraArgs })).toEqual([...base, ...extraArgs, "-"]);
    expect(args({ extraArgs: ["-c", "x=1"] })).toEqual([...base, "-s", "read-only", "-c", "x=1", "-"]);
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
    expect(def.build(opts())).toEqual({ args: ["--json"], stdin: "hi\nthere" });
    expect(def.build(opts({ model: "m1" })).args).toEqual(["--json", "--model", "m1"]);
    expect(def.name).toBe("x");
  });

  it("splitArgs", () => {
    expect(splitArgs(` -a 'b c'  "d e" f `)).toEqual(["-a", "b c", "d e", "f"]);
    expect(splitArgs("")).toEqual([]);
  });

  it("질문·모델 글을 그대로 넣는다 — $ 기호나 자리 표시와 같은 글이 있어도", () => {
    const def = customToDef({ id: "c3", name: "", program: "x", argsTemplate: "-m={model} -p {prompt}", parser: "text", color: "#fff" });
    const prompt = "a $$ b $& c $' d $` {model}";
    expect(def.build(opts({ prompt, model: "m$&" })).args).toEqual(["-m=m$&", "-p", prompt]);
  });

  it("모델이 비면 {model} 의 옵션 이름도 함께 뺀다", () => {
    const build = (argsTemplate: string, model?: string) =>
      customToDef({ id: "c4", name: "", program: "x", argsTemplate, parser: "text", color: "#fff" }).build(
        opts({ prompt: "hi", model }),
      ).args;
    expect(build("--model {model} -p {prompt}")).toEqual(["-p", "hi"]);
    expect(build("--model={model} -p {prompt}")).toEqual(["-p", "hi"]);
    // 값을 받는지 알 수 없는 다른 옵션은 건드리지 않는다
    expect(build("--json {model} {prompt}")).toEqual(["--json", "hi"]);
    expect(build("chat {model} {prompt}")).toEqual(["chat", "hi"]);
    expect(build("--model {model} -p {prompt}", "m1")).toEqual(["--model", "m1", "-p", "hi"]);
  });

  it("splitArgs — --이름='띄어 쓴 값' 도 한 인자, 그 밖의 가운데 따옴표는 그대로", () => {
    expect(splitArgs(`--a="x y" -c k='v w' "" it's`)).toEqual(["--a=x y", "-c", "k=v w", "", "it's"]);
    expect(splitArgs(`{"a":"b"} -c x="1" -c y=["p","q"]`)).toEqual(['{"a":"b"}', "-c", 'x="1"', "-c", 'y=["p","q"]']);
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

describe("로그인 상태 확인 (authCheck) — 실제 출력으로", () => {
  const check = (id: string) => preset(id).authCheck!;

  it("claude: `claude auth status` 의 JSON loggedIn", () => {
    expect(check("claude").args).toEqual(["auth", "status"]);
    const real = '{\n  "loggedIn": true,\n  "authMethod": "claude.ai",\n  "apiProvider": "firstParty"\n}\n';
    expect(check("claude").loggedIn(0, real)).toBe(true);
    expect(check("claude").loggedIn(1, '{"loggedIn": false}')).toBe(false);
    // 앞뒤에 다른 줄이 섞여도 JSON 만 읽는다
    expect(check("claude").loggedIn(0, `update available\n${real}`)).toBe(true);
    expect(check("claude").loggedIn(0, "not json")).toBeNull();
    expect(check("claude").loggedIn(0, '{"authMethod": "x"}')).toBeNull();
    expect(check("claude").loggedIn(null, "")).toBeNull();
  });

  it("codex: `codex login status` 는 글을 stderr 로 내므로 종료 코드로 — 0 로그인됨, 1 로그인 안 됨, 그 밖은 모름", () => {
    expect(check("codex").args).toEqual(["login", "status"]);
    expect(check("codex").loggedIn(0, "")).toBe(true);
    expect(check("codex").loggedIn(1, "")).toBe(false);
    // 예전 버전처럼 명령을 모르면(clap 사용법 오류 = 2) 로그인 여부를 알 수 없다
    expect(check("codex").loggedIn(2, "")).toBeNull();
    expect(check("codex").loggedIn(null, "")).toBeNull();
  });

  it("qwen: `qwen auth status` 의 인증 방식 줄 — 로그인 안 됨이 분명할 때만 false, 모르면 null", () => {
    expect(check("qwen").args).toEqual(["auth", "status"]);
    const real =
      "\n=== Authentication Status ===\n✓ Authentication Method: Qwen OAuth\n  Type: Free tier (discontinued 2026-04-15)\n  Limit: No longer available\n";
    expect(check("qwen").loggedIn(0, real)).toBe(true);
    expect(check("qwen").loggedIn(0, "=== Authentication Status ===\n✗ No authentication method configured.\n")).toBe(false);
    expect(check("qwen").loggedIn(1, "Not logged in")).toBe(false);
    expect(check("qwen").loggedIn(0, "something else")).toBeNull();
  });

  it("확인 명령이 없는 CLI(Gemini 등)·커스텀 에이전트는 묻지 않는다", () => {
    expect(preset("gemini").authCheck).toBeUndefined();
    expect(PRESETS.filter((p) => p.authCheck).map((p) => p.id)).toEqual(["claude", "codex", "qwen"]);
    expect(customToDef({ id: "c", name: "x", program: "x", argsTemplate: "", parser: "text", color: "#fff" }).authCheck).toBeUndefined();
  });
});
