import {
  buildStreamProxyUrl,
  DEFAULT_VIDY_SERVERS,
  detectSourceProtocol,
  formatQualityLabel,
  getQualityRank,
  getVidyServer,
  type DirectVideoSource,
  type ResolvedSubtitle,
  type ResolveMediaType,
  type ResolveResponse,
  type ServerResolution,
  type VidyServerId,
} from "./videoSources";

const VIDY_API_BASE = "https://api.wecollege.net";
const VIDY_ORIGIN = "https://www.vidy.st";
const DEFAULT_TIMEOUT_MS = 6500;
const DEFAULT_RETRY_DELAY_MS = 1200;
const MAX_SEED_CACHE_ENTRIES = 500;
const SEED_DEFAULT_TTL_MS = 30_000;
const SEED_REFRESH_MARGIN_MS = 5_000;

const VIDY_HEADERS: Record<string, string> = {
  accept: "*/*",
  "accept-language": "en-US,en;q=0.9",
  origin: VIDY_ORIGIN,
  referer: `${VIDY_ORIGIN}/`,
  "user-agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

export type VidyResolveRequest = {
  mediaType: ResolveMediaType;
  tmdbId: string;
  title: string;
  originalTitle?: string;
  titleGerman?: string;
  year?: string;
  imdbId?: string;
  totalSeasons?: number;
  season?: number;
  episode?: number;
};

export type ResolveVidyOptions = {
  servers?: readonly VidyServerId[];
  timeoutMs?: number;
  retryDelayMs?: number;
};

type VidySource = {
  quality: string;
  url: string;
};

type VidySubtitle = {
  language?: string;
  lang?: string;
  url: string;
  type?: string;
};

type VidyPayload = {
  sources: VidySource[];
  subtitles: VidySubtitle[];
  thumbnail?: string;
  playlist?: string;
};

type SeedCacheEntry = {
  seed: string;
  expiresAt: number;
};

type ServerResult =
  | { server: VidyServerId; ok: true; payload: VidyPayload }
  | { server: VidyServerId; ok: false; error: string };

const seedCache = new Map<string, SeedCacheEntry>();
const seedInFlight = new Map<string, Promise<string>>();
let lastPrunedAt = 0;

export class VidyResolveError extends Error {
  code: string;
  server?: VidyServerId;
  status?: number;

  constructor(
    code: string,
    message: string,
    options: { server?: VidyServerId; status?: number } = {}
  ) {
    super(message);
    this.name = "VidyResolveError";
    this.code = code;
    this.server = options.server;
    this.status = options.status;
  }
}

// Vidy serves source payloads encrypted with a small custom PRNG. These are the
// exact constants and update steps from its client bundle; the seed is short
// lived, so every payload must be decrypted immediately with the seed that was
// used for the request.
const STATE_CONSTANTS = [
  1116352408, 1899447441, 3049323471, 3921009573, 961987163, 1508970993,
  2453635748, 2870763221, 3624381080, 310598401, 607225278, 1426881987,
  1925078388, 2162078206, 2614888103, 3248222580,
];
const PAYLOAD_MARKER = [109, 118, 109, 49];

function mix32(value: number): number {
  let next = value >>> 0;
  next ^= next >>> 16;
  next = Math.imul(next, 2246822507) >>> 0;
  next ^= next >>> 13;
  next = Math.imul(next, 3266489909) >>> 0;
  next ^= next >>> 16;
  return next >>> 0;
}

function rotateLeft32(value: number, shift: number): number {
  const normalized = value >>> 0;
  const amount = shift & 31;
  if (amount === 0) return normalized;
  return ((normalized << amount) | (normalized >>> (32 - amount))) >>> 0;
}

function fnv1aHash(input: string): number {
  let hash = 2166136261;
  for (let index = 0; index < input.length; index += 1) {
    hash = Math.imul(hash ^ input.charCodeAt(index), 16777619) >>> 0;
  }
  return mix32(hash);
}

function createCipherState(seed: string, mediaId: string) {
  // Keep this a sparse array: the cipher distinguishes missing vs zero slots.
  const slots: number[] = new Array(61);
  let state = mix32(
    (fnv1aHash(seed) ^ mix32((Number(mediaId) >>> 0) ^ 2654435769)) >>> 0
  );

  for (let index = 0; index < 8; index += 1) {
    if ((index * (index + 1) & 1) === 0) {
      const slot = state % 61;
      state = rotateLeft32((state + 2654435769) >>> 0, 7 + (7 & index));
      slots[slot] = (state ^ mix32(state)) >>> 0;
      state = mix32((state + slot) >>> 0);
    } else {
      slots[index] = STATE_CONSTANTS[15 & index];
    }
  }

  return {
    slots,
    accumulator: mix32((2779096485 ^ state) >>> 0) >>> 0,
  };
}

function nextKeystreamWord(
  state: ReturnType<typeof createCipherState>,
  counter: number
): number {
  const slots = state.slots;
  let accumulator = state.accumulator;
  const slot = accumulator % 61;
  const presentMask = 0 - Number(slot in slots);
  const slotValue = slots[slot] >>> 0;
  const mixedSlot = (slotValue ^ Math.imul(2654435769, counter + 1)) >>> 0;

  let next = (((accumulator ^ mixedSlot) >>> 0) |
    ((accumulator & mixedSlot & presentMask) >>> 0)) >>> 0;
  next =
    (rotateLeft32((next + accumulator) >>> 0, 31 & slot) ^
      rotateLeft32(accumulator, 31 & Math.imul(slot, 7))) >>>
    0;
  next = mix32((next + 2654435769) >>> 0);
  slots[slot] = next >>> 0;
  state.accumulator = next;
  return next >>> 0;
}

function decodeBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(4 * Math.ceil(normalized.length / 4), "=");
  return new Uint8Array(Buffer.from(padded, "base64"));
}

