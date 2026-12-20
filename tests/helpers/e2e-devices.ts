import { devices } from "@playwright/test";

/**
 * An iPhone 14 as context options for the Chromium the e2e suites launch.
 * Playwright's descriptor also names the browser it belongs in
 * (`defaultBrowserType`), which is not a context option: written out in an
 * options literal it fails the type check, and it means nothing here.
 */
export const IPHONE_14 = { ...devices["iPhone 14"], defaultBrowserType: undefined };
