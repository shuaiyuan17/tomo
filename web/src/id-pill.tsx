import { cn } from "@/lib/utils";

/** A sub-session's short id, set apart from the title the way the rail sets apart a model. */
export function IdPill({ id, className }: { id: string; className?: string }) {
  return <span data-subsession-id className={cn("inline-block rounded-[6px] bg-fill px-1 font-mono text-micro font-normal tracking-normal text-muted-foreground", className)}>{id}</span>;
}
