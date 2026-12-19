# Contributing to Tomo

Tomo is a small personal assistant daemon, maintained mostly by one person and one coding agent. Contributions are welcome, and the bar is the same for everyone: a clear problem statement, a focused diff, and evidence that it works.

## What to send

| You have | Do this |
|---|---|
| A bug with a repro | Open a PR, or a [bug report](https://github.com/shuaiyuan17/tomo/issues/new?template=bug_report.yml) if you cannot fix it |
| A feature or behavior change | Open a [feature request](https://github.com/shuaiyuan17/tomo/issues/new?template=feature_request.yml) first so the shape is agreed before the code |
| Install or config trouble | [Setup help](https://github.com/shuaiyuan17/tomo/issues/new?template=setup_help.yml) |
| A security vulnerability | Private report via [SECURITY.md](SECURITY.md), never a public issue |
| A refactor-only change | Skip it unless it unblocks a concrete fix in the same PR |

Search open and closed issues and PRs before starting. The tracker sometimes lags the code, so also grep the source for the capability you want.

## Development setup

Requires Node 24 or newer and a [Claude Code](https://claude.com/claude-code) login for live runs.

```bash
git clone https://github.com/shuaiyuan17/tomo.git && cd tomo
npm install
npm run dev              # tsx watch, foreground with hot reload
```

Before opening a PR:

```bash
npm run lint             # eslint over src/, tests/ and web/
npm run typecheck:tests  # tsc over tests/; new test files are picked up by themselves
npm run build            # tsc
npm test                 # vitest, full suite
npx vitest run tests/<file>   # one file; shared fixtures live in tests/helpers/
```

CI runs the build and the tests on Node 24 and 26, and lint and the test type-check on one of them. Runtime data (config, sessions, logs, workspace) lives under `~/.tomo/`, so a dev run shares state with an installed Tomo on the same machine; run `tomo backup` first if that matters to you.

## Code conventions

The authoritative reference is [CLAUDE.md](CLAUDE.md): the rules that hold everywhere, and a table of which `CLAUDE.md` to read for each area (they sit next to the code). Read the one for the area you are touching. The short version:

- ESM, TypeScript strict, imports end in `.js`, named exports only.
- Log through `log` from `src/logger.ts`.
- Config is zod-validated in `src/config.ts`; a new key needs a schema entry, an entry in `docs/configuration.md` (or the topic doc it belongs to), and a test.
- Anything that rewrites a session JSONL file must preserve unparseable lines (see [src/lcm/CLAUDE.md](src/lcm/CLAUDE.md)).
- Tests live in `tests/` and mirror `src/`. Behavior changes need a test; bug fixes need one that fails before the fix.

## License and the CLA

Tomo is licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE), and the Maintainer can also grant commercial licenses ([LICENSING.md](LICENSING.md)). For that to work, every contribution is made under the [Contributor License Agreement](CLA.md). Before your first pull request is merged, sign it by adding this line as a comment on the pull request:

> I have read the CLA Document and I hereby sign the CLA

You only sign once. You keep the copyright in your work; the CLA gives the project the right to distribute it under its noncommercial and commercial licenses.

## Pull requests

- One concern per PR. Split unrelated changes.
- Fill in the PR template. The **Evidence** section is what gets read first: a focused test, `tomo logs` output, or a redacted chat transcript beats prose.
- Title the PR by the user-visible change, optionally prefixed with an area (`telegram:`, `cron:`, `lcm:`), matching the existing history. Conventional Commits prefixes are fine too; neither is enforced.
- Say which platform you tested on. iMessage paths only run on macOS.
- Update the docs for any new config key, CLI flag, or chat command (`docs/configuration.md`, `docs/commands.md`; the README only for headline features), and the rule itself if you changed one: in the `CLAUDE.md` nearest the code or the module's header. The root CLAUDE.md is only for rules that hold everywhere, and a test keeps it under 10 KB.
- Keep tokens, phone numbers, and chat IDs out of the diff, the description, and test fixtures.
- Leave **Allow edits from maintainers** on so the branch can be finished if you step away.

AI-assisted PRs are welcome with no disclosure label. Make sure you understand what the code does before you ask for review, and answer review comments yourself.

## Reporting bugs

Use the bug form. The fields that matter most are the exact repro, `tomo --version`, the channel, and redacted lines from `tomo logs` (file at `~/.tomo/logs/tomo.log`). A root-cause guess with a file path is a bonus.

## License

By contributing you agree that your contributions are licensed under the [MIT License](LICENSE).
