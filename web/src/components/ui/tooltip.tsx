import * as React from "react"
import { AnimatePresence } from "motion/react"
import { Tooltip as TooltipPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"
import { isKeyboardFocus } from "@/input-modality"
import { tipMotion } from "../../motion.js"
import { MotionSurface, useOpenState } from "./motion-surface.js"

/** Whether the tooltip is open: its content stays mounted while it animates out. */
const TooltipOpen = React.createContext(false)

const TooltipProviderPresent = React.createContext(false)

function TooltipProvider({
  delayDuration = 350,
  skipDelayDuration = 200,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <TooltipProviderPresent.Provider value={true}>
      <TooltipPrimitive.Provider
        data-slot="tooltip-provider"
        delayDuration={delayDuration}
        skipDelayDuration={skipDelayDuration}
        {...props}
      />
    </TooltipProviderPresent.Provider>
  )
}

function Tooltip({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  const hasProvider = React.useContext(TooltipProviderPresent)
  const [isOpen, setOpen] = useOpenState(open, defaultOpen, onOpenChange)
  const root = (
    <TooltipOpen.Provider value={isOpen}>
      <TooltipPrimitive.Root data-slot="tooltip" open={isOpen} onOpenChange={setOpen} {...props} />
    </TooltipOpen.Provider>
  )
  if (hasProvider) return root
  return (
    <TooltipPrimitive.Provider delayDuration={350} skipDelayDuration={200}>
      {root}
    </TooltipPrimitive.Provider>
  )
}

/**
 * Opens on hover, and on focus only when it is keyboard focus (input-modality.ts): focus a script
 * hands back after a click or a tap (an overlay, a rail or a menu closing onto its trigger) leaves
 * the tooltip shut. Radix opens on any focus and skips a handler's default-prevented event.
 */
function TooltipTrigger({
  onFocus,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Trigger>) {
  return (
    <TooltipPrimitive.Trigger
      data-slot="tooltip-trigger"
      onFocus={(event) => {
        onFocus?.(event)
        if (!isKeyboardFocus(event.currentTarget)) event.preventDefault()
      }}
      {...props}
    />
  )
}

/**
 * Fades in while easing a few px away from its trigger (no spring: a tooltip
 * does not bounce), and fades out quicker, kept mounted until then (see
 * PopoverContent); on its way out it is no longer a tooltip to a screen reader.
 * The shift is `--tip-shift` (Motion animates it), read by the translate of
 * the side Radix placed it on (after any flip).
 */
function TooltipContent({
  className,
  sideOffset = 6,
  children,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content>) {
  const open = React.useContext(TooltipOpen)
  return (
    <AnimatePresence>
      {open && (
        <TooltipPrimitive.Portal forceMount key="tooltip">
          <TooltipPrimitive.Content
            data-slot="tooltip-content"
            sideOffset={sideOffset}
            forceMount
            asChild
            {...props}
          >
            <MotionSurface
              {...tipMotion()}
              hideOnExit
              className={cn(
                "z-50 w-fit max-w-64 rounded-lg data-[side=top]:translate-y-(--tip-shift) data-[side=bottom]:-translate-y-(--tip-shift) data-[side=left]:translate-x-(--tip-shift) data-[side=right]:-translate-x-(--tip-shift) bg-foreground px-2.5 py-1.5 text-[11.5px] leading-snug text-balance text-background shadow-md data-exiting:pointer-events-none [@media(hover:none)]:hidden",
                className
              )}
            >
              {children}
            </MotionSurface>
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      )}
    </AnimatePresence>
  )
}

/** Convenience wrapper for replacing native `title` tooltips with shadcn Tooltip. */
function Tip({
  label,
  side,
  align,
  children,
}: {
  label?: React.ReactNode
  side?: React.ComponentProps<typeof TooltipPrimitive.Content>["side"]
  align?: React.ComponentProps<typeof TooltipPrimitive.Content>["align"]
  children: React.ReactElement<{ disabled?: boolean; title?: string }>
}) {
  if (!label) return children
  // A disabled button gets no pointer events, so its reason stays a native title.
  const trigger = children.props.disabled && typeof label === "string" ? React.cloneElement(children, { title: label }) : children
  return (
    <Tooltip>
      <TooltipTrigger asChild>{trigger}</TooltipTrigger>
      <TooltipContent side={side} align={align}>
        {label}
      </TooltipContent>
    </Tooltip>
  )
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider, Tip }
