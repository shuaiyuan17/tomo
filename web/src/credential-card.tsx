import { useEffect, useRef, useState, type FormEvent } from "react";
import { Eye, EyeOff, KeyRound } from "lucide-react";
import { ApiError, submitCredential, type WebBootstrap } from "./api.js";
import { useAgentName } from "./agent-name.js";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { Tip } from "@/components/ui/tooltip";
import type { WebCredentialRequest } from "../../src/web/protocol.js";
import { i18n, Trans, useTranslation } from "./i18n/index.js";

/** What the card says when the daemon refuses an answer (fixed codes only: no response echoes the value). */
export function credentialError(code: string): string {
  if (code === "credential_expired") return i18n.t("chat:credential.error.expired");
  if (code === "credential_unknown") return i18n.t("chat:credential.error.unknown");
  if (code === "invalid_value") return i18n.t("chat:credential.error.invalid");
  if (code === "epoch_changed") return i18n.t("chat:credential.error.restarted");
  if (code === "credential_store_unavailable") return i18n.t("chat:credential.error.store");
  return i18n.t("chat:permission.error.other");
}

/** Whole minutes and seconds left, for the card's countdown. */
export function timeLeft(expiresAt: number, now: number): string {
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * The credential broker's password card. The value is read from the field
 * (never React state, never a message view), the field is cleared before the
 * request leaves, and it goes to POST /credentials/<id>, never /messages: no
 * chat bubble, no request journal, no transcript. The card goes when the
 * daemon withdraws the request (the `credential-request` event).
 */
export function CredentialCard({ request, bootstrap, refresh }: { request: WebCredentialRequest; bootstrap?: WebBootstrap; refresh: () => Promise<WebBootstrap> }) {
  const agent = useAgentName();
  const { t } = useTranslation("chat");
  const field = useRef<HTMLInputElement>(null);
  const [visible, setVisible] = useState(false);
  /** The daemon's refusal code (worded at render, so it follows the language); null: none. */
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { setError(null); setBusy(false); setVisible(false); field.current?.focus(); }, [request.id]);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1_000); return () => clearInterval(t); }, []);
  // Whatever happens, the field never outlives the card.
  useEffect(() => () => { if (field.current) field.current.value = ""; }, []);

  const answer = async (input: { value: string } | { cancel: true }) => {
    if (!bootstrap || busy) return;
    setBusy(true); setError(null);
    try { await submitCredential(request.id, input, bootstrap, refresh); }
    catch (err) { setError(err instanceof ApiError ? err.code : ""); }
    finally { setBusy(false); }
  };
  const store = (event: FormEvent) => {
    event.preventDefault();
    const value = field.current?.value ?? "";
    if (field.current) field.current.value = "";
    if (!value) return;
    setVisible(false); // A retry starts hidden again.
    void answer({ value });
  };
  const toggleLabel = visible ? t("credential.hideValue") : t("credential.showValue");
  return <form onSubmit={store} role="dialog" aria-modal="false" aria-labelledby="credential-title" data-testid="credential-card"
    className="motion-enter mb-2 rounded-2xl border bg-card px-4 py-3 shadow-sm">
    <div className="flex items-center gap-2">
      <KeyRound className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
      <h2 id="credential-title" className="m-0 text-[13px] font-medium"><Trans t={t} ns="chat" i18nKey="credential.title" values={{ agent, name: request.name }} components={{ code: <code /> }} /></h2>
      <span className="ml-auto text-[11px] text-muted-foreground tabular-nums" aria-label={t("card.timeLeft")}>{timeLeft(request.expiresAt, now)}</span>
    </div>
    <p className="mt-1 mb-2.5 text-[12.5px] leading-snug text-muted-foreground">
      <span className="text-foreground/80">{request.purpose}</span> <span className="whitespace-nowrap">{t("credential.unverified", { agent })}</span>{t("credential.note", { agent })}</p>
    <div className="flex items-center gap-2">
      <InputGroup className="h-9 flex-1 rounded-lg bg-transparent shadow-none">
        <InputGroupInput ref={field} type={visible ? "text" : "password"} name="credential-value" autoComplete="off" spellCheck={false} autoCapitalize="off" autoCorrect="off"
          aria-label={t("credential.value", { name: request.name })} disabled={busy}
          className="px-3 text-sm md:text-sm" />
        <InputGroupAddon align="inline-end" className="pr-1">
          <Tip label={toggleLabel}>
            <InputGroupButton aria-label={toggleLabel} aria-pressed={visible} disabled={busy} onClick={() => setVisible((v) => !v)}>
              {visible ? <EyeOff strokeWidth={1.75} /> : <Eye strokeWidth={1.75} />}
            </InputGroupButton>
          </Tip>
        </InputGroupAddon>
      </InputGroup>
      <Button type="submit" size="sm" className="h-9 rounded-lg" disabled={busy}>{t("credential.store")}</Button>
      <Button type="button" variant="ghost" size="sm" className="h-9 rounded-lg" disabled={busy} onClick={() => { if (field.current) field.current.value = ""; void answer({ cancel: true }); }}>{t("credential.refuse")}</Button>
    </div>
    {error !== null && <p role="status" className="m-0 mt-2 text-[12px] text-destructive">{credentialError(error)}</p>}
  </form>;
}
