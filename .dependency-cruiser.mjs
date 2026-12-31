/**
 * Import rules for src/ (`npm run deps:check`, run in CI).
 *
 * No module cycle at load: a cycle makes evaluation order matter, and a
 * module can then see another's bindings before they are initialised.
 * A cycle that runs through a type-only import (`import type`, or
 * `import { type X }` with nothing else) is allowed: TypeScript erases it,
 * so it orders nothing at run time.
 *
 * The lower layers do not load who uses them: the database, cron and todos
 * import nothing at run time from the agent, the channels, the web server,
 * the CLI or the MCP tools (the scheduler is handed its Agent, and imports
 * only the type).
 *
 * The stores and the bookkeeping do not load the edges: what keeps sessions,
 * context, usage, people, spaces, push devices, metrics and the event bus
 * imports nothing at run time from a channel, the web server, the CLI or the
 * MCP tools. They are loaded by all of those, in three processes.
 *
 * Only the CLI loads the CLI: a command module may parse argv, print and exit,
 * so nothing the daemon or the web process runs imports one.
 *
 * The small shared modules at the top of src/ (file locks, fs helpers, error
 * text, the event envelope) import only each other and the logger: everything
 * loads them, so one that loaded a feature would put it in every process.
 */
/** The modules of `shared-modules-stand-alone`. */
const SHARED = [
  "bool-like", "child-env", "error-text", "file-lock", "fs-utils", "install-kind", "is-record", "jsonl", "log-rotation", "package-files", "restart-reason",
  "restore-lock", "runtime-paths", "sleep", "startup-errors", "startup-report", "tomo-event", "truncate", "zod-issues",
].join("|");

export default {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      comment: "Move what both sides need into a module both import, pass it in, or import only its type.",
      from: { path: "^src/" },
      to: { circular: true, viaOnly: { dependencyTypesNot: ["type-only"] } },
    },
    {
      name: "lower-layers-do-not-reach-up",
      severity: "error",
      comment: "Pass it in, or move what both need to a module below both.",
      from: { path: "^src/(db|cron|todos)/" },
      to: { path: "^src/(agent|channels|web|cli|mcp)(/|\\.ts$)", dependencyTypesNot: ["type-only"] },
    },
    {
      name: "stores-do-not-load-the-edges",
      severity: "error",
      comment: "Pass it in, or move what both need to a module below both.",
      from: { path: "^src/(sessions|lcm|usage|people|spaces|push|metrics|watch|owner|router)(/|\\.ts$)" },
      to: { path: "^src/(channels|web|cli|mcp)(/|\\.ts$)", dependencyTypesNot: ["type-only"] },
    },
    {
      name: "only-the-cli-loads-the-cli",
      severity: "error",
      comment: "Move what the daemon needs out of src/cli/ into a module of its own.",
      from: { path: "^src/", pathNot: "^src/(cli/|cli\\.ts$|cli-main\\.ts$)" },
      to: { path: "^src/cli(/|\\.ts$)", dependencyTypesNot: ["type-only"] },
    },
    {
      name: "shared-modules-stand-alone",
      severity: "error",
      comment: "A module everything loads takes what it needs as an argument.",
      from: { path: `^src/(${SHARED})\\.ts$` },
      to: { path: "^src/", pathNot: `^src/(${SHARED}|logger)\\.ts$`, dependencyTypesNot: ["type-only"] },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    // Keep type-only imports in the graph (marked `type-only`) so a rule can tell them apart.
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
    // Resolve packages through their `exports` maps, as Node does.
    enhancedResolveOptions: { exportsFields: ["exports"], conditionNames: ["import", "require", "node", "default", "types"] },
  },
};
