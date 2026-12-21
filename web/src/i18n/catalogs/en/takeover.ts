/** The browser takeover viewer (web/src/takeover-viewer.tsx). */
export const takeover = {
  label: "Browser takeover", address: "Address", alt: "The browser tab", giveBack: "Give back to {{agent}}", cantDo: "Can't do it",
  status: { connecting: "Connecting…", reconnecting: "Reconnecting…", live: "Live", ended: "Ended", hidden: "The tab is not visible" },
  newTab: "Switched to a new tab the page opened ({{label}}).",
  dialog: { alert: "The page says", confirm: "The page asks", prompt: "The page asks", beforeunload: "Leave this page?", ok: "OK", cancel: "Cancel", answer: "Answer" },
  type: { label: "Type into the page", placeholder: "Type here, then Send", send: "Send", enter: "Enter", backspace: "Delete" },
  ended: { done: "Handed back.", failed: "Ended.", expired: "The takeover ended.", closed: "The takeover ended.", replaced: "This view was opened on another screen." },
  error: { input: "Input didn't reach the tab.", finish: "Could not end the takeover. Try again." },
  hold: { origin: "The page went to another site", tab: "Moved to a tab the page opened", frame: "The page loaded content from another site",
    start: "The page went from {{from}} to this address", stale: "The page just changed, so what you did was not sent", ask: "Nothing you type reaches it until you go on. Check the address first.", go: "Go on here" },
  fit: "Fit to screen", close: "Close",
} as const;
