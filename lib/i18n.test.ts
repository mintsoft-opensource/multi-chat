import { isValidElement, type ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PRESETS } from "./agents";
import { chatToMarkdown } from "./exportChat";
import {
  detectLocale,
  getLocale,
  relocalize,
  resolveLanguage,
  rich,
  setLocale,
  subscribeLocale,
  t,
  tn,
  type MessageKey,
} from "./i18n";
import { en } from "./locales/en";
import { ko } from "./locales/ko";
import { ACTIVITY_KEYS, createParser } from "./parsers";
import { relocalizeTurnError, useApp } from "./store";
import { synthesisLabel } from "./synthesis";

const HANGUL = /[가-힣]/;
const vars = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

afterEach(() => {
  setLocale("ko");
  vi.unstubAllGlobals();
});

describe("사전", () => {
  it("한국어와 영어 사전의 키가 같다", () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(ko).sort());
  });

  it("빈 문구가 없다", () => {
    for (const [k, v] of [...Object.entries(ko), ...Object.entries(en)]) expect(v.trim(), k).not.toBe("");
  });

  it("두 언어가 같은 자리표시({name} 등)를 쓴다", () => {
    for (const k of Object.keys(ko) as MessageKey[]) expect(vars(en[k]), k).toEqual(vars(ko[k]));
  });

  it("영어 사전에는 한글이 없다", () => {
    for (const [k, v] of Object.entries(en)) expect(HANGUL.test(v), k).toBe(false);
  });

  it("복수형 키는 _one 과 _other 가 짝을 이룬다", () => {
    const keys = new Set(Object.keys(ko));
    for (const k of keys) {
      if (k.endsWith("_one")) expect(keys.has(k.replace(/_one$/, "_other")), k).toBe(true);
      if (k.endsWith("_other")) expect(keys.has(k.replace(/_other$/, "_one")), k).toBe(true);
    }
  });

  it("작업 폴더 분리 문구는 실제 폴더를 한 이름(원래 폴더 · original folder)으로 부르고 사본은 에이전트 작업 폴더라 한다", () => {
    const isolation = (Object.keys(en) as MessageKey[]).filter((k) =>
      /^(isolate\.|changes\.|store\.ws|store\.isolate|export\.applied)/.test(k),
    );
    for (const k of isolation) expect(en[k], k).not.toMatch(/working folder/i);
    const real: MessageKey[] = [
      "store.wsApplied_one",
      "store.wsApplied_other",
      "store.wsApplyFailed",
      "store.wsAlreadyApplied",
      "store.wsSynced_one",
      "store.wsSynced_other",
      "store.isolateNotGit",
      "store.isolateLater",
      "isolate.sync",
      "isolate.syncDesc",
      "changes.apply",
      "changes.applied",
      "changes.skipped_one",
      "changes.skipped_other",
      "store.wsCopySkipped_one",
      "store.wsCopySkipped_other",
      "export.applied",
    ];
    for (const k of real) {
      expect(en[k], k).toMatch(/original folder/);
      expect(ko[k], k).toContain("원래 폴더");
    }
    const copy: MessageKey[] = [
      "changes.skippedWhere_one",
      "changes.skippedWhere_other",
      "changes.openFolder",
      "store.wsCopySkipped_one",
      "store.wsCopySkipped_other",
      "isolate.triggerOn",
      "isolate.leadOn",
      "stage.isolated",
    ];
    for (const k of copy) {
      expect(en[k], k).toMatch(/agent(?:'s)? work folder/);
      expect(ko[k], k).toContain("에이전트 작업 폴더");
    }
    // 사본을 다른 이름(프로젝트 사본)으로 부르지 않는다 — 용어 풀이(isolate.point1)만 "프로젝트의 사본"으로 설명한다.
    for (const k of isolation.filter((k) => k !== "isolate.point1")) {
      expect(ko[k], k).not.toMatch(/프로젝트(?:의)? 사본/);
      expect(en[k], k).not.toMatch(/copy of the project/);
    }
    // 용어를 넣느라 말이 겹치거나 어색해지지 않게 ("에이전트마다 자기 에이전트 작업 폴더" · "… is on")
    for (const k of [...isolation, "stage.isolated" as MessageKey]) {
      expect(ko[k], k).not.toMatch(/에이전트마다 자기 에이전트/);
      expect(en[k], k).not.toMatch(/Separate work folders is (?:on|off)/i);
    }
  });
});

