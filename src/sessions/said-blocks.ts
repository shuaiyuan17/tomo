import type { SaidBlock } from "./types.js";

/** Where each block starts in the record that joins them (SessionMessage.said); undefined unless every one is found, in order, with only space between. */
export function saidBlocks(content: string, blocks: ReadonlyArray<{ text: string; at: number }>): SaidBlock[] | undefined {
  const said: SaidBlock[] = [];
  let end = 0;
  for (const { text, at } of blocks) {
    const words = text.trim();
    const start = content.indexOf(words, end);
    if (!words || start < 0 || content.slice(end, start).trim()) return undefined;
    said.push({ start, at });
    end = start + words.length;
  }
  return said.length ? said : undefined;
}

/** `content`, the blocks joined, with each block as `written` replaced in place, in order, by what is recorded of it (`block`). */
export function recordBlocks(content: string, blocks: ReadonlyArray<{ written: string; block: string }>): string {
  let out = "";
  let end = 0;
  for (const { written, block } of blocks) {
    const start = content.indexOf(written, end);
    if (start < 0) continue;
    out += content.slice(end, start) + block;
    end = start + written.length;
  }
  return out + content.slice(end);
}

/** A record's `said` as read back from its file: undefined unless it fits `content` and its times go forward. */
export function readSaid(content: string, timestamp: number, value: unknown): SaidBlock[] | undefined {
  if (!Array.isArray(value) || !value.length) return undefined;
  const said: SaidBlock[] = [];
  for (const entry of value as unknown[]) {
    const { start, at } = (entry ?? {}) as Partial<SaidBlock>;
    const last = said.at(-1);
    if (!Number.isSafeInteger(start) || !Number.isFinite(at) || start! < 0 || start! >= content.length || at! > timestamp) return undefined;
    if (last && (start! <= last.start || at! < last.at)) return undefined;
    said.push({ start: start!, at: at! });
  }
  return said;
}

/** `content` with each block put through `change`, and where each starts then. */
export function mapSaid(content: string, said: readonly SaidBlock[], change: (text: string) => string): { content: string; said: SaidBlock[] } {
  let out = change(content.slice(0, said[0]?.start ?? content.length));
  const moved = said.map(({ start, at }, i) => {
    const place = { start: out.length, at };
    out += change(content.slice(start, said[i + 1]?.start));
    return place;
  });
  return { content: out, said: moved };
}
