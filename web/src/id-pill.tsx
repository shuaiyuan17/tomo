import { cn } from "@/lib/utils";

/** A sub-session's short id, set apart from the title the way the rail sets apart a model. */
export function IdPill({ id, className }: { id: string; className?: string }) {
  return <span data-subsession-id className={cn("inline-block rounded-[6px] bg-foreground/[0.06] px-1 font-mono text-[11px] leading-[17px] font-normal tracking-normal text-muted-foreground", className)}>{id}</span>;
}
