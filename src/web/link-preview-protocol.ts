/**
 * Fetched by the server, which also serves every picture and sound, so the
 * page never connects to the site. Text fields are the site's, shown as text.
 * `null`: nothing to show.
 */
export type WebLinkPreview =
  | { kind: "page"; url: string; title: string; description?: string; site?: string; image?: string }
  | { kind: "music"; type: "song" | "album" | "playlist"; url: string; title: string; artist?: string; album?: string;
    /** Release year. */ year?: number; trackCount?: number; durationMs?: number; image?: string;
    /** A 30-second preview of a song. */ audio?: string }
  | { kind: "place"; provider: "apple" | "google"; url: string; name?: string; address?: string;
    /** Its point: the card draws a map (OpenStreetMap tiles through `/api/v1/link-tiles/<z>/<x>/<y>`). */ lat?: number; lng?: number };
