import type { JoinedResponse } from "./text-utils.js";

/** A turn's block sink (TurnRunner.makeBlockSink): what it ships while the turn runs, and what it says about that after. */
export interface BlockSink {
  onBlock: (block: string, outgoing?: string, at?: number) => Promise<void>;
  onBlockAbandoned: () => void;
  onBlockRetract: (block: string, outgoing: string, seq: number) => Promise<void>;
  deliverBlock: (block: string, outgoing?: string) => Promise<boolean>;
  handledAny: () => boolean;
  hasShipped: () => boolean;
  deliveredAny: () => boolean;
  flushBlockTranscript: () => boolean;
  recordedAny: () => boolean;
  said: () => Array<{ text: string; at: number }>;
  withheldAny: () => boolean;
  deliveryFailed: () => boolean;
  shownText: () => string | null;
  handedText: () => string | null;
  spokenAudio: () => readonly string[];
  /** The turn's whole text with its paths quoted (quoteBareTags), each block as it was when it went out. */
  quoted: (text: string) => string;
  end: () => void;
}

/**
 * The push for a reply: what the chat was handed (the outgoing copy, with the
 * advisory a block gets for a line shaped like an inbound marker). With no
 * block handled, that is the whole response's outgoing copy (`whole`, as
 * prepareReplyBlock left it), or null when nothing was sent. The advisory
 * leads the block it warns about, so a body shortened from its end never
 * keeps the line without it.
 */
export function replyPushText(sink: BlockSink, joined: JoinedResponse, whole: string | undefined): string | null {
  if (!sink.handledAny()) return whole ?? null;
  return sink.handedText() ?? joined.deliverText;
}
