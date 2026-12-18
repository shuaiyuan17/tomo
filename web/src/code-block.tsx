import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { IconSwap } from "@/components/ui/icon-swap";
import { cn } from "@/lib/utils";
import { highlightCode } from "./highlight.js";
import { useTranslation } from "./i18n/index.js";

/**
 * A fenced code block in rendered markdown: the code as react-markdown
 * renders it (with CSP-safe class-based syntax highlighting for known
 * languages), a copy button (top right; shown on hover or focus, always on
 * touch screens) and, when the fence names a language, a quiet label.
 * Markup after shadcn's Code Block (header, title, actions, copy button).
 */
export function CodeBlock({ language, code, children }: { language?: string; code: string; children: ReactNode }) {
  const pre = useRef<HTMLPreElement>(null);
  const tokens = useMemo(() => highlightCode(code, language), [code, language]);
  return <div data-slot="code-block" className="group/code relative my-4 max-w-full overflow-hidden rounded-xl border bg-card font-sans shadow-(--shadow-card)">
    {language ? <div data-slot="code-block-header" className="flex h-8 items-center justify-between gap-2 border-b border-border/60 bg-foreground/[0.025] pr-1.5 pl-4 text-[11px] leading-none tracking-[0.02em] text-muted-foreground">
      <span data-slot="code-block-title" className="min-w-0 truncate font-mono">{language}</span>
      <div data-slot="code-block-actions" className="opacity-0 transition-opacity group-hover/code:opacity-100 group-focus-within/code:opacity-100 pointer-coarse:opacity-100">
        <CopyButton value={code} fallback={pre} />
      </div>
    </div> : <div data-slot="code-block-actions" className="absolute top-1.5 right-1.5 z-10 opacity-0 transition-opacity group-hover/code:opacity-100 group-focus-within/code:opacity-100 pointer-coarse:opacity-100">
      <CopyButton value={code} fallback={pre} />
    </div>}
    <pre ref={pre} className={cn("m-0! rounded-none! bg-transparent!", !language && "pr-10!")}>
      {tokens ? <code className={`language-${language}`}>{tokens.map((token, i) => token.kind
        ? <span key={i} className={`tok-${token.kind}`}>{token.text}</span> : token.text)}</code> : children}
    </pre>
  </div>;
}

/** Selects a node's text, for the reader to copy by hand. */
export function selectContents(node: HTMLElement | null): void {
  if (!node) return;
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range);
}

/**
 * Copies `value`. Without the async clipboard it falls back: selects
 * `fallback`'s text, or calls it (a pane that shows only part of the text
 * first shows it all). `label`: what it copies, for its accessible name.
 */
export function CopyButton({ value, fallback, label, text }: { value: string; fallback: RefObject<HTMLElement | null> | (() => void); label?: string; text?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const { t } = useTranslation("chat");
  const copy = () => {
    // Without the async clipboard (a page that is not a secure context), select the code so the reader can copy it.
    const select = () => typeof fallback === "function" ? fallback() : selectContents(fallback.current);
    if (!navigator.clipboard?.writeText) { select(); return; }
    navigator.clipboard.writeText(value).then(() => setCopied(true), select);
  };
  return <>
    <button type="button" data-slot="code-block-copy-button" data-press={text ? "control" : "icon"} aria-label={copied ? t("actions.copied") : label ?? t("actions.copyCode")} title={copied ? t("actions.copied") : t("actions.copy")} onClick={copy}
      className={text
        ? "inline-flex h-6 items-center gap-1 rounded-md bg-card/85 px-2 font-sans text-[11px] text-muted-foreground ring-1 ring-foreground/10 backdrop-blur-md transition-[color,scale] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        : "grid size-6 place-items-center rounded-md bg-card/85 text-muted-foreground ring-1 ring-foreground/10 backdrop-blur-md transition-[color,scale] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"}>
      <IconSwap swap={copied ? "copied" : "copy"}>{copied ? <CheckIcon className="size-3.5 text-primary" aria-hidden="true" /> : <CopyIcon className="size-3.5" aria-hidden="true" />}</IconSwap>
      {text && <span aria-hidden="true">{copied ? t("actions.copied") : text}</span>}
    </button>
    <span aria-live="polite" className="sr-only">{copied ? t("actions.copied") : ""}</span>
  </>;
}

/** The parts of a hast <pre> node CodeBlock needs. */
interface HastNode { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: HastNode[] }

/**
 * The code a <pre> holds (its text, exactly, for the copy button) and the
 * fence's language (react-markdown's `language-xxx` class on the <code>), as
 * a label: letters, digits and `+#._-`, at most 24 characters.
 */
export function codeBlockInfo(node: unknown): { code: string; language?: string } {
  const pre = node as HastNode | undefined;
  const code = pre?.children?.find((child) => child.type === "element" && child.tagName === "code");
  const text = (n: HastNode | undefined): string => !n ? "" : n.type === "text" ? n.value ?? "" : (n.children ?? []).map(text).join("");
  const classes = code?.properties?.className;
  const fence = (Array.isArray(classes) ? classes : []).map(String).find((name) => name.startsWith("language-"))?.slice("language-".length);
  const language = fence && /^[A-Za-z0-9_+#.-]{1,24}$/.test(fence) ? fence : undefined;
  return { code: text(code ?? pre).replace(/\n$/, ""), ...(language ? { language } : {}) };
}