function decryptVidyPayload(
  encoded: string,
  seed: string,
  mediaId: string,
  server: VidyServerId
): VidyPayload {
  const bytes = decodeBase64Url(encoded);
  if (bytes.length < PAYLOAD_MARKER.length) {
    throw new VidyResolveError("DECRYPT_FAILED", "Vidy source response was too short.", {
      server,
    });
  }

  const state = createCipherState(seed, mediaId);
  const decoded = new Uint8Array(bytes.length);
  let index = 0;
  let counter = 0;

  while (index < bytes.length) {
    const word = nextKeystreamWord(state, counter);
    counter += 1;
    decoded[index++] = word & 255;
    if (index < bytes.length) decoded[index++] = (word >>> 8) & 255;
    if (index < bytes.length) decoded[index++] = (word >>> 16) & 255;
    if (index < bytes.length) decoded[index++] = (word >>> 24) & 255;
  }

  for (let offset = 0; offset < bytes.length; offset += 1) {
    decoded[offset] ^= bytes[offset];
  }

  for (let markerIndex = 0; markerIndex < PAYLOAD_MARKER.length; markerIndex += 1) {
    if (decoded[markerIndex] !== PAYLOAD_MARKER[markerIndex]) {
      throw new VidyResolveError(
        "DECRYPT_FAILED",
        "Vidy source response could not be decoded. The seed may have expired.",
        { server }
      );
    }
  }

  let text: string;
  try {
    text = new TextDecoder().decode(decoded.subarray(PAYLOAD_MARKER.length));
  } catch {
    throw new VidyResolveError("DECRYPT_FAILED", "Vidy source response was not valid UTF-8.", {
      server,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new VidyResolveError("DECRYPT_FAILED", "Vidy source response was not valid JSON.", {
      server,
    });
  }

  return normalizePayload(parsed);
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function normalizePayload(value: unknown): VidyPayload {
  if (!value || typeof value !== "object") {
    return { sources: [], subtitles: [] };
  }

  const raw = value as Record<string, unknown>;
  const rawSources = Array.isArray(raw.sources) ? raw.sources : [];
  const rawSubtitles = Array.isArray(raw.subtitles) ? raw.subtitles : [];

  const sources: VidySource[] = [];
  for (const entry of rawSources) {
    if (!entry || typeof entry !== "object") continue;
    const source = entry as Record<string, unknown>;
    if (!isHttpUrl(source.url)) continue;
    sources.push({
      quality:
        typeof source.quality === "string" && source.quality.trim()
          ? source.quality.trim()
          : "Auto",
      url: source.url.trim(),
    });
  }

  const subtitles: VidySubtitle[] = [];
  for (const entry of rawSubtitles) {
    if (!entry || typeof entry !== "object") continue;
    const subtitle = entry as Record<string, unknown>;
    if (!isHttpUrl(subtitle.url)) continue;
    subtitles.push({
      language: typeof subtitle.language === "string" ? subtitle.language : undefined,
      lang: typeof subtitle.lang === "string" ? subtitle.lang : undefined,
      url: subtitle.url.trim(),
      type: typeof subtitle.type === "string" ? subtitle.type : undefined,
    });
  }

  return {
    sources,
    subtitles,
    thumbnail: isHttpUrl(raw.thumbnail) ? raw.thumbnail : undefined,
    playlist: isHttpUrl(raw.playlist) ? raw.playlist : undefined,
  };
}

function pruneSeedCache(now: number) {
  if (seedCache.size < MAX_SEED_CACHE_ENTRIES && now - lastPrunedAt < 30_000) return;
  lastPrunedAt = now;
  for (const [key, entry] of seedCache) {
    if (entry.expiresAt <= now) seedCache.delete(key);
  }
  while (seedCache.size >= MAX_SEED_CACHE_ENTRIES) {
    const oldestKey = seedCache.keys().next().value;
    if (oldestKey === undefined) break;
    seedCache.delete(oldestKey);
  }
}

function invalidateVidySeed(mediaId: string, seed?: string) {
  const cached = seedCache.get(mediaId);
  if (cached && (!seed || cached.seed === seed)) seedCache.delete(mediaId);
  seedInFlight.delete(mediaId);
}

async function fetchVidySeed(mediaId: string, timeoutMs: number): Promise<string> {
  let response: Response;
  try {
    response = await fetch(`${VIDY_API_BASE}/seed?mediaId=${encodeURIComponent(mediaId)}`, {
      headers: VIDY_HEADERS,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown network error";
    throw new VidyResolveError("SEED_FAILED", `Could not reach the Vidy seed endpoint: ${message}`);
  }

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new VidyResolveError(
      "SEED_FAILED",
      `Vidy seed endpoint returned HTTP ${response.status}${body ? `: ${body.slice(0, 120)}` : ""}`,
      { status: response.status }
    );
  }

  let payload: { seed?: unknown; ttlMs?: unknown };
  try {
    payload = (await response.json()) as { seed?: unknown; ttlMs?: unknown };
  } catch {
    throw new VidyResolveError("SEED_FAILED", "Vidy seed endpoint returned invalid JSON.");
  }

  if (typeof payload.seed !== "string" || !payload.seed) {
    throw new VidyResolveError("SEED_FAILED", "Vidy seed endpoint did not return a seed.");
  }

  const ttlMs =
    typeof payload.ttlMs === "number" && Number.isFinite(payload.ttlMs) && payload.ttlMs > 0
      ? payload.ttlMs
      : SEED_DEFAULT_TTL_MS;
  const refreshMargin = Math.min(SEED_REFRESH_MARGIN_MS, Math.floor(ttlMs * 0.25));
  const now = Date.now();
  pruneSeedCache(now);
  seedCache.set(mediaId, {
    seed: payload.seed,
    expiresAt: now + Math.max(1000, ttlMs - refreshMargin),
  });
  return payload.seed;
}

async function getVidySeed(mediaId: string, timeoutMs: number): Promise<string> {
  const cached = seedCache.get(mediaId);
  if (cached && cached.expiresAt > Date.now()) return cached.seed;

  const pending = seedInFlight.get(mediaId);
  if (pending) return pending;

  const request = fetchVidySeed(mediaId, timeoutMs).finally(() => {
    if (seedInFlight.get(mediaId) === request) seedInFlight.delete(mediaId);
  });
  seedInFlight.set(mediaId, request);
  return request;
}

function buildServerQuery(
  server: VidyServerId,
  request: VidyResolveRequest,
  seed: string
): URLSearchParams {
  const query = new URLSearchParams();
  const title = request.title || request.originalTitle || "";
  let titleForServer = title;
  let altTitle: string | undefined;

  if (server === "nashville" || server === "chicago") {
    titleForServer = title;
    if (request.originalTitle && request.originalTitle !== title) {
      altTitle = request.originalTitle;
    }
  } else if (server === "berlin") {
    altTitle = request.titleGerman;
  }

  const params: Record<string, string | undefined> = {
    title: encodeURIComponent(titleForServer),
    mediaType: request.mediaType,
    year: request.year || undefined,
    totalSeasons:
      request.mediaType === "tv" && request.totalSeasons
        ? String(request.totalSeasons)
        : undefined,
    episodeId: String(request.episode || 1),
    seasonId: String(request.season || 1),
    tmdbId: request.tmdbId,
    imdbId: request.imdbId || undefined,
    altTitle: altTitle ? encodeURIComponent(altTitle) : undefined,
    language: server === "munich" ? "german" : undefined,
  };

  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, value);
  }
  query.set("seed", seed);
  return query;
}

function isSeedRetryable(error: unknown): boolean {
  return (
    error instanceof VidyResolveError &&
    (error.code === "DECRYPT_FAILED" || error.code === "SEED_REJECTED")
  );
}

async function requestServerPayload(
  server: VidyServerId,
  request: VidyResolveRequest,
  seed: string,
  timeoutMs: number
): Promise<VidyPayload> {
  const query = buildServerQuery(server, request, seed);
  let response: Response;
  try {
    response = await fetch(`${VIDY_API_BASE}/${server}/sources?${query.toString()}`, {
      headers: VIDY_HEADERS,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown network error";
    throw new VidyResolveError(
      "SERVER_UNREACHABLE",
      `${getVidyServer(server).name} did not respond: ${message}`,
      { server }
    );
  }

  const body = await response.text().catch(() => "");
  if (!response.ok) {
    const code = response.status === 401 ? "SEED_REJECTED" : "SERVER_ERROR";
    let detail = body;
    try {
      const parsed = JSON.parse(body) as { message?: string; error?: string };
      detail = parsed.message || parsed.error || body;
    } catch {}
    throw new VidyResolveError(
      code,
      `${getVidyServer(server).name} returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 180)}` : ""}`,
      { server, status: response.status }
    );
  }

  const trimmedBody = body.trim();
  if (!trimmedBody) {
    throw new VidyResolveError(
      "EMPTY_RESPONSE",
      `${getVidyServer(server).name} returned an empty response.`,
      { server }
    );
  }

  // Some upstream failures arrive with HTTP 200 and a plain JSON error.
  if (trimmedBody.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmedBody) as { message?: string; error?: string };
      const detail = parsed.message || parsed.error;
      if (detail) {
        throw new VidyResolveError(
          "SERVER_ERROR",
          `${getVidyServer(server).name}: ${detail}`,
          { server }
        );
      }
    } catch (error) {
      if (error instanceof VidyResolveError) throw error;
    }
  }

  return decryptVidyPayload(trimmedBody, seed, request.tmdbId, server);
}

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function fetchServerPayload(
  server: VidyServerId,
  request: VidyResolveRequest,
  options: { timeoutMs: number; retryDelayMs: number }
): Promise<VidyPayload> {
  const seedTimeoutMs = Math.min(options.timeoutMs, 8000);
  let seed = await getVidySeed(request.tmdbId, seedTimeoutMs);
  let lastEmptyPayload: VidyPayload = { sources: [], subtitles: [] };

  for (let emptyAttempt = 0; emptyAttempt < 2; emptyAttempt += 1) {
    let payload: VidyPayload | null = null;

    for (let seedAttempt = 0; seedAttempt < 2; seedAttempt += 1) {
      try {
        payload = await requestServerPayload(server, request, seed, options.timeoutMs);
        break;
      } catch (error) {
        if (seedAttempt === 0 && isSeedRetryable(error)) {
          invalidateVidySeed(request.tmdbId, seed);
          seed = await getVidySeed(request.tmdbId, seedTimeoutMs);
          continue;
        }
        throw error;
      }
    }

    if (payload && payload.sources.length > 0) return payload;
    if (payload) lastEmptyPayload = payload;
    if (emptyAttempt === 0) await delay(options.retryDelayMs);
  }

  return lastEmptyPayload;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown resolver error";
}

export async function resolveVidySources(
  request: VidyResolveRequest,
  options: ResolveVidyOptions = {}
): Promise<ResolveResponse> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const requestedServers =
    options.servers && options.servers.length > 0
      ? options.servers
      : DEFAULT_VIDY_SERVERS;
  const servers = Array.from(new Set(requestedServers));

  const results: ServerResult[] = await Promise.all(
    servers.map(async (server): Promise<ServerResult> => {
      try {
        const payload = await fetchServerPayload(server, request, {
          timeoutMs,
          retryDelayMs,
        });
        return { server, ok: true, payload };
      } catch (error) {
        return { server, ok: false, error: errorMessage(error) };
      }
    })
  );

  const serverReports: ServerResolution[] = results.map((result) => {
    const info = getVidyServer(result.server);
    if (!result.ok) {
      return {
        server: result.server,
        serverName: info.name,
        status: "error",
        sourceCount: 0,
        error: result.error,
      };
    }
    const sourceCount = result.payload.sources.length;
    return {
      server: result.server,
      serverName: info.name,
      status: sourceCount > 0 ? "ok" : "empty",
      sourceCount,
    };
  });

  const serverOrder = new Map(servers.map((server, index) => [server, index]));
  const seenSources = new Set<string>();
  const sources: DirectVideoSource[] = [];

  for (const result of results) {
    if (!result.ok) continue;
    const info = getVidyServer(result.server);
    for (const source of result.payload.sources) {
      if (seenSources.has(source.url)) continue;
      seenSources.add(source.url);
      const qualityRank = getQualityRank(source.quality);
      sources.push({
        server: result.server,
        serverName: info.name,
        quality: source.quality,
        qualityRank,
        protocol: detectSourceProtocol(source.url),
        url: source.url,
        proxiedUrl: buildStreamProxyUrl(source.url, "vidy"),
        label: formatQualityLabel(source.quality),
      });
    }
  }

  sources.sort(
    (a, b) =>
      b.qualityRank - a.qualityRank ||
      (serverOrder.get(a.server) ?? 0) - (serverOrder.get(b.server) ?? 0)
  );

  const seenSubtitles = new Set<string>();
  const subtitles: ResolvedSubtitle[] = [];
  for (const result of results) {
    if (!result.ok) continue;
    for (const subtitle of result.payload.subtitles) {
      if (seenSubtitles.has(subtitle.url)) continue;
      seenSubtitles.add(subtitle.url);
      subtitles.push({
        server: result.server,
        language: subtitle.language,
        lang: subtitle.lang,
        label: subtitle.language || subtitle.lang || "Subtitle",
        url: subtitle.url,
        proxiedUrl: buildStreamProxyUrl(subtitle.url, "vidy"),
        type: subtitle.type,
      });
    }
  }

  const firstWithThumbnail = results.find(
    (result): result is Extract<ServerResult, { ok: true }> =>
      result.ok && Boolean(result.payload.thumbnail)
  );
  const firstWithPlaylist = results.find(
    (result): result is Extract<ServerResult, { ok: true }> =>
      result.ok && Boolean(result.payload.playlist)
  );

  return {
    mediaType: request.mediaType,
    tmdbId: request.tmdbId,
    title: request.title,
    year: request.year,
    imdbId: request.imdbId,
    season: request.mediaType === "tv" ? request.season || 1 : undefined,
    episode: request.mediaType === "tv" ? request.episode || 1 : undefined,
    sources,
    subtitles,
    thumbnail: firstWithThumbnail?.payload.thumbnail,
    playlist: firstWithPlaylist?.payload.playlist,
    servers: serverReports,
    resolvedAt: new Date().toISOString(),
  };
}
