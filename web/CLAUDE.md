# web (browser UI)

Strict React/TypeScript, Tailwind v4, shadcn/ui components (`src/components/ui`, Radix primitives), built into `dist/web-assets`. The paper palette lives as shadcn tokens in `src/styles.css`. Development commands, limits and the UI gallery: `docs/web-ui.md`. Server side: `src/web/CLAUDE.md`. Text: `src/i18n/CLAUDE.md`.

- **Radix overlays stay non-modal (`modal={false}`).** Modal ones inject a `<style>` tag, which the CSP (`style-src 'self'`) blocks.
- No literal text in JSX or user-visible attributes: it comes from a catalog.
