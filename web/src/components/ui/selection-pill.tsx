import * as React from "react"
import { m } from "motion/react"
import { cn } from "@/lib/utils"
import { SPRING } from "../../motion.js"

type Radius = number | { topLeft: number; topRight: number; bottomRight: number; bottomLeft: number }

/**
 * The selected item's highlight (rules: web/AGENTS.md "Motion"). Render it as the selected item's first
 * child; it is an empty span, so the content is never scaled by the glide.
 * - `selected`: Motion measures only when it changes (`layoutDependency`), so the pill follows its item's
 *   own resizes without animating, and a remount on the same item just shows.
 * - `radius`: in `style`, so Motion keeps the corners round while the glide scales the pill.
 * While it travels, the target item carries `data-gliding`, so a label can wait to change colour.
 * Before Motion's layout feature loads it is a plain span that moves at once.
 */
function SelectionPill({ layoutId, selected, radius, className }: {
  layoutId: string
  selected: string | number
  radius: Radius
  className?: string
}) {
  const style: React.CSSProperties = typeof radius === "number" ? { borderRadius: radius } : {
    borderTopLeftRadius: radius.topLeft, borderTopRightRadius: radius.topRight,
    borderBottomRightRadius: radius.bottomRight, borderBottomLeftRadius: radius.bottomLeft,
  }
  const ref = React.useRef<HTMLSpanElement>(null)
  const arrived = React.useRef<ReturnType<typeof setTimeout>>(undefined)
  const gliding = (on: boolean) => {
    clearTimeout(arrived.current)
    ref.current?.parentElement?.toggleAttribute("data-gliding", on)
    // The spring has visually arrived after its visualDuration; its last fraction of a px can take as long again.
    if (on) arrived.current = setTimeout(() => gliding(false), SPRING.glide.visualDuration * 1000)
  }
  React.useEffect(() => {
    const item = ref.current?.parentElement
    return () => { clearTimeout(arrived.current); item?.removeAttribute("data-gliding") }
  }, [])
  return (
    <m.span
      ref={ref}
      layoutId={layoutId}
      onLayoutAnimationStart={() => gliding(true)}
      onLayoutAnimationComplete={() => gliding(false)}
      layoutDependency={selected}
      transition={SPRING.glide}
      aria-hidden="true"
      data-slot="selection-pill"
      style={style}
      className={cn("pointer-events-none absolute inset-0 z-[1]", className)}
    />
  )
}

const thumb = "bg-card shadow-sm dark:bg-foreground/[0.13]"

const selectionContent = "relative z-[2]"

export { SelectionPill, selectionContent, thumb }
