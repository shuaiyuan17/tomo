/** The machine page's part of the web protocol: GET /api/v1/machine. */
/** A figure this machine does not give is `null`, never zero. Bytes, epoch ms; labels are the client's to write. */
export interface WebMachine {
  sampledAt: number;
  platform: "macos" | "linux" | "other";
  /** `percent` of the whole machine (0–100, every core busy = 100). */
  cpu: { percent: number | null; cores: number | null };
  /** `usedBytes`: what cannot simply be given back (file caches are not counted). */
  memory: { totalBytes: number | null; usedBytes: number | null; pressure: "normal" | "warning" | "critical" | null };
  /** `totalBytes` 0: none set up (Linux), or none in use right now (macOS makes it as needed). */
  swap: { totalBytes: number; usedBytes: number } | null;
  /** 1, 5 and 15 minute load averages. */
  load: [number, number, number] | null;
  uptimeSeconds: number | null;
  volumes: WebMachineVolume[];
  /** The processes using the most CPU and the most memory (the union, by CPU); null: the process list could not be read. */
  processes: WebMachineProcess[] | null;
  /** Everything Tomo started, itself included, added up. */
  tomo: { cpuPercent: number; memoryBytes: number; count: number } | null;
  /** The last hour, oldest first, one point per `stepMs`; kept in memory, so it starts over with Tomo. */
  history: { stepMs: number; spanMs: number; points: WebMachinePoint[] };
}
export interface WebMachinePoint { at: number; cpuPercent: number | null; memoryPercent: number | null }
/** What a volume is to Tomo: the system's own, or where it keeps its data, its workspace or its backups. */
export type WebMachineVolumeRole = "system" | "data" | "workspace" | "backup";
/** One disk volume. Sizes are null when it could not be read (an external disk that is not mounted). */
export interface WebMachineVolume {
  /** The mount point's own name ("Claw"), null for the system volume or one that could not be read. */
  name: string | null;
  roles: WebMachineVolumeRole[];
  totalBytes: number | null; usedBytes: number | null; freeBytes: number | null;
}
/** One process: its name and what it is to Tomo, never its command line or path. */
export interface WebMachineProcess {
  pid: number; name: string;
  /** Share of the whole machine (0–100), like `cpu.percent`; times `cpu.cores` is the per-core figure `top` shows. */
  cpuPercent: number;
  memoryBytes: number;
  /** null: not Tomo's. `helper`: anything else one of these started (a tool, a build, an MCP server). */
  kind: "daemon" | "web" | "claude" | "codex" | "channel" | "helper" | null;
  /** The conversation it works for, when that is known. `taskId` ("s12"): a sub-session. */
  session: WebMachineSession | null;
}
export interface WebMachineSession { kind: "owner" | "group" | "task" | "other"; title: string | null; taskId: string | null }
