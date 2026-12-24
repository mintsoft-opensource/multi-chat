import { describe, expect, it } from "vitest";
import { AUTH_RE, alertVisible, classifyFailure, parseResetTime } from "./agentAlerts";

const local = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo, d, h, mi).getTime();

describe("classifyFailure — 실패한 턴의 오류 글을 한도·로그인으로 나눈다", () => {
  it("실물 Codex 한도 글: 로컬 시각으로 풀리는 때를 읽는다 (굽은 따옴표 그대로)", () => {
    const codex =
      "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 27th, 2026 7:04 AM.";
    const now = local(2026, 11, 24, 9);
    expect(classifyFailure(codex, now)).toMatchObject({ kind: "limit", at: now, until: local(2026, 11, 27, 7, 4) });
  });

  it("Gemini 류 '다시 시도까지 남은 시간', Claude 의 epoch 초, '몇 시에 풀림'", () => {
    expect(classifyFailure("429 Too Many Requests. Please retry in 1m30s", 0)).toMatchObject({
      kind: "limit",
      until: 90_000,
    });
    // Gemini 실물 모양: 한도 줄의 남은 시간(소수 초)·"reset after 2h30m"
    const quota =
      "Quota exceeded for quota metric 'Generate Content API requests per minute' and limit 'GenerateContent request limit per minute for a region' of service 'generativelanguage.googleapis.com' for consumer 'project_number:123'. Please retry in 25.3s";
    expect(classifyFailure(quota, 1_000)).toMatchObject({ kind: "limit", at: 1_000, until: 26_300 });
    const capacity = "You have exhausted your capacity on this model. Your quota will reset after 2h30m.";
    expect(classifyFailure(capacity, 0)).toMatchObject({ kind: "limit", until: 2.5 * 3_600_000 });
    expect(classifyFailure("You have exhausted your capacity on this model.", 0)?.kind).toBe("limit");
    // Anthropic API 오류 형식
    expect(classifyFailure('{"type":"error","error":{"type":"rate_limit_error","message":"x"}}', 0)?.kind).toBe("limit");
    expect(classifyFailure("Claude AI usage limit reached|1735300000", 5)).toMatchObject({
      kind: "limit",
      at: 5,
      until: 1735300000000,
    });
    const morning = local(2026, 11, 24, 10, 0);
    expect(classifyFailure("5-hour limit reached ∙ resets 3pm", morning)).toMatchObject({
      kind: "limit",
      until: local(2026, 11, 24, 15, 0),
    });
    // 이미 15시가 지났으면 다음 날 15시
    const evening = local(2026, 11, 24, 16, 0);
    expect(classifyFailure("5-hour limit reached ∙ resets 3pm", evening)?.until).toBe(local(2026, 11, 25, 15, 0));
  });

  it("'다시 시도' 남은 시간만 있는 줄은 한도가 아니다 — 네트워크 재시도 줄이 배지가 되지 않게 (brief 원문 입력)", () => {
    expect(classifyFailure("Please retry in 1m30s", 0)).toBeNull();
    expect(classifyFailure("request failed (ECONNRESET), retry in 5s", 0)).toBeNull();
  });

  it("풀리는 시각은 한도를 알린 줄에서 먼저 읽는다 — 다른 줄의 '다시 시도'가 이기지 않게", () => {
    const now = local(2026, 11, 24, 9);
    const text =
      "종료 코드 1\nnetwork error, retry in 5s\nYou’ve hit your usage limit. Try again at Dec 27th, 2026 7:04 AM.";
    expect(classifyFailure(text, now)?.until).toBe(local(2026, 11, 27, 7, 4));
    // 한도 줄에 시각이 없으면 전체 글에서 읽는다
    expect(classifyFailure("Rate limit exceeded\nretry after 30s", 0)?.until).toBe(30_000);
  });

  it("경로 속 낱말은 한도·로그인 근거가 아니다 (스택 경로·바꾼 파일)", () => {
    expect(classifyFailure("    at node_modules/express-rate-limit/dist/index.cjs:12:5", 1)).toBeNull();
    expect(classifyFailure("at C:\\Users\\me\\npm\\node_modules\\rate-limiter\\index.js", 1)).toBeNull();
    expect(classifyFailure("wrote src/auth/session.ts", 1)).toBeNull();
  });

  it("풀리는 시각을 못 읽어도 한도로 분류한다 (until 없음)", () => {
    const a = classifyFailure('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}', 1);
    expect(a).toMatchObject({ kind: "limit", at: 1 });
    expect(a).not.toHaveProperty("until");
    expect(classifyFailure("Rate limit exceeded", 1)?.kind).toBe("limit");
    expect(classifyFailure("You exceeded your current quota", 1)?.kind).toBe("limit");
    expect(classifyFailure("Too many requests", 1)?.kind).toBe("limit");
  });

  it("한도를 먼저 본다 — 로그인 낱말이 함께 있어도 한도", () => {
    expect(classifyFailure("API key rate limit reached", 1)?.kind).toBe("limit");
  });

  it("로그인 문제로 보이는 글은 auth", () => {
    expect(classifyFailure("Please run /login", 1)).toMatchObject({ kind: "auth", at: 1, message: "Please run /login" });
    expect(classifyFailure("종료 코드 1\n401 Unauthorized", 1)?.kind).toBe("auth");
    expect(classifyFailure("Invalid API key", 1)?.kind).toBe("auth");
    expect(classifyFailure("Invalid API key · Please run /login", 1)?.kind).toBe("auth");
    expect(classifyFailure("unexpected status 401 from https://api.example.com/v1/responses", 1)?.kind).toBe("auth");
    expect(classifyFailure("You are not logged in", 1)?.kind).toBe("auth");
    expect(classifyFailure("OAuth token has expired", 1)?.kind).toBe("auth");
    expect(classifyFailure("Error: invalid credentials", 1)?.kind).toBe("auth");
    expect(classifyFailure("Could not load the default credentials", 1)?.kind).toBe("auth");
    expect(classifyFailure("Please log in again", 1)?.kind).toBe("auth");
    expect(classifyFailure("You need to log in first", 1)?.kind).toBe("auth");
    expect(classifyFailure("Failed to log in: token rejected", 1)?.kind).toBe("auth");
    expect(classifyFailure("Error: login required", 1)?.kind).toBe("auth");
  });

  it("로그인과 무관한데 넓은 AUTH_RE 에는 걸리는 글은 auth 가 아니다 (상태 알림은 저장되므로 좁게 본다)", () => {
    for (const text of [
      "SyntaxError: Unexpected token at line 401",
      "error: cannot find module './author'",
      "wrote src/auth/session.ts",
      "Loaded cached credentials.\nError: ENOENT",
      "Author: someone",
      // 띄어 쓴 log in 이 로그 이야기일 때
      "See the log in ~/.codex/log/x.log",
      "write log in progress failed",
    ]) {
      expect(AUTH_RE.test(text)).toBe(true); // 턴의 로그인 안내(TurnView)는 넓은 그대로
      expect(classifyFailure(text, 1)).toBeNull();
    }
  });

  it("한도·로그인과 무관한 오류, 빈 글은 null", () => {
    expect(classifyFailure("ENOENT", 1)).toBeNull();
    expect(classifyFailure("종료 코드 1", 1)).toBeNull();
    expect(classifyFailure("", 1)).toBeNull();
    // 숫자 429 만 우연히 들어 있는 글은 한도가 아니다
    expect(classifyFailure("SyntaxError at line 429", 1)).toBeNull();
  });

  it("알림에 붙는 글은 한도·로그인을 알린 줄 (길면 자른다)", () => {
    const a = classifyFailure("종료 코드 1\nwarning: x\nError: Rate limit exceeded for model", 1);
    expect(a?.message).toBe("Error: Rate limit exceeded for model");
    const long = classifyFailure(`usage limit ${"x".repeat(1000)}`, 1);
    expect(long?.message?.length).toBeLessThanOrEqual(301);
  });
});

