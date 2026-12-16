import * as React from "react"
import { AnimatePresence, m, useIsPresent } from "motion/react"

import { cn } from "@/lib/utils"
import { entrance, INSTANT_EXIT, ROLL, SWAP } from "../../motion.js"

/**
 * A small thing that takes another's place (copy → copied, send → stop,
 * pause → play): when `swap` (what is shown) changes, the old one fades and
 * shrinks a little while the new one grows in, both in the same place, so
 * nothing around moves. The first render just shows it. The one on its way
 * out is hidden from assistive technology and cannot be focused or clicked.
 */
function IconSwap({ swap, children, className }: { swap: string; children: React.ReactNode; className?: string }) {
  return (
    <span data-slot="icon-swap" className={cn("inline-grid shrink-0 place-items-center", className)}>
      <AnimatePresence initial={false}>
        <SwapItem key={swap}>{children}</SwapItem>
      </AnimatePresence>
    </span>
  )
}

function SwapItem({ children }: { children: React.ReactNode }) {
  const present = useIsPresent()
  return (
    <m.span
      data-slot="icon-swap-item"
      className="col-start-1 row-start-1 inline-grid place-items-center"
      initial={entrance(SWAP.initial)}
      animate={SWAP.animate}
      exit={SWAP.exit}
      aria-hidden={present ? undefined : true}
      inert={!present}
      style={present ? undefined : { pointerEvents: "none" }}
    >
      {children}
    </m.span>
  )
}

/**
 * A small count that rolls when it changes: the old figure moves up and
 * out as the new one comes in from below (the other way when it goes down),
 * a few px, in tabular figures so its width holds. Only for show
 * (`aria-hidden`): the real value belongs in the label of what it sits on.
 */
function RollingCount({ value, quiet = false, className }: { value: number; /** Change without rolling (the page still loading). */ quiet?: boolean; className?: string }) {
  const shown = value > 99 ? "99+" : String(value)
  const previous = usePrevious(value)
  const way = previous === undefined || value >= previous ? 1 : -1
  return (
    <span aria-hidden="true" data-slot="rolling-count" className={cn("inline-grid overflow-hidden tabular-nums", className)}>
      <AnimatePresence initial={false} custom={way}>
        <m.span key={shown} custom={way} className="col-start-1 row-start-1" initial={quiet ? false : entrance("from")} animate="in"
          exit={quiet ? INSTANT_EXIT : "out"} variants={{ from: ROLL.initial, in: ROLL.animate, out: ROLL.exit }}>
          {shown}
        </m.span>
      </AnimatePresence>
    </span>
  )
}

/** The value of the render before (undefined on the first). */
function usePrevious<T>(value: T): T | undefined {
  const [state, setState] = React.useState<{ value: T; previous: T | undefined }>({ value, previous: undefined })
  if (state.value !== value) {
    setState({ value, previous: state.value })
    return state.value
  }
  return state.previous
}

export { IconSwap, RollingCount }
