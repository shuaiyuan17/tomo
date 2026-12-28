import * as React from "react"
import { createPortal } from "react-dom"
import { AnimatePresence, m, useIsPresent } from "motion/react"

import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { focusOrigin } from "../../input-modality.js"
import { trapTab } from "../../layers.js"
import { entrance, FADE, popMotion } from "../../motion.js"

/**
 * CSP-safe AlertDialog built on Tomo's portal + `#root` inert + `trapTab`
 * pattern. Replaces Radix's modal AlertDialog whose `react-remove-scroll`
 * dependency injects an inline `<style>` blocked by `style-src 'self'`.
 * Opens with a spring and closes with an ease (Motion, AnimatePresence):
 * the page is usable again at once, the card fades out on top of it.
 */

interface AlertDialogContextValue {
  open: boolean
  busy: boolean
  titleId: string
  descId: string
  dialogRef: React.RefObject<HTMLDivElement | null>
  cancelRef: React.RefObject<HTMLButtonElement | null>
  close: () => void
}

const AlertDialogContext = React.createContext<AlertDialogContextValue | null>(
  null
)

function useAlertDialogContext() {
  const ctx = React.useContext(AlertDialogContext)
  if (!ctx) {
    throw new Error("AlertDialog parts must be rendered inside <AlertDialog>")
  }
  return ctx
}

function AlertDialog({
  open,
  onOpenChange,
  busy = false,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** While true, Escape/backdrop close is suppressed and the dialog holds focus. */
  busy?: boolean
  children: React.ReactNode
}) {
  const dialogRef = React.useRef<HTMLDivElement>(null)
  const cancelRef = React.useRef<HTMLButtonElement>(null)
  const titleId = React.useId()
  const descId = React.useId()

  const close = React.useCallback(() => {
    if (!busy) onOpenChange(false)
  }, [busy, onOpenChange])
  const closeRef = React.useRef(close)
  closeRef.current = close

  const active = open
  React.useEffect(() => {
    if (!active) return
    const previous = focusOrigin()
    const page = document.getElementById("root")
    page?.setAttribute("inert", "")
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        closeRef.current()
        return
      }
      if (event.key === "Tab" && dialogRef.current) {
        trapTab(dialogRef.current, event)
      }
    }
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("keydown", onKey)
      page?.removeAttribute("inert")
      previous?.focus()
    }
  }, [active])

  React.useEffect(() => {
    if (active) (busy ? dialogRef : cancelRef).current?.focus()
  }, [active, busy])

  const value = React.useMemo<AlertDialogContextValue>(
    () => ({
      open,
      busy,
      titleId,
      descId,
      dialogRef,
      cancelRef,
      close,
    }),
    [open, busy, titleId, descId, close]
  )

  return (
    <AlertDialogContext.Provider value={value}>
      {children}
    </AlertDialogContext.Provider>
  )
}

function AlertDialogContent(props: React.ComponentProps<"div">) {
  const { open } = useAlertDialogContext()
  if (typeof document === "undefined") return null
  return createPortal(
    <AnimatePresence>{open && <AlertDialogLayer key="dialog" {...props} />}</AnimatePresence>,
    document.body
  )
}

const dialogMotion = () => popMotion(0.95, 6)

function AlertDialogLayer({
  className,
  children,
  ...props
}: React.ComponentProps<"div">) {
  const { titleId, descId, dialogRef, close } = useAlertDialogContext()
  // Closing: it plays its exit with clicks passing through to the page under it.
  const state = useIsPresent() ? "open" : "closed"
  return (
    <m.div
      data-slot="alert-dialog-overlay"
      data-state={state}
      onClick={close}
      initial={entrance({ opacity: 0 })}
      animate={{ opacity: 1, transition: FADE.in }}
      exit={{ opacity: 0, transition: FADE.out }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#1a1612]/40 p-4 backdrop-blur-[2px] dark:bg-black/55 data-[state=closed]:pointer-events-none"
    >
      <m.div
        ref={dialogRef}
        tabIndex={-1}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-slot="alert-dialog-content"
        data-state={state}
        onClick={(event) => event.stopPropagation()}
        {...dialogMotion()}
        className={cn(
          "grid w-full max-w-[calc(100%-2rem)] gap-4 rounded-2xl border bg-card p-6 shadow-lg outline-none sm:max-w-md",
          className
        )}
        {...(props as React.ComponentProps<typeof m.div>)}
      >
        {children}
      </m.div>
    </m.div>
  )
}

function AlertDialogHeader({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-dialog-header"
      className={cn(
        "flex flex-col gap-2 text-center sm:text-left",
        className
      )}
      {...props}
    />
  )
}

function AlertDialogFooter({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        className
      )}
      {...props}
    />
  )
}

function AlertDialogTitle({
  className,
  ...props
}: React.ComponentProps<"h2">) {
  const { titleId } = useAlertDialogContext()
  return (
    <h2
      id={titleId}
      data-slot="alert-dialog-title"
      className={cn(
        "m-0 font-serif text-[22px] leading-snug font-normal",
        className
      )}
      {...props}
    />
  )
}

function AlertDialogDescription({
  className,
  ...props
}: React.ComponentProps<"p">) {
  const { descId } = useAlertDialogContext()
  return (
    <p
      id={descId}
      data-slot="alert-dialog-description"
      className={cn("m-0 text-[13px] leading-relaxed text-muted-foreground", className)}
      {...props}
    />
  )
}

function AlertDialogAction({
  className,
  variant = "default",
  ...props
}: React.ComponentProps<typeof Button>) {
  return (
    <Button
      type="button"
      variant={variant}
      data-slot="alert-dialog-action"
      className={cn("rounded-xl", className)}
      {...props}
    />
  )
}

function AlertDialogCancel({
  className,
  onClick,
  disabled,
  ...props
}: React.ComponentProps<typeof Button>) {
  const { cancelRef, busy, close } = useAlertDialogContext()
  return (
    <Button
      ref={cancelRef}
      type="button"
      variant="outline"
      data-slot="alert-dialog-cancel"
      disabled={disabled ?? busy}
      className={cn("rounded-xl", className)}
      onClick={(event) => {
        onClick?.(event)
        if (!event.defaultPrevented) close()
      }}
      {...props}
    />
  )
}

export {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogAction,
  AlertDialogCancel,
}