describe("parseResetTime — 풀리는 시각", () => {
  const now = local(2026, 11, 24, 10, 0);

  it("남은 시간: 초·분·시간 (소수 초 포함)", () => {
    expect(parseResetTime("retry in 25s", 1000)).toBe(26_000);
    expect(parseResetTime("Please retry in 49.5s.", 0)).toBe(49_500);
    expect(parseResetTime("try again in 2 hours", 0)).toBe(7_200_000);
    expect(parseResetTime("Please try again in 5 minutes", 0)).toBe(300_000);
    expect(parseResetTime("retry after 1h2m3s", 0)).toBe(3_723_000);
    expect(parseResetTime("retry in 500ms", 0)).toBe(500);
  });

  it("epoch: 초(10자리)와 밀리초(13자리)", () => {
    expect(parseResetTime("Claude AI usage limit reached|1735300000", now)).toBe(1735300000000);
    expect(parseResetTime("limit reached|1735300000123", now)).toBe(1735300000123);
  });

  it("날짜와 시각 — 해가 없으면 지나지 않은 쪽", () => {
    expect(parseResetTime("try again at Dec 27th, 2026 7:04 AM.", now)).toBe(local(2026, 11, 27, 7, 4));
    expect(parseResetTime("try again at Jan 2nd 9:30 PM", now)).toBe(local(2027, 0, 2, 21, 30));
    expect(parseResetTime("resets Dec 28, 9am", now)).toBe(local(2026, 11, 28, 9, 0));
  });

  it("시각만: 지금 이후 첫 그 시각 (오전·오후·24시간제)", () => {
    expect(parseResetTime("resets 3pm", now)).toBe(local(2026, 11, 24, 15, 0));
    expect(parseResetTime("Your limit will reset at 9:15 am", now)).toBe(local(2026, 11, 25, 9, 15));
    expect(parseResetTime("resets at 12am", now)).toBe(local(2026, 11, 25, 0, 0));
    expect(parseResetTime("resets at 12pm", now)).toBe(local(2026, 11, 24, 12, 0));
    expect(parseResetTime("resets at 18:30", now)).toBe(local(2026, 11, 24, 18, 30));
  });

  it("시간대가 적혀 있으면 그 시간대의 시각 (resets at 3pm (Asia/Seoul))", () => {
    const utcMidnight = Date.UTC(2026, 11, 24, 0, 0); // = 서울 09:00
    expect(parseResetTime("resets at 3pm (Asia/Seoul)", utcMidnight)).toBe(Date.UTC(2026, 11, 24, 6, 0));
    const afterThree = Date.UTC(2026, 11, 24, 7, 0); // = 서울 16:00 → 다음 날 15:00
    expect(parseResetTime("resets 3pm (Asia/Seoul)", afterThree)).toBe(Date.UTC(2026, 11, 25, 6, 0));
    // 모르는 시간대는 로컬로 본다
    expect(parseResetTime("resets 3pm (Mars/Olympus)", now)).toBe(local(2026, 11, 24, 15, 0));
  });

  it("못 읽으면 undefined — 시각처럼 보이지 않는 숫자는 시각으로 보지 않는다", () => {
    expect(parseResetTime("usage limit reached", now)).toBeUndefined();
    expect(parseResetTime("resets 3", now)).toBeUndefined();
    expect(parseResetTime("resets at 25:00", now)).toBeUndefined();
    expect(parseResetTime("try again at Foo 31st 7:04 AM", now)).toBeUndefined();
  });
});

describe("alertVisible", () => {
  it("풀리는 시각이 지나면 보이지 않고, 시각이 없으면 계속 보인다", () => {
    expect(alertVisible({ kind: "limit", at: 0, until: 100 }, 99)).toBe(true);
    expect(alertVisible({ kind: "limit", at: 0, until: 100 }, 100)).toBe(false);
    expect(alertVisible({ kind: "limit", at: 0 }, 1e15)).toBe(true);
    expect(alertVisible({ kind: "auth", at: 0 }, 1e15)).toBe(true);
  });
});
