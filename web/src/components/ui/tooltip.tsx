import * as React from "react"
import { Tooltip as TooltipPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"
import { isKeyboardFocus } from "@/input-modality"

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
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  const hasProvider = React.useContext(TooltipProviderPresent)
  const root = <TooltipPrimitive.Root data-slot="tooltip" {...props} />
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

function TooltipContent({
  className,
  sideOffset = 6,
  children,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content>) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        className={cn(
          "z-50 w-fit max-w-64 origin-(--radix-tooltip-content-transform-origin) rounded-lg bg-foreground px-2.5 py-1.5 text-[11.5px] leading-snug text-balance text-background shadow-md animate-in fade-in-0 zoom-in-95 data-[side=bottom]:slide-in-from-top-1 data-[side=left]:slide-in-from-right-1 data-[side=right]:slide-in-from-left-1 data-[side=top]:slide-in-from-bottom-1 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 [@media(hover:none)]:hidden",
          className
        )}
        {...props}
      >
        {children}
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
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
