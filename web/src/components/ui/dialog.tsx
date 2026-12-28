import * as React from "react"
import { createPortal } from "react-dom"
import { AnimatePresence, m, useIsPresent } from "motion/react"
import { X } from "lucide-react"

import { cn } from "@/lib/utils"
import { focusOrigin } from "../../input-modality.js"
import { trapTab } from "../../layers.js"
import { entrance, FADE, popMotion } from "../../motion.js"

/**
 * Something to read, over the page: closed with Escape, its close button, or a
 * click beside it. Built like AlertDialog (portal, `#root` inert, `trapTab`)
 * and for the same reason: Radix's modal dialog injects a `<style>` the CSP
 * blocks. A floating layer, so it has a shadow and no edge. The page is usable
 * again at once on closing; the card fades out on top of it, so what it shows
 * must still be there while it leaves.
 */
function Dialog({ open, onOpenChange, title, closeLabel, className, children }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: React.ReactNode
  /** The close button's name. */
  closeLabel: string
  className?: string
  children: React.ReactNode
}) {
  const dialogRef = React.useRef<HTMLDivElement>(null)
  const close = React.useRef(onOpenChange)
  close.current = onOpenChange
  React.useEffect(() => {
    if (!open) return
    const previous = focusOrigin()
    const page = document.getElementById("root")
    page?.setAttribute("inert", "")
    dialogRef.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); close.current(false) }
      else if (event.key === "Tab" && dialogRef.current) trapTab(dialogRef.current, event)
    }
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("keydown", onKey)
      page?.removeAttribute("inert")
      previous?.focus()
    }
  }, [open])
  if (typeof document === "undefined") return null
  return createPortal(
    <AnimatePresence>
      {open && <DialogLayer key="dialog" dialogRef={dialogRef} title={title} closeLabel={closeLabel} className={className} onClose={() => onOpenChange(false)}>{children}</DialogLayer>}
    </AnimatePresence>,
    document.body
  )
}

const dialogMotion = () => popMotion(0.96, 6)

function DialogLayer({ dialogRef, title, closeLabel, className, onClose, children }: {
  dialogRef: React.RefObject<HTMLDivElement | null>
  title: React.ReactNode
  closeLabel: string
  className?: string
  onClose: () => void
  children: React.ReactNode
}) {
  const titleId = React.useId()
  // Closing: it plays its exit with clicks passing through to the page under it.
  const state = useIsPresent() ? "open" : "closed"
  return (
    <m.div
      data-slot="dialog-overlay"
      data-state={state}
      onClick={onClose}
      initial={entrance({ opacity: 0 })}
      animate={{ opacity: 1, transition: FADE.in }}
      exit={{ opacity: 0, transition: FADE.out }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#1a1612]/40 p-4 backdrop-blur-[2px] dark:bg-black/55 data-[state=closed]:pointer-events-none"
    >
      <m.div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-slot="dialog-content"
        data-state={state}
        onClick={(event) => event.stopPropagation()}
        {...dialogMotion()}
        className={cn(
          "relative flex max-h-[min(640px,calc(100dvh-2rem))] w-full max-w-[calc(100%-1rem)] flex-col rounded-[18px] bg-card shadow-(--shadow-modal) outline-none sm:max-w-lg",
          className
        )}
      >
        <div className="flex shrink-0 items-start gap-3 pt-5 pr-4 pb-1 pl-6">
          <h2 id={titleId} data-slot="dialog-title" className="m-0 min-w-0 flex-1 text-[16px] leading-7 font-semibold [overflow-wrap:anywhere]">{title}</h2>
          <button type="button" data-press="icon" aria-label={closeLabel} onClick={onClose}
            className="grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground outline-none transition-[background-color,color,scale] hover:bg-foreground/[0.07] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:size-10">
            <X className="size-[18px]" strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6 [scrollbar-color:var(--scrollbar)_transparent] [scrollbar-width:thin]">{children}</div>
      </m.div>
    </m.div>
  )
}

export { Dialog }