describe("번역 함수", () => {
  it("{name} 자리를 채우고, 모르는 자리는 그대로 둔다", () => {
    setLocale("en");
    expect(t("install.title", { name: "Codex" })).toBe("Install Codex");
    expect(t("install.title")).toBe("Install {name}");
    setLocale("ko");
    expect(t("install.title", { name: "Codex" })).toBe("Codex 설치");
  });

  it("영어는 개수에 따라 단수·복수를 고른다", () => {
    setLocale("en");
    expect(tn("diff.folded", 1)).toBe("1 identical line");
    expect(tn("diff.folded", 3)).toBe("3 identical lines");
    expect(tn("diff.folded", 0)).toBe("0 identical lines");
    setLocale("ko");
    expect(tn("diff.folded", 1)).toBe("같은 줄 1개");
  });

  it("rich 는 자리에 요소를 끼운다", () => {
    setLocale("en");
    const el = rich("about.version", { version: "1.2.3" }) as ReactElement<{ children: unknown[] }>;
    expect(isValidElement(el)).toBe(true);
    expect(el.props.children.join("")).toBe("Version 1.2.3");
  });

  it("저장된 문구는 어느 언어로 저장됐든 지금 언어로 바꾸고, 모르는 문구는 그대로 둔다", () => {
    setLocale("en");
    expect(relocalize(ko["activity.thinking"], ACTIVITY_KEYS)).toBe(en["activity.thinking"]);
    setLocale("ko");
    expect(relocalize(en["activity.shell"], ACTIVITY_KEYS)).toBe(ko["activity.shell"]);
    expect(relocalize("Bash", ACTIVITY_KEYS)).toBe("Bash");
  });

  it("값이 든 문구({code}, {dirs})도 어느 언어로 저장됐든 지금 언어로 다시 채운다", () => {
    setLocale("ko");
    const warnKo = t("store.missingDirs", { dirs: "D:\\a, D:\\b" });
    setLocale("en");
    const keys: MessageKey[] = ["store.exitCode", "store.exitAbnormal", "parser.requestFailed", "parser.error"];
    expect(relocalize("종료 코드 1", keys)).toBe("Exit code 1");
    // {code} 자리는 숫자만 — CLI 가 낸 비슷한 글은 앱 문구로 보지 않는다
    expect(relocalize("Exit code 1: npm ERR! foo", keys)).toBe("Exit code 1: npm ERR! foo");
    expect(relocalize(warnKo, ["store.missingDirs"])).toBe(
      "Skipped extra folders that couldn't be found: D:\\a, D:\\b",
    );
    setLocale("ko");
    expect(relocalize("Exit code -1073741510", keys)).toBe("종료 코드 -1073741510");
    expect(relocalize(en["store.exitAbnormal"], keys)).toBe(ko["store.exitAbnormal"]);
    // 모르는 글, 틀과 비슷하지만 다른 글은 그대로 (이전에 저장된 대화가 깨지지 않는다)
    expect(relocalize("Exit code", keys)).toBe("Exit code");
    expect(relocalize("종료 코드 1 (추가)", ["store.exitCode"])).toBe("종료 코드 1 (추가)");
    expect(relocalize("(정규식) [특수] 문자 $1", keys)).toBe("(정규식) [특수] 문자 $1");
  });

  it("턴 오류 글은 앱이 쓴 머리줄만 바꾸고, CLI 가 낸 줄은 무슨 글이든 그대로 둔다", () => {
    setLocale("ko");
    // finalizeTurn 이 쓰는 꼴: 첫 줄 = 종료 머리줄, 다음 줄부터 stderr
    const saved = `${t("store.exitCode", { code: 1 })}\nError\nUnknown error\nExit code 1: npm ERR! foo\n오류`;
    setLocale("en");
    expect(relocalizeTurnError(saved)).toBe("Exit code 1\nError\nUnknown error\nExit code 1: npm ERR! foo\n오류");
    expect(relocalizeTurnError("종료 코드 -1073741510")).toBe("Exit code -1073741510");
    expect(relocalizeTurnError(`${ko["store.exitAbnormal"]}\nboom`)).toBe(`${en["store.exitAbnormal"]}\nboom`);
    // 첫 줄이라도 CLI 글(코드 자리가 숫자가 아님)이면 그대로
    expect(relocalizeTurnError("Exit code 1: npm ERR! foo\n종료 코드 2")).toBe(
      "Exit code 1: npm ERR! foo\n종료 코드 2",
    );
    // 파서가 채운 대체 문구는 글 전체가 그것 하나일 때만
    expect(relocalizeTurnError("알 수 없는 오류")).toBe("Unknown error");
    expect(relocalizeTurnError("요청이 실패했습니다")).toBe("The request failed");
    expect(relocalizeTurnError("오류\n요청이 실패했습니다")).toBe("오류\n요청이 실패했습니다");
    expect(relocalizeTurnError("rate limit exceeded")).toBe("rate limit exceeded");
    setLocale("ko");
    expect(relocalizeTurnError("Exit code 3\nUnknown error")).toBe("종료 코드 3\nUnknown error");
  });

  it("언어를 바꾸면 구독자에게 알리고 html lang 을 바꾼다", () => {
    const doc = { documentElement: { lang: "ko" } };
    vi.stubGlobal("document", doc);
    const seen: string[] = [];
    const off = subscribeLocale(() => seen.push(getLocale()));
    setLocale("en");
    setLocale("en");
    off();
    setLocale("ko");
    expect(seen).toEqual(["en"]);
    expect(doc.documentElement.lang).toBe("ko");
  });
});

