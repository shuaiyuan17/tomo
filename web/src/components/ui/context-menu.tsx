import * as React from "react"
import { AnimatePresence } from "motion/react"
import { cn } from "@/lib/utils"
import { ContextMenu as ContextMenuPrimitive } from "radix-ui"
import { popMotion } from "../../motion.js"
import { MotionSurface, useOpenState } from "./motion-surface.js"

/** Whether the menu is open: its content stays mounted while it animates out. */
const MenuOpen = React.createContext(false)

/**
 * Right-click, or a long press on touch (Radix starts it at 700 ms). Never
 * modal: Radix's scroll lock injects an inline style the page's CSP blocks.
 */
function ContextMenu({
  onOpenChange,
  ...props
}: Omit<React.ComponentProps<typeof ContextMenuPrimitive.Root>, "modal">) {
  const [isOpen, setOpen] = useOpenState(undefined, false, onOpenChange)
  return (
    <MenuOpen.Provider value={isOpen}>
      <ContextMenuPrimitive.Root data-slot="context-menu" modal={false} onOpenChange={setOpen} {...props} />
    </MenuOpen.Provider>
  )
}

function ContextMenuTrigger({
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Trigger>) {
  return <ContextMenuPrimitive.Trigger data-slot="context-menu-trigger" {...props} />
}

/** Opens where the pointer is and eases out, kept mounted until then (see DropdownMenuContent). */
function ContextMenuContent({
  className,
  children,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Content>) {
  const open = React.useContext(MenuOpen)
  return (
    <AnimatePresence>
      {open && (
        <ContextMenuPrimitive.Portal forceMount key="menu">
          <ContextMenuPrimitive.Content data-slot="context-menu-content" forceMount asChild {...props}>
            <MotionSurface
              {...popMotion()}
              className={cn(
                "z-50 max-h-(--radix-context-menu-content-available-height) min-w-[10rem] origin-(--radix-context-menu-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-xl border bg-popover p-1 text-popover-foreground shadow-md data-exiting:pointer-events-none",
                className
              )}
            >
              {children}
            </MotionSurface>
          </ContextMenuPrimitive.Content>
        </ContextMenuPrimitive.Portal>
      )}
    </AnimatePresence>
  )
}

function ContextMenuItem({
  className,
  variant = "default",
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Item> & { variant?: "default" | "destructive" }) {
  return (
    <ContextMenuPrimitive.Item
      data-slot="context-menu-item"
      data-press="row"
      data-variant={variant}
      className={cn(
        "relative flex cursor-default items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive dark:data-[variant=destructive]:focus:bg-destructive/20 max-phone:py-2.5 max-phone:text-[14px] [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground data-[variant=destructive]:*:[svg]:text-destructive!",
        className
      )}
      {...props}
    />
  )
}

function ContextMenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Separator>) {
  return <ContextMenuPrimitive.Separator data-slot="context-menu-separator" className={cn("-mx-1 my-1 h-px bg-border", className)} {...props} />
}

export { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem, ContextMenuSeparator }
