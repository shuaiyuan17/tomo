import * as React from "react"
import { m } from "motion/react"
import { cn } from "@/lib/utils"
import { SPRING } from "../../motion.js"

type Radius = number | { topLeft: number; topRight: number; bottomRight: number; bottomLeft: number }

/**
 * The highlight behind the selected item of a group (a navigation row, a
 * segmented toggle's thumb, a filter chip). One shared element per group
 * (Motion's `layoutId`): when the selection changes it glides from the old
 * item to the new one, and a click mid-way turns it from where it is.
 *
 * Render it inside the selected item only, as its first child. The item is
 * `relative`, its content `selectionContent` and the group `isolate`: on its
 * way the pill passes over the other items' backgrounds (a chip's card) but
 * under every item's text and icon. The pill is an empty decorative span:
 * the item's content is a sibling, never scaled by the glide.
 *
 * - `layoutId`: the group's own (`useId()`), so two groups never trade pills.
 * - `selected`: the selected value. Motion measures the pill only when it
 *   changes (`layoutDependency`), so a pill that stays on its item follows
 *   the item's own resizes (a window resize, a breakpoint) without animating,
 *   and one mounted again on the same item (a remount, a reload) just shows.
 * - `radius`: in px, in `style`, so Motion keeps the corners round while the
 *   glide scales the pill; per corner for a group whose ends alone are round
 *   (Motion blends the corners on the way).
 *
 * While it travels (until it has visually arrived), the item it is going to
 * carries `data-gliding`: a label that changes colour with the selection
 * can wait for the pill to be under it.
 *
 * Before Motion's layout feature has loaded (right after the first paint)
 * this is a plain span: the highlight is simply there, and moves at once.
 * Under reduced motion it moves at once too (`MotionGlobalConfig.instantAnimations`).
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
  // Never left on an item the pill has left mid-way (another pick turned it).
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

/** A segmented toggle's thumb (the theme, the screen window's frame rate): a card lifted off its track. */
const thumb = "bg-card shadow-sm dark:bg-foreground/[0.13]"

/** An item's content (its text, its icon), above the pill wherever the pill is. */
const selectionContent = "relative z-[2]"

export { SelectionPill, selectionContent, thumb }
