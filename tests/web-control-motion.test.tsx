import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { buttonVariants } from "../web/src/components/ui/button.js";
import { toggleVariants } from "../web/src/components/ui/toggle.js";
import { AttachmentTray } from "../web/src/attachment-tray.js";
import { CostPage } from "../web/src/cost-page.js";
import { i18n } from "../web/src/i18n/index.js";

// Small controls animate only what they change: a press, a hover, a filling bar never animate layout.
describe("controls animate paint, not layout", () => {
  it("a button eases its colours and press, never `all` (a width or padding change snaps)", () => {
    for (const variant of ["default", "outline", "ghost", "secondary", "destructive", "link"] as const) {
      const classes = buttonVariants({ variant }).split(/\s+/);
      expect(classes).not.toContain("transition-all");
      const transition = classes.find((c) => c.startsWith("transition-["))!;
      expect(transition).toContain("background-color");
      expect(transition).not.toMatch(/width|height|padding/);
    }
  });

  it("a toggle eases its background on and off, not only its text colour", () => {
    expect(toggleVariants().split(/\s+/).find((c) => c.startsWith("transition-["))).toContain("background-color");
  });

  it("an upload's bar fills by transform, not by width", async () => {
    await i18n.changeLanguage("en");
    const file = new File(["x"], "a.png", { type: "image/png" });
    const html = renderToStaticMarkup(<AttachmentTray filesOn={false} onRetry={() => {}} onRemove={() => {}}
      items={[{ key: "a", home: "owner", file, preview: "blob:a", status: "uploading", progress: 0.4 }]} />);
    expect(html).toContain('aria-valuenow="40"');
    expect(html).toContain("scaleX(0.4)");
    expect(html).not.toMatch(/width:\s*40%/);
  });

  it("the Cost page's placeholder waits a moment before it shows, like every other wait", async () => {
    await i18n.changeLanguage("en");
    const html = renderToStaticMarkup(<CostPage reload={0} focus={null} />);
    const status = html.match(/<div class="([^"]*)" role="status" aria-label="[^"]*"/);
    expect(status?.[1].split(" ")).toContain("motion-wait");
  });
});
