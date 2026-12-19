export const VIDY_SERVERS = [
  { id: "miami", name: "Miami", audio: "Original audio", note: "Original audio. May have 4K" },
  { id: "boise", name: "Boise", audio: "Original audio", note: "Original audio. May have 4K" },
  { id: "nashville", name: "Nashville", audio: "Original audio", note: "Original audio" },
  { id: "chicago", name: "Chicago", audio: "Original audio", note: "Original audio" },
  { id: "vegas", name: "Vegas", audio: "Original audio", note: "Original audio" },
  { id: "reno", name: "Reno", audio: "Original audio", note: "Original audio" },
  { id: "oakland", name: "Oakland", audio: "Original audio", note: "Original audio" },
  { id: "seattle", name: "Seattle", audio: "Original audio", note: "Original audio" },
  { id: "phoenix", name: "Phoenix", audio: "Original audio", note: "Original audio" },
  { id: "atlanta", name: "Atlanta", audio: "Original audio", note: "Original audio" },
  { id: "portland", name: "Portland", audio: "Original audio", note: "Original audio" },
  { id: "austin", name: "Austin", audio: "Original audio", note: "Original audio" },
  { id: "dallas", name: "Dallas", audio: "Original audio", note: "Original audio" },
  { id: "munich", name: "Munich", audio: "German audio", note: "German audio" },
  { id: "berlin", name: "Berlin", audio: "German audio", note: "German audio" },
  { id: "paris", name: "Paris", audio: "French audio", note: "French audio" },
  { id: "delhi", name: "Delhi", audio: "Hindi audio", note: "Hindi audio" },
  { id: "cancun", name: "Cancun", audio: "Spanish audio", note: "Spanish audio" },
] as const;

export type VidyServerId = (typeof VIDY_SERVERS)[number]["id"];

export const VIDY_SERVER_IDS: readonly VidyServerId[] = VIDY_SERVERS.map(
  (server) => server.id
);

export const DEFAULT_VIDY_SERVERS: readonly VidyServerId[] = [
  "miami",
  "boise",
  "vegas",
  "oakland",
  "phoenix",
  "portland",
];

export type DirectSourceProtocol = "hls" | "mp4";
export type ResolveMediaType = "movie" | "tv";

export type DirectVideoSource = {
  server: VidyServerId;
  serverName: string;
  quality: string;
  qualityRank: number;
  protocol: DirectSourceProtocol;
  url: string;
  proxiedUrl: string;
  label: string;
};

export type ResolvedSubtitle = {
  server: VidyServerId;
  language?: string;
  lang?: string;
  label: string;
  url: string;
  proxiedUrl: string;
  type?: string;
};

export type ServerResolution = {
  server: VidyServerId;
  serverName: string;
  status: "ok" | "empty" | "error";
  sourceCount: number;
  error?: string;
};

export type ResolveResponse = {
  mediaType: ResolveMediaType;
  tmdbId: string;
  title: string;
  year?: string;
  imdbId?: string;
  season?: number;
  episode?: number;
  sources: DirectVideoSource[];
  subtitles: ResolvedSubtitle[];
  thumbnail?: string;
  playlist?: string;
  servers: ServerResolution[];
  resolvedAt: string;
};

export type ResolveErrorResponse = {
  error: string;
  code?: string;
  servers?: ServerResolution[];
};

export type StreamRefererProfile = "vidy";

export const STREAM_REFERER_PROFILES: Record<StreamRefererProfile, string> = {
  vidy: "https://www.vidy.st/",
};

export function getVidyServer(id: VidyServerId) {
  return VIDY_SERVERS.find((server) => server.id === id)!;
}

export function buildStreamProxyUrl(url: string, referer?: StreamRefererProfile) {
  const refererParam = referer ? `&referer=${encodeURIComponent(referer)}` : "";
  return `/api/stream-proxy?url=${encodeURIComponent(url)}${refererParam}`;
}

export function getQualityRank(quality: string): number {
  const normalized = quality.trim().toLowerCase();
  if (!normalized) return 0;
  if (normalized === "4k" || normalized === "uhd") return 2160;

  const resolution = normalized.match(/^(\d{3,4})(?:p|i)?$/);
  if (resolution) return Number(resolution[1]);

  if (normalized.includes("2160")) return 2160;
  if (normalized.includes("1440")) return 1440;
  if (normalized.includes("1080")) return 1080;
  if (normalized.includes("720")) return 720;
  if (normalized.includes("480")) return 480;
  if (normalized.includes("360")) return 360;
  return 0;
}

export function formatQualityLabel(quality: string): string {
  const rank = getQualityRank(quality);
  if (rank >= 2160) return "4K";
  if (rank > 0) return `${rank}p`;
  return quality.trim() || "Auto";
}

export function detectSourceProtocol(url: string): DirectSourceProtocol {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (pathname.includes(".m3u8")) return "hls";
    if (pathname.endsWith(".mp4") || pathname.includes("/mp4/")) return "mp4";
  } catch {
    // Fall through to the most common Vidy stream format.
  }
  return "hls";
}
