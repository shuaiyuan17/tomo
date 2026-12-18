/** The `/cost` reply (src/costs.ts buildSessionCostReport). */
export const cost = {
  title: "💰 Cost for {{session}}",
  range: { day: "1d", week: "7d", month: "1mo" },
  line_one: "{{range}}: {{total}} ({{count}} run)",
  line_other: "{{range}}: {{total}} ({{count}} runs)",
  lineAvg_one: "{{range}}: {{total}} ({{count}} run, {{avg}}/run)",
  lineAvg_other: "{{range}}: {{total}} ({{count}} runs, {{avg}}/run)",
  everything: "Σ All sessions and tasks: 1d {{day}} · 7d {{week}} · 1mo {{month}}",
  cloud: "☁️ Cloud tasks, billed to the API key (not in the above): 1d {{day}} · 7d {{week}} · 1mo {{month}}",
} as const;
