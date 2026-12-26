import { chromium, type BrowserContext, type Page } from "@playwright/test";

// `TOMO_E2E_CPU_SLOWDOWN=4 npm run test:e2e:ci -- <file>`: every page the browser tests open runs its
// scripts N times slower (Chrome's own CPU throttling), the way a loaded two-core CI runner does.
// A test that synchronises on time, not on what the page shows, fails here on a fast machine;
// docs/flaky-tests.md says when to use it. Loaded by vitest.e2e.config.ts only when the variable is set.
const rate = Number(process.env.TOMO_E2E_CPU_SLOWDOWN);

async function throttle(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate });
}

function throttled(context: BrowserContext): BrowserContext {
  const newPage = context.newPage.bind(context);
  // Awaited before the page is handed back, so its first navigation is already slow.
  context.newPage = async () => { const page = await newPage(); await throttle(page); return page; };
  // A page the page itself opens (a popup, a new tab).
  context.on("page", (page) => { void throttle(page).catch(() => undefined); });
  return context;
}

if (rate > 1) {
  const launch = chromium.launch.bind(chromium);
  chromium.launch = async (options) => {
    const browser = await launch(options);
    const newContext = browser.newContext.bind(browser);
    // `browser.newPage` goes through `newContext` too.
    browser.newContext = async (contextOptions) => throttled(await newContext(contextOptions));
    return browser;
  };
}
