# Runtime spike: OpenCode as a second agent runtime

Not wired into the daemon. Nothing in `src/` outside this folder imports it.

- `agent-runtime.ts`: the narrow interface (one turn in, events out, resume by id, a tool gate).
- `opencode-runtime.ts`: that interface on OpenCode V2, embedded in-process (`@opencode/sdk`).
- `scripts/spike-opencode.ts`: runs one conversation and checks six things (stream, per-turn
  system prompt, a host tool, a refused tool call, a rewritten tool call, resume after restart).

## Run it

Needs Node 24+ (OpenCode's packages use `await using`) and a model. With a local Ollama:

```sh
ollama pull qwen3:8b
node --import tsx scripts/spike-opencode.ts --model ollama/qwen3:8b --ollama http://127.0.0.1:11434/v1
```

With a ChatGPT plan (sign in once; the credential stays in the state directory):

```sh
node --import tsx scripts/spike-opencode-login.ts --state <dir> --method "sign in,device"
node --import tsx scripts/spike-opencode.ts --state <dir> --model openai/gpt-6.1-sol
```

Without `--model` it uses OpenCode's free `opencode/big-pickle`, which has a usage limit.
State goes to `.spike-opencode/` (or `--state <dir>`); HOME and the XDG roots are pointed
there, so `~/.tomo`, `~/.config/opencode` and `~/.claude` are not touched.

## Known gaps

- `@opencode/plugin` is imported but only installed as a dependency of `@opencode/sdk`.
- The adapter types the host loosely (`Host` in `opencode-runtime.ts`): the generated client is large and still changing.
- No steering, compaction, sub-agents, images, or model switch on a live session.
