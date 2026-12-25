import { useEffect, useRef, type RefObject } from "react";

/**
 * A form that closes takes the focus with it: it goes back to the button that opened it, unless it went
 * somewhere on purpose meanwhile. `form` is a selector of the form: it fades out still mounted, so a field in
 * it may hold the focus until it is gone.
 */
export function useFocusBack(button: RefObject<HTMLElement | null>, open: boolean, form: string): void {
  const wasOpen = useRef(false);
  useEffect(() => {
    const active = document.activeElement;
    if (wasOpen.current && !open && (!active || active === document.body || !active.isConnected || !!active.closest(form))) button.current?.focus({ preventScroll: true });
    wasOpen.current = open;
  }, [button, open, form]);
}
