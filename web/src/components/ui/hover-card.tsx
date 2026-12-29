import * as React from "react"
import { AnimatePresence } from "motion/react"
import { HoverCard as HoverCardPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"
import { isKeyboardFocus } from "@/input-modality"
import { tipMotion } from "../../motion.js"
import { MotionSurface, useOpenState } from "./motion-surface.js"

const HoverCardOpen = React.createContext(false)

/** A preview of what its trigger opens, beside it: it waits a moment, and stays while the pointer is on it. */
function HoverCard({
  open,
  defaultOpen,
  onOpenChange,
  openDelay = 350,
  closeDelay = 300,
  ...props
}: React.ComponentProps<typeof HoverCardPrimitive.Root>) {
  const [isOpen, setOpen] = useOpenState(open, defaultOpen, onOpenChange)
  return (
    <HoverCardOpen.Provider value={isOpen}>
      <HoverCardPrimitive.Root data-slot="hover-card" open={isOpen} onOpenChange={setOpen} openDelay={openDelay} closeDelay={closeDelay} {...props} />
    </HoverCardOpen.Provider>
  )
}

/** Opens on hover, and on focus only when the keyboard brought it (as a tooltip does). */
function HoverCardTrigger({ onFocus, ...props }: React.ComponentProps<typeof HoverCardPrimitive.Trigger>) {
  return (
    <HoverCardPrimitive.Trigger
      data-slot="hover-card-trigger"
      onFocus={(event) => {
        onFocus?.(event)
        if (!isKeyboardFocus(event.currentTarget)) event.preventDefault()
      }}
      {...props}
    />
  )
}

/** A tooltip's motion (a short ease, no spring); a floating surface, so a shadow and no edge. No taller than the room the window leaves it: past that it scrolls. Not shown where there is no hover. */
function HoverCardContent({
  className,
  sideOffset = 14,
  children,
  ...props
}: React.ComponentProps<typeof HoverCardPrimitive.Content>) {
  const open = React.useContext(HoverCardOpen)
  return (
    <AnimatePresence>
      {open && (
        <HoverCardPrimitive.Portal forceMount key="hover-card">
          <HoverCardPrimitive.Content data-slot="hover-card-content" sideOffset={sideOffset} forceMount asChild {...props}>
            <MotionSurface
              {...tipMotion()}
              hideOnExit
              className={cn(
                "z-50 max-h-(--radix-hover-card-content-available-height) w-80 overflow-y-auto overscroll-contain rounded-2xl bg-popover p-4 text-popover-foreground shadow-lg outline-hidden data-[side=top]:translate-y-(--tip-shift) data-[side=bottom]:-translate-y-(--tip-shift) data-[side=left]:translate-x-(--tip-shift) data-[side=right]:-translate-x-(--tip-shift) data-exiting:pointer-events-none [@media(hover:none)]:hidden",
                className
              )}
            >
              {children}
            </MotionSurface>
          </HoverCardPrimitive.Content>
        </HoverCardPrimitive.Portal>
      )}
    </AnimatePresence>
  )
}

export { HoverCard, HoverCardTrigger, HoverCardContent }
