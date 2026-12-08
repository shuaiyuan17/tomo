import { useEffect, useState } from "react";

/** `#home`: linkable, and the back button leaves it. */
export function isHomeHash(hash: string): boolean { return hash === "#home"; }

export function useHomeRoute(): boolean {
  const [home, setHome] = useState(() => isHomeHash(window.location.hash));
  useEffect(() => {
    const update = () => setHome(isHomeHash(window.location.hash));
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  return home;
}
