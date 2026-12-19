# src/home

Tomo's home: a low-poly 3D room Tomo designs as DATA and the web UI draws (`docs/web-ui.md`, "Home"). Format and contract: `scene.ts`, `status.ts`, the home types in `src/web/protocol.ts`. Tool: `src/mcp/home-tools.ts` (`home_check`). Skill: `defaults/skills/home/SKILL.md`, whose `{{home:<name>}}` placeholders `skill.ts` fills from the constants; never retype a list there.

- **Data only.** Nothing in a scene runs. A new behaviour is a new REACTIONS entry implemented in the renderer.
- **Last good.** A broken or unreadable `home/scene.json` never takes the room down: the last good scene (kept in `~/.tomo/data/home/`) or the starter is served, with the problems.
- **Assets confined.** Every home file is read through `files.ts`, also by the web process: real `home` and `home/assets` directories only, ordinary single-link files, `O_NOFOLLOW`, re-checked after open, size caps, names matched before joining. Nothing under `memory/private` can be served, checked or echoed.
- **Owner only.** `home_check` exists on the owner's DM session only and refuses a summoned-group turn. Subagent `task` text follows the Tasks panel's visibility rule.
- **A group may read the home, not change it**: `home/` is a read-only entry of the shared group policy (`src/agent/group-fs-policy.ts`), for file tools and Bash alike. A group set to `unsandboxed` has full trust here too: its shell can write it.
- **Presence.** `home_check` asks a browser for a picture only if `GET /home` was read in the last 90 s (`PRESENCE_MS`; the page re-reads at least every 60 s); otherwise it answers at once. The weather's two-hour "wanted" window is separate.
