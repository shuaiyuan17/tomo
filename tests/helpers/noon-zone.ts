import { afterAll } from "vitest";

/** The zone where it is between noon and one o'clock at `now`. */
export function noonZone(now: Date): string {
  const east = 12 - now.getUTCHours();
  // `Etc/GMT` names count hours west of Greenwich as positive.
  return `Etc/GMT${east > 0 ? "-" : "+"}${Math.abs(east)}`;
}

/**
 * Puts this process, and the browsers it launches from here on, in a time zone where it is between noon and one
 * o'clock now. A file written minutes or hours ago is then today's, whatever the hour the tests run at. The clock
 * itself is left alone. Call it at the top of a test file, before a browser is launched.
 */
export function useNoonZone(): void {
  const before = process.env.TZ;
  process.env.TZ = noonZone(new Date());
  afterAll(() => { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; });
}
