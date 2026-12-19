import type { NextApiRequest, NextApiResponse } from "next";

import { tmdbGet } from "../../lib/tmdb";
import {
  DEFAULT_VIDY_SERVERS,
  VIDY_SERVER_IDS,
  type ResolveErrorResponse,
  type ResolveMediaType,
  type ResolveResponse,
  type VidyServerId,
} from "../../utils/videoSources";
import { resolveVidySources } from "../../utils/vidyResolver";

type TmdbResolveMetadata = {
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  release_date?: string;
  first_air_date?: string;
  imdb_id?: string;
  number_of_seasons?: number;
  external_ids?: { imdb_id?: string };
  translations?: {
    translations?: Array<{
      iso_639_1?: string;
      data?: { title?: string; name?: string };
    }>;
  };
};

type ResolvedMetadata = {
  title: string;
  originalTitle?: string;
  titleGerman?: string;
  year?: string;
  imdbId?: string;
  totalSeasons?: number;
};

type MetadataCacheEntry = {
  value: ResolvedMetadata;
  expiresAt: number;
};

const METADATA_TTL_MS = 10 * 60 * 1000;
const MAX_METADATA_CACHE_ENTRIES = 200;
const metadataCache = new Map<string, MetadataCacheEntry>();

function firstValue(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value;
}

function optionalString(value: unknown, maxLength = 240): string | undefined {
  const raw = firstValue(value);
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLength);
}

function optionalIdentifier(value: unknown, maxLength = 40): string | undefined {
  const raw = firstValue(value);
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLength);
}

function parsePositiveInteger(value: unknown): number | undefined | "invalid" {
  const raw = firstValue(value);
  if (raw === undefined || raw === null || raw === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 10_000) return "invalid";
  return parsed;
}

function parseServerIds(
  rawServers: unknown,
  rawServer: unknown
): VidyServerId[] | { invalid: string[] } {
  const candidates: string[] = [];
  const append = (value: unknown) => {
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      if (typeof item !== "string") continue;
      for (const part of item.split(",")) {
        const trimmed = part.trim().toLowerCase();
        if (trimmed) candidates.push(trimmed);
      }
    }
  };

  append(rawServer);
  append(rawServers);

  if (candidates.length === 0) return [...DEFAULT_VIDY_SERVERS];

  const known = new Set<string>(VIDY_SERVER_IDS);
  const invalid = candidates.filter((id) => !known.has(id));
  if (invalid.length > 0) return { invalid: Array.from(new Set(invalid)) };

  const deduped: VidyServerId[] = [];
  for (const id of candidates) {
    if (!deduped.includes(id as VidyServerId)) deduped.push(id as VidyServerId);
  }
  return deduped;
}

function mapTmdbMetadata(payload: TmdbResolveMetadata, mediaType: ResolveMediaType): ResolvedMetadata {
  const title = payload.title || payload.name || "";
  const originalTitle = payload.original_title || payload.original_name || undefined;
  const year = (payload.release_date || payload.first_air_date || "").slice(0, 4) || undefined;
  const imdbId = payload.imdb_id || payload.external_ids?.imdb_id || undefined;
  const germanTranslation = payload.translations?.translations?.find(
    (entry) => entry.iso_639_1 === "de"
  );
  const titleGerman = germanTranslation?.data?.title || germanTranslation?.data?.name || undefined;

  return {
    title,
    originalTitle,
    titleGerman,
    year,
    imdbId,
    totalSeasons:
      mediaType === "tv" && payload.number_of_seasons
        ? Number(payload.number_of_seasons)
        : undefined,
  };
}

