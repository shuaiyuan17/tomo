/**
 * Import rules for src/ (`npm run deps:check`, run in CI).
 *
 * No module cycle at load: a cycle makes evaluation order matter, and a
 * module can then see another's bindings before they are initialised.
 * A cycle that runs through a type-only import (`import type`, or
 * `import { type X }` with nothing else) is allowed: TypeScript erases it,
 * so it orders nothing at run time.
 */
export default {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      comment: "Move what both sides need into a module both import, pass it in, or import only its type.",
      from: { path: "^src/" },
      to: { circular: true, viaOnly: { dependencyTypesNot: ["type-only"] } },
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
