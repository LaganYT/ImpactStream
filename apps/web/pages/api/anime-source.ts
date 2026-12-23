import type { NextApiRequest, NextApiResponse } from "next";
import { AnimeAudio, AnimeSources, MEGAPLAY_ORIGIN } from "../../utils/megaplay";

// TMDB to MyAnimeList/AniList IDs, including which episodes each entry covers.
const MAPPING_URL =
  "https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json";
const MAPPING_TTL_MS = 24 * 60 * 60 * 1000;

type MappingEntry = {
  type?: string;
  mal_id?: number;
  anilist_id?: number;
  themoviedb_id?: { tv?: number; movie?: number | number[] };
  season?: { tmdb?: number };
  episode_offset?: { tmdb?: number };
};

type MappingIndex = { tv: Map<number, MappingEntry[]>; movie: Map<number, MappingEntry[]> };

let cached: { loadedAt: number; index: Promise<MappingIndex> } | null = null;

async function downloadMapping(): Promise<MappingIndex> {
  const response = await fetch(MAPPING_URL, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Anime mapping ${response.status}`);

  const index: MappingIndex = { tv: new Map(), movie: new Map() };
  const add = (map: Map<number, MappingEntry[]>, id: number, entry: MappingEntry) =>
    map.set(id, [...(map.get(id) || []), entry]);

  for (const entry of (await response.json()) as MappingEntry[]) {
    if (!entry.mal_id && !entry.anilist_id) continue;
    const { tv, movie } = entry.themoviedb_id || {};
    if (tv) add(index.tv, tv, entry);
    for (const id of [movie || []].flat()) add(index.movie, id, entry);
  }

  return index;
}

function loadMapping() {
  if (!cached || Date.now() - cached.loadedAt > MAPPING_TTL_MS) {
    const index = downloadMapping();
    cached = { loadedAt: Date.now(), index };
    index.catch(() => {
      cached = null;
    });
  }
  return cached.index;
}

const typeRank = (entry: MappingEntry) =>
  entry.type === "TV" ? 2 : entry.type === "ONA" ? 1 : 0;

// Finds the entry holding a TMDB episode. A season can span several entries
// (split cours), each starting after its `episode_offset`. Returns null rather
// than guessing when two entries claim the same episodes.
function findEpisode(
  entries: MappingEntry[],
  season: number,
  episode: number,
  priorEpisodes: number
) {
  const inSeason = entries.filter((entry) => entry.season?.tmdb === season);

  if (inSeason.length > 0) {
    const offset = (entry: MappingEntry) => entry.episode_offset?.tmdb || 0;
    const [best, runnerUp] = inSeason
      .filter((entry) => offset(entry) < episode)
      .sort((a, b) => offset(b) - offset(a) || typeRank(b) - typeRank(a));
    if (!best) return null;
    if (runnerUp && offset(runnerUp) === offset(best) && typeRank(runnerUp) === typeRank(best)) {
      return null;
    }
    return { entry: best, number: episode - offset(best) };
  }

  // Long runners are a single entry numbered across every season. TMDB numbers
  // some of them that way too, so only add earlier seasons when it doesn't.
  if (entries.some((entry) => Number(entry.season?.tmdb) > 0)) return null;
  const series = entries.filter((entry) => !entry.season && typeRank(entry) > 0);
  if (series.length !== 1) return null;
  return {
    entry: series[0],
    number: episode > priorEpisodes ? episode : priorEpisodes + episode,
  };
}

// MegaPlay answers 200 for titles it lacks, with an error page. If the check
// itself fails, offer the source and let the player report the problem.
async function hasEpisode(url: string) {
  try {
    const response = await fetch(url, {
      headers: { Referer: `${MEGAPLAY_ORIGIN}/`, "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(6000),
    });
    return !(await response.text()).includes("<title>Error - MegaPlay");
  } catch {
    return true;
  }
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  const { type } = req.query;
  const id = Number(req.query.id);
  const season = Number(req.query.season || 1);
  const episode = Number(req.query.episode || 1);
  const priorEpisodes = Number(req.query.priorEpisodes || 0);
  if (
    (type !== "movie" && type !== "tv") ||
    ![id, season, episode].every((value) => Number.isInteger(value) && value > 0) ||
    !Number.isInteger(priorEpisodes) ||
    priorEpisodes < 0
  ) {
    return res.status(400).json({ error: "Invalid input" });
  }

  try {
    const mapping = await loadMapping();
    const movie = mapping.movie.get(id) || [];
    const match =
      type === "tv"
        ? findEpisode(mapping.tv.get(id) || [], season, episode, priorEpisodes)
        : movie.length > 0
          ? { entry: movie.find((entry) => entry.type === "MOVIE") || movie[0], number: 1 }
          : null;

    const sources: AnimeSources = {};
    if (match) {
      const { mal_id, anilist_id } = match.entry;
      const show = mal_id ? `mal/${mal_id}` : `ani/${anilist_id}`;
      await Promise.all(
        (["sub", "dub"] as AnimeAudio[]).map(async (audio) => {
          const url = `${MEGAPLAY_ORIGIN}/stream/${show}/${match.number}/${audio}`;
          if (await hasEpisode(url)) sources[audio] = `${url}?autostart=true`;
        })
      );
    }

    res.setHeader("Cache-Control", "public, s-maxage=3600, stale-while-revalidate=86400");
    return res.status(200).json({ sources });
  } catch {
    return res.status(502).json({ error: "Anime source lookup failed" });
  }
}
