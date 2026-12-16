import * as React from "react"
import { AnimatePresence, m, useIsPresent, type HTMLMotionProps } from "motion/react"
import { Collapsible as CollapsiblePrimitive } from "radix-ui"
import { entrance, REVEAL } from "../../motion.js"
import { useOpenState } from "./motion-surface.js"

/** Whether the Collapsible around is open: its content comes and goes inside AnimatePresence. */
const OpenContext = React.createContext(false)

function Collapsible({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof CollapsiblePrimitive.Root>) {
  const [shown, setShown] = useOpenState(open, defaultOpen, onOpenChange)
  return (
    <OpenContext.Provider value={shown}>
      <CollapsiblePrimitive.Root data-slot="collapsible" open={shown} onOpenChange={setShown} {...props} />
    </OpenContext.Provider>
  )
}

function CollapsibleTrigger({
  ...props
}: React.ComponentProps<typeof CollapsiblePrimitive.CollapsibleTrigger>) {
  return (
    <CollapsiblePrimitive.CollapsibleTrigger
      data-slot="collapsible-trigger"
      {...props}
    />
  )
}

/**
 * The animated box of a disclosure's content: its height opens to its own
 * and it fades in, and back (REVEAL in motion.ts). Interrupted, it turns back
 * from where it is. `className` styles what is inside (padding, spacing),
 * not the box whose height animates: padding there would stay when it is
 * closed. The box clips only while it moves, so a focus ring or a shadow in
 * it is whole once it is open.
 */
const RevealBox = React.forwardRef<HTMLDivElement, Omit<HTMLMotionProps<"div">, "children"> & { children?: React.ReactNode }>(
  function RevealBox({ className, children, ...props }, ref) {
    const box = React.useRef<HTMLDivElement | null>(null)
    const setRef = React.useCallback((node: HTMLDivElement | null) => {
      box.current = node
      if (typeof ref === "function") ref(node)
      else if (ref) ref.current = node
    }, [ref])
    // On its way out it is no longer content: hidden from assistive technology, not focusable or clickable.
    const present = useIsPresent()
    return (
      <m.div
        {...props}
        aria-hidden={present ? props["aria-hidden"] : true}
        inert={!present || undefined}
        style={present ? props.style : { ...props.style, pointerEvents: "none" }}
        ref={setRef}
        className="motion-reveal"
        initial={entrance(REVEAL.initial)}
        animate={REVEAL.animate}
        exit={REVEAL.exit}
        onAnimationStart={() => box.current?.setAttribute("data-moving", "")}
        onAnimationComplete={() => box.current?.removeAttribute("data-moving")}
      >
        <div className={className}>{children}</div>
      </m.div>
    )
  }
)

/**
 * Content shown while `open`, opening and closing like a collapsible's:
 * for a section a toggle shows that is not a Radix Collapsible (the button
 * keeps its own `aria-expanded`). Already open when first drawn, it is
 * simply there. A new `scope` (another conversation) starts over: what was
 * shown goes at once, and what the new one shows is simply there.
 */
function Reveal({ open, scope, ...props }: { open: boolean; scope?: string } & React.ComponentProps<typeof RevealBox>) {
  return <AnimatePresence key={scope} initial={false}>{open && <RevealBox key="reveal" {...props} />}</AnimatePresence>
}

function CollapsibleContent({
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof CollapsiblePrimitive.CollapsibleContent>, "asChild" | "forceMount">) {
  const open = React.useContext(OpenContext)
  // Every collapsible opens and closes with the same short height + fade, kept mounted while it closes.
  return (
    <AnimatePresence initial={false}>
      {open && (
        <CollapsiblePrimitive.CollapsibleContent key="content" forceMount asChild data-slot="collapsible-content" {...props}>
          <RevealBox className={className}>{children}</RevealBox>
        </CollapsiblePrimitive.CollapsibleContent>
      )}
    </AnimatePresence>
  )
}

export { Collapsible, CollapsibleTrigger, CollapsibleContent, Reveal }