describe("자동 언어", () => {
  it("시스템 언어가 한국어면 한국어, 아니면 영어", () => {
    expect(detectLocale("ko-KR")).toBe("ko");
    expect(detectLocale("KO")).toBe("ko");
    expect(detectLocale("en-US")).toBe("en");
    expect(detectLocale("ja-JP")).toBe("en");
    expect(detectLocale("")).toBe("en");
  });

  it("auto 와 저장 안 된 값은 시스템 언어를, 직접 고른 값은 그 언어를 쓴다", () => {
    expect(resolveLanguage(undefined, "ko-KR")).toBe("ko");
    expect(resolveLanguage("auto", "ko-KR")).toBe("ko");
    expect(resolveLanguage("auto", "en-GB")).toBe("en");
    expect(resolveLanguage("ko", "en-US")).toBe("ko");
    expect(resolveLanguage("en", "ko-KR")).toBe("en");
  });
});

describe("영어 화면 (lib 코드)", () => {
  it("설정에서 언어를 바꾸면 스토어 알림도 영어로 나온다", async () => {
    useApp.setState({
      rounds: [{ id: "r1", seq: 1, prompt: "q", agentIds: ["claude", "codex"], startedAt: 1 }],
      conversations: {},
      chatLoading: false,
      toasts: [],
    });
    useApp.getState().setLanguage("en");
    expect(getLocale()).toBe("en");
    expect(useApp.getState().settings.language).toBe("en");
    expect(await useApp.getState().synthesize("claude", "r1", ["codex"])).toBe(false);
    expect(useApp.getState().toasts.at(-1)?.text).toBe(en["store.synthNeed"]);
  });

  it("파서의 활동 이름이 영어로 나온다", () => {
    setLocale("en");
    const feed = createParser("claude");
    const ev = feed(
      JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_start", index: 0, content_block: { type: "thinking" } },
      }),
    );
    expect(ev).toContainEqual(expect.objectContaining({ kind: "activity", label: "Thinking" }));
  });

  it("에이전트 키 이름과 합쳐 정리하기 라벨이 영어로 나온다", () => {
    setLocale("en");
    const claude = PRESETS.find((p) => p.id === "claude");
    expect(claude?.env?.[0].label).toBe("Anthropic API key");
    expect(synthesisLabel(["Codex", "Gemini"], true)).toBe("Merge: compare my answer with Codex · Gemini");
  });

  it("마크다운 내보내기가 영어로 적힌다", () => {
    setLocale("en");
    const md = chatToMarkdown({
      title: "",
      createdAt: 1000,
      updatedAt: 2000,
      project: { name: "api", dirs: ["D:\\api"] },
      session: {
        rounds: [{ id: "r1", seq: 1, prompt: "How do I run tests?", agentIds: ["claude"], startedAt: 1000 }],
        conversations: {
          claude: {
            sessionId: null,
            turns: [
              {
                id: "t1",
                agentId: "claude",
                roundId: "r1",
                prompt: "How do I run tests?",
                text: "Run npm test.",
                activities: [],
                warnings: [],
                stderr: [],
                raw: [],
                status: "done",
                startedAt: 1000,
                endedAt: 3000,
              },
            ],
          },
        },
      },
      agentName: () => "Claude Code",
      formatTime: (ms) => `T${ms}`,
    });
    expect(md).toContain("# Untitled chat");
    expect(md).toContain("## Question 1");
    expect(md).toContain("- Agents: Claude Code");
    expect(HANGUL.test(md)).toBe(false);
  });
});
