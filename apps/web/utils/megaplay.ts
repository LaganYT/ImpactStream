export const MEGAPLAY_ORIGIN = "https://megaplay.buzz";

export type AnimeAudio = "sub" | "dub";

/** Embed URL per audio track MegaPlay has for an episode. */
export type AnimeSources = Partial<Record<AnimeAudio, string>>;
