import * as React from "react"
import { m, useIsPresent, type HTMLMotionProps } from "motion/react"

/**
 * An overlay's open state, controlled or not, so its content can be kept
 * mounted (Radix `forceMount`) inside AnimatePresence while it closes.
 */
function useOpenState(
  open: boolean | undefined,
  defaultOpen: boolean | undefined,
  onOpenChange: ((open: boolean) => void) | undefined
): [boolean, (open: boolean) => void] {
  const [inner, setInner] = React.useState(defaultOpen ?? false)
  const controlled = open !== undefined
  const set = React.useCallback(
    (next: boolean) => {
      if (!controlled) setInner(next)
      onOpenChange?.(next)
    },
    [controlled, onOpenChange]
  )
  return [controlled ? open : inner, set]
}

/**
 * The animated surface of an overlay (Radix content `asChild`). While it
 * plays its exit it is marked `data-exiting` (no pointer events: a click
 * goes to what is under it) and, with `hideOnExit`, hidden from assistive
 * technology (a tooltip on its way out is not a second tooltip).
 */
const MotionSurface = React.forwardRef<
  HTMLDivElement,
  HTMLMotionProps<"div"> & { hideOnExit?: boolean }
>(function MotionSurface({ hideOnExit, ...props }, ref) {
  const present = useIsPresent()
  return (
    <m.div
      ref={ref}
      {...props}
      data-exiting={present ? undefined : ""}
      aria-hidden={!present && hideOnExit ? true : props["aria-hidden"]}
    />
  )
})

export { useOpenState, MotionSurface }