async function fetchTmdbMetadata(
  mediaType: ResolveMediaType,
  tmdbId: string
): Promise<ResolvedMetadata> {
  const cacheKey = `${mediaType}:${tmdbId}`;
  const cached = metadataCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const payload = await tmdbGet<TmdbResolveMetadata>(`/${mediaType}/${tmdbId}`, {
    append_to_response: "external_ids,translations",
  });
  const value = mapTmdbMetadata(payload, mediaType);

  if (metadataCache.size >= MAX_METADATA_CACHE_ENTRIES) {
    const now = Date.now();
    for (const [key, entry] of metadataCache) {
      if (entry.expiresAt <= now) metadataCache.delete(key);
    }
    while (metadataCache.size >= MAX_METADATA_CACHE_ENTRIES) {
      const oldestKey = metadataCache.keys().next().value;
      if (!oldestKey) break;
      metadataCache.delete(oldestKey);
    }
  }

  metadataCache.set(cacheKey, {
    value,
    expiresAt: Date.now() + METADATA_TTL_MS,
  });
  return value;
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<ResolveResponse | ResolveErrorResponse>
) {
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed." });
  }

  res.setHeader("Cache-Control", "no-store");

  const input =
    req.method === "GET"
      ? req.query
      : req.body && typeof req.body === "object" && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};

  const mediaTypeRaw = optionalString(input.mediaType ?? input.type, 10)?.toLowerCase();
  const mediaType: ResolveMediaType | null =
    mediaTypeRaw === "movie" || mediaTypeRaw === "tv" ? mediaTypeRaw : null;
  const tmdbId = optionalIdentifier(input.tmdbId ?? input.id, 20);

  if (!mediaType) {
    return res.status(400).json({
      error: "Invalid or missing mediaType. Use 'movie' or 'tv'.",
      code: "INVALID_REQUEST",
    });
  }
  if (!tmdbId || !/^[1-9]\d*$/.test(tmdbId)) {
    return res.status(400).json({
      error: "Invalid or missing tmdbId. Provide a positive numeric TMDB id.",
      code: "INVALID_REQUEST",
    });
  }

  const season = parsePositiveInteger(input.season ?? input.seasonId);
  const episode = parsePositiveInteger(input.episode ?? input.episodeId);
  if (season === "invalid" || episode === "invalid") {
    return res.status(400).json({
      error: "Invalid season or episode. Use positive whole numbers.",
      code: "INVALID_REQUEST",
    });
  }

  const servers = parseServerIds(input.servers, input.server);
  if (!Array.isArray(servers)) {
    return res.status(400).json({
      error: `Unknown Vidy server(s): ${servers.invalid.join(", ")}. Available servers: ${VIDY_SERVER_IDS.join(", ")}.`,
      code: "INVALID_SERVER",
    });
  }

  const overrideTitle = optionalString(input.title);
  let metadata: ResolvedMetadata = {
    title: overrideTitle || "",
    originalTitle: optionalString(input.originalTitle),
    titleGerman: optionalString(input.titleGerman),
    year: optionalString(input.year, 10),
    imdbId: optionalString(input.imdbId, 40),
  };

  const overrideTotalSeasons = parsePositiveInteger(input.totalSeasons);
  if (overrideTotalSeasons === "invalid") {
    return res.status(400).json({
      error: "Invalid totalSeasons. Use a positive whole number.",
      code: "INVALID_REQUEST",
    });
  }
  if (overrideTotalSeasons) metadata.totalSeasons = overrideTotalSeasons;

  // Clients that only pass an id/type get their title metadata from TMDB on
  // the server. Supplying title (and optionally year/imdbId) skips that lookup.
  if (!overrideTitle) {
    try {
      const tmdb = await fetchTmdbMetadata(mediaType, tmdbId);
      metadata = {
        title: overrideTitle || tmdb.title,
        originalTitle: metadata.originalTitle || tmdb.originalTitle,
        titleGerman: metadata.titleGerman || tmdb.titleGerman,
        year: metadata.year || tmdb.year,
        imdbId: metadata.imdbId || tmdb.imdbId,
        totalSeasons:
          mediaType === "tv" ? metadata.totalSeasons || tmdb.totalSeasons : undefined,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "TMDB request failed.";
      if (/TMDB API key is missing/i.test(message)) {
        return res.status(500).json({
          error: "Title metadata lookup is not configured (TMDB_API_KEY missing). Provide a title override or configure the API key.",
          code: "TMDB_NOT_CONFIGURED",
        });
      }
      if (/\b404\b/.test(message)) {
        return res.status(404).json({
          error: "Title not found on TMDB.",
          code: "TITLE_NOT_FOUND",
        });
      }
      return res.status(502).json({
        error: `Could not load title metadata from TMDB: ${message}`,
        code: "TMDB_FAILED",
      });
    }
  }

  if (!metadata.title) {
    return res.status(422).json({
      error: "A title is required to resolve sources (TMDB returned no title).",
      code: "TITLE_REQUIRED",
    });
  }

  try {
    const result = await resolveVidySources(
      {
        mediaType,
        tmdbId,
        title: metadata.title,
        originalTitle: metadata.originalTitle,
        titleGerman: metadata.titleGerman,
        year: metadata.year,
        imdbId: metadata.imdbId,
        totalSeasons: mediaType === "tv" ? metadata.totalSeasons : undefined,
        season: mediaType === "tv" ? season || 1 : undefined,
        episode: mediaType === "tv" ? episode || 1 : undefined,
      },
      { servers }
    );

    if (result.sources.length === 0) {
      return res.status(502).json({
        error: "No playable direct sources were found for this title.",
        code: "NO_SOURCES",
        servers: result.servers,
      });
    }

    return res.status(200).json(result);
  } catch (error) {
    console.error("Direct source resolution failed:", error);
    return res.status(502).json({
      error: error instanceof Error ? error.message : "Could not resolve direct sources.",
      code: "RESOLVE_FAILED",
    });
  }
}
