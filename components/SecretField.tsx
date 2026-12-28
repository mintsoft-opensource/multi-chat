"use client";

import { useState } from "react";
import clsx from "clsx";
import { Eye, EyeOff, KeyRound, Trash2 } from "lucide-react";
import type { AgentDef, EnvSpec } from "@/lib/agents";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { AgentTip, Button, IconButton, fieldClass } from "./ui";

/**
 * 환경 변수 하나(API 키·엔드포인트)의 저장 상태와 입력.
 * 값은 OS 자격 증명 저장소로 바로 가고, 화면에는 끝 4자리 미리보기만 남는다.
 */
export function SecretField({ spec, agents, compact }: { spec: EnvSpec; agents?: AgentDef[]; compact?: boolean }) {
  const t = useT();
  const status = useApp((s) => s.secrets[spec.name]);
  const { saveSecret, removeSecret } = useApp.getState();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stored = !!status?.stored;
  const open = editing || !stored;

  const save = async () => {
    if (!value.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await saveSecret(spec.name, value);
      setValue("");
      setEditing(false);
      setShow(false);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await removeSecret(spec.name);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={clsx("space-y-2", !compact && "py-4")}>
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="text-[13.5px] font-medium text-fg">{spec.label}</span>
            <code className="font-mono text-[12px] text-fg-3">{spec.name}</code>
          </p>
          {spec.hint && <p className="mt-0.5 text-xs leading-5 text-fg-3">{spec.hint}</p>}
        </div>
        {agents && agents.length > 0 && (
          <p
            className="flex max-w-[45%] shrink-0 flex-wrap items-center justify-end gap-x-3 gap-y-0.5 pt-0.5 text-xs text-fg-2"
            title={t("secret.usedBy", { names: agents.map((a) => a.name).join(", ") })}
          >
            {agents.slice(0, 3).map((a) => (
              <span key={a.id} className="flex items-center gap-1.5">
                <AgentTip color={a.color} size={8} />
                {a.name}
              </span>
            ))}
            {agents.length > 3 && <span className="text-fg-3">{t("common.more", { n: agents.length - 3 })}</span>}
          </p>
        )}
      </div>

      {stored && !editing ? (
        <div className="flex items-center gap-2">
          <span className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md bg-chassis px-2.5 shadow-[inset_0_0_0_1px_var(--color-line-2)]">
            <KeyRound className="size-3.5 shrink-0 text-ok" />
            <span className="truncate font-mono text-[12.5px] text-fg-2">{status?.preview}</span>
            <span className="ml-auto shrink-0 text-xs text-fg-3">{t("secret.saved")}</span>
          </span>
          <Button onClick={() => setEditing(true)}>{t("secret.change")}</Button>
          <IconButton
            label={t("secret.delete", { name: spec.name })}
            className="size-8"
            onClick={() => void remove()}
            disabled={busy}
          >
            <Trash2 />
          </IconButton>
        </div>
      ) : (
        open && (
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <span className="relative min-w-0 flex-1">
              <input
                type={spec.secret && !show ? "password" : "text"}
                value={value}
                autoComplete="off"
                spellCheck={false}
                aria-label={`${spec.label} (${spec.name})`}
                placeholder={
                  status?.system
                    ? t("secret.systemPlaceholder")
                    : spec.secret
                      ? t("secret.pasteKey")
                      : t("secret.enterValue")
                }
                onChange={(e) => setValue(e.target.value)}
                // 쓰던 값이 있으면 Esc 는 그 값만 지운다 — 설정 창이 닫히며 붙여 넣은 키가 말없이 사라지지 않게.
                data-own-escape={value || editing ? "" : undefined}
                onKeyDown={(e) => {
                  if (e.key !== "Escape" || e.nativeEvent.isComposing || !(value || editing)) return;
                  e.stopPropagation();
                  setValue("");
                  setEditing(false);
                }}
                className={clsx(fieldClass, "font-mono text-[12.5px] placeholder:font-sans", spec.secret && "pr-9")}
              />
              {spec.secret && (
                <button
                  type="button"
                  aria-label={show ? t("secret.hide") : t("secret.show")}
                  title={show ? t("secret.hide") : t("secret.show")}
                  onClick={() => setShow((v) => !v)}
                  className="absolute top-1/2 right-1 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded text-fg-3 hover:bg-raised hover:text-fg"
                >
                  {show ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                </button>
              )}
            </span>
            {/* 값을 넣어야 저장 버튼이 나타난다 — 빈 칸마다 비활성 버튼이 줄 서지 않게 */}
            {value.trim() && (
              <Button type="submit" variant="primary" disabled={busy}>
                {t("common.save")}
              </Button>
            )}
            {editing && (
              <Button variant="ghost" onClick={() => (setEditing(false), setValue(""))}>
                {t("common.cancel")}
              </Button>
            )}
          </form>
        )
      )}
      {!error && status?.error && (
        <p className="text-xs leading-5 text-danger-fg">{t("secret.unreadable", { error: status.error })}</p>
      )}
      {error && <p className="text-xs text-danger-fg">{error}</p>}
    </div>
  );
}
