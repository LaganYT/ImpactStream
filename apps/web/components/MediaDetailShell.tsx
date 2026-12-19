import { useCallback, useEffect, useRef, useState } from "react";
import DirectVideoPlayer from "./DirectVideoPlayer";
import type {
  ResolveErrorResponse,
  ResolveMediaType,
  ResolveResponse,
} from "../utils/videoSources";

type MediaDetailShellProps = {
  title: string;
  mediaType: ResolveMediaType;
  tmdbId: string;
  season?: number;
  episode?: number;
  startAt?: number;
  onProgress?: (timestamp: number, duration: number) => void;
  onEnded?: () => void;
};

type ResolveStatus = "loading" | "ready" | "error";

export default function MediaDetailShell({
  title,
  mediaType,
  tmdbId,
  season,
  episode,
  startAt = 0,
  onProgress,
  onEnded,
}: MediaDetailShellProps) {
  const [status, setStatus] = useState<ResolveStatus>("loading");
  const [data, setData] = useState<ResolveResponse | null>(null);
  const [error, setError] = useState("");
  const [selectedUrl, setSelectedUrl] = useState<string | null>(null);
  const [resumeAt, setResumeAt] = useState(Math.max(0, Number(startAt) || 0));
  const [attempt, setAttempt] = useState(0);
  const currentTimeRef = useRef(0);

  useEffect(() => {
    if (!tmdbId) return;

    const controller = new AbortController();
    const params = new URLSearchParams({ mediaType, tmdbId });
    if (mediaType === "tv") {
      params.set("season", String(season || 1));
      params.set("episode", String(episode || 1));
    }

    setStatus("loading");
    setData(null);
    setError("");
    setSelectedUrl(null);
    currentTimeRef.current = 0;
    setResumeAt(Math.max(0, Number(startAt) || 0));

    fetch(`/api/resolve?${params.toString()}`, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    })
      .then(async (response) => {
        const payload = (await response.json().catch(() => null)) as
          | ResolveResponse
          | ResolveErrorResponse
          | null;

        if (!response.ok) {
          const message =
            payload && "error" in payload && payload.error
              ? payload.error
              : `Could not resolve a stream (HTTP ${response.status}).`;
          throw new Error(message);
        }

        if (
          !payload ||
          !("sources" in payload) ||
          !Array.isArray(payload.sources) ||
          payload.sources.length === 0
        ) {
          throw new Error("No playable sources were found for this title.");
        }

        return payload as ResolveResponse;
      })
      .then((resolved) => {
        if (controller.signal.aborted) return;
        setData(resolved);
        setSelectedUrl(resolved.sources[0].url);
        setStatus("ready");
      })
      .catch((resolveError) => {
        if (controller.signal.aborted) return;
        setError(
          resolveError instanceof Error
            ? resolveError.message
            : "Could not resolve a stream."
        );
        setStatus("error");
      });

    return () => controller.abort();
  }, [tmdbId, mediaType, season, episode, attempt, startAt]);

  const handleProgress = useCallback(
    (timestamp: number, duration: number) => {
      currentTimeRef.current = timestamp;
      onProgress?.(timestamp, duration);
    },
    [onProgress]
  );

  const selectedSource =
    data?.sources.find((source) => source.url === selectedUrl) ?? data?.sources[0] ?? null;

  if (status === "loading") {
    return (
      <div className="watch-screen">
        <div className="watch-state" role="status">
          <div className="loading-spinner" />
          <p>Finding the best stream...</p>
          <p className="loading-note">Resolving direct video sources</p>
        </div>
      </div>
    );
  }

  if (status === "error" || !data || !selectedSource) {
    return (
      <div className="watch-screen">
        <div className="watch-state" role="alert">
          <h2>Playback unavailable</h2>
          <p>{error || "No playable source was found for this title."}</p>
          <button
            className="retry-button"
            onClick={() => setAttempt((value) => value + 1)}
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  const selectSource = (nextUrl: string) => {
    if (nextUrl === selectedSource.url) return;
    const resumeFrom =
      currentTimeRef.current > 0 ? currentTimeRef.current : resumeAt;
    setResumeAt(resumeFrom);
    setSelectedUrl(nextUrl);
  };

  return (
    <div className="watch-screen direct-watch-screen">
      <DirectVideoPlayer
        key={`${selectedSource.url}:${resumeAt}`}
        source={selectedSource}
        title={title}
        startAt={resumeAt}
        onProgress={handleProgress}
        onEnded={onEnded}
      />

      {data.sources.length > 1 ? (
        <div className="source-picker">
          <label htmlFor="source-picker-select">Source</label>
          <select
            id="source-picker-select"
            value={selectedSource.url}
            onChange={(event) => selectSource(event.target.value)}
            aria-label="Playback source"
          >
            {data.sources.map((source) => (
              <option key={source.url} value={source.url}>
                {source.serverName} · {source.label}
              </option>
            ))}
          </select>
        </div>
      ) : null}
    </div>
  );
}
