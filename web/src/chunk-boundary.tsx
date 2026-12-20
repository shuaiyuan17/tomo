import { Component, createRef, Suspense, useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Mark } from "./app-header.js";
import { ChunkLoadError } from "./chunk.js";
import { i18n } from "./i18n/index.js";
import { reloadNow, reloadWhenSafe } from "./safe-reload.js";

/** A chunk this late is not merely loading (chunk.ts is trying again): until then the place stays empty, as a quick load should. */
const WAIT_SHOWN_MS = 1_000;
/** And this late, it says what it is waiting for. No Reload button: with the server away that would lose the page. */
const WAIT_SAID_MS = 12_000;
/** What a placeholder says under its mark: for a screen reader at once, for everyone when the wait is long. */
export function WaitNote({ label }: { label: string }) {
  const [said, setSaid] = useState(false);
  useEffect(() => { const timer = setTimeout(() => setSaid(true), WAIT_SAID_MS); return () => clearTimeout(timer); }, []);
  return said ? <p className="m-0 max-w-80">{i18n.t("common:chunk.waiting")}</p> : <span className="sr-only">{label}</span>;
}
function Waiting({ className }: { className?: string }) {
  const [shown, setShown] = useState(false);
  useEffect(() => { const timer = setTimeout(() => setShown(true), WAIT_SHOWN_MS); return () => clearTimeout(timer); }, []);
  return shown ? <div role="status" className={cn("flex flex-col items-center justify-center gap-3 p-6 text-center text-[13px] text-muted-foreground", className)}>
    <Mark className="size-10 animate-pulse stroke-[1.5] opacity-40" />
    <WaitNote label={i18n.t("common:state.loading")} /></div> : null;
}

/**
 * Around a lazily loaded view (its own chunk). A chunk that cannot be loaded
 * even after retrying (chunk.ts) would otherwise unmount the whole app, and
 * React.lazy keeps that failure. The page then reloads itself once, when that
 * loses nothing (safe-reload.ts); when it cannot, this says so in the view's
 * place, with Reload, and the rest of the app (the draft, the live stream)
 * stays. An error of the view itself is never a reason to reload on its own.
 */
export class ChunkBoundary extends Component<{ what: string; className?: string; children: ReactNode }, { failed: false | "reloading" | "held" }> {
  override state = { failed: false as false | "reloading" | "held" };
  private left = new AbortController();
  private place = createRef<HTMLDivElement>();

  static getDerivedStateFromError(error: unknown): { failed: "reloading" | "held" } {
    return { failed: error instanceof ChunkLoadError ? "reloading" : "held" };
  }

  override componentDidCatch(error: unknown): void {
    if (!(error instanceof ChunkLoadError)) return;
    this.left = new AbortController();
    void reloadWhenSafe(this.left.signal, () => !!this.place.current?.getClientRects().length, () => { if (this.state.failed !== "held") this.setState({ failed: "held" }); });
  }

  override componentWillUnmount(): void { this.left.abort(); }

  override render() {
    if (!this.state.failed) return <Suspense fallback={<Waiting className={this.props.className} />}>{this.props.children}</Suspense>;
    if (this.state.failed === "reloading") return <div ref={this.place} className={this.props.className} aria-hidden="true"><i className="block size-px" /></div>;
    return <div ref={this.place} role="note" className={cn("flex flex-col items-center justify-center gap-3 p-6 text-center text-[13px] text-muted-foreground", this.props.className)}>
      <p className="m-0 max-w-80">{i18n.t("common:chunk.failed", { what: this.props.what })}</p>
      <Button variant="outline" size="sm" className="rounded-lg text-xs" onClick={reloadNow}>{i18n.t("common:action.reload")}</Button>
    </div>;
  }
}
