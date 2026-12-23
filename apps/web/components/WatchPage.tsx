import { useRouter } from "next/router";
import { useEffect, useMemo, useRef, useState } from "react";
import { FaArrowLeft, FaListUl, FaPlay, FaRedo, FaStepForward, FaTimes } from "react-icons/fa";
import EpisodeList, { EpisodeInfo } from "./EpisodeList";
import MediaDetailShell from "./MediaDetailShell";
import { useAnimeSources, useMegaPlayBridge } from "../hooks/useMegaPlay";
import { EpisodeRef, useMediaPlayback } from "../hooks/useMediaPlayback";
import type { AnimeAudio } from "../utils/megaplay";
import type { ContinueMediaType } from "../utils/continueWatching";
import { tmdbFetch } from "../utils/tmdbClient";

const AUTO_NEXT_KEY = "playback:autoNext";
const ANIME_AUDIO_KEY = "playback:animeAudio";
const UP_NEXT_SECONDS = 10;
// Below this, starting over is no different from resuming.
const MIN_RESUME_PROMPT_SECONDS = 30;

const firstQueryValue = (value: string | string[] | undefined) =>
  Array.isArray(value) ? value[0] : value;

const toPositiveNumber = (value: string | undefined) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};

function formatTimestamp(totalSeconds: number) {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = Math.floor(totalSeconds % 60);
  const paddedSeconds = String(seconds).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${paddedSeconds}`
    : `${minutes}:${paddedSeconds}`;
}

const episodeLabel = ({ season, episode }: EpisodeRef) => `S${season} E${episode}`;

export default function WatchPage({ mediaType }: { mediaType: ContinueMediaType }) {
  const router = useRouter();
  const tmdbId = firstQueryValue(router.query.id);

  // Remount per title so playback state never leaks between shows.
  return <WatchView key={`${mediaType}:${tmdbId}`} mediaType={mediaType} tmdbId={tmdbId} />;
}

function WatchView({ mediaType, tmdbId }: { mediaType: ContinueMediaType; tmdbId?: string }) {
  const router = useRouter();
  const playback = useMediaPlayback({
    tmdbId,
    mediaType,
    initialSeason: toPositiveNumber(firstQueryValue(router.query.season)),
    initialEpisode: toPositiveNumber(firstQueryValue(router.query.episode)),
  });

  const [resumeChoice, setResumeChoice] = useState<"pending" | "resume" | "restart">("pending");
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [autoNext, setAutoNext] = useState(true);
  const autoNextRef = useRef(autoNext);
  autoNextRef.current = autoNext;

  useEffect(() => {
    setAutoNext(window.localStorage.getItem(AUTO_NEXT_KEY) !== "false");
  }, []);

  const toggleAutoNext = () => {
    const nextValue = !autoNext;
    setAutoNext(nextValue);
    window.localStorage.setItem(AUTO_NEXT_KEY, String(nextValue));
  };

  const isAnime = mediaType.startsWith("anime:");
  const [audio, setAudio] = useState<AnimeAudio>("sub");
  const [useVidy, setUseVidy] = useState(false);
  // Position carried across a source switch, so it doesn't restart the episode.
  const [switched, setSwitched] = useState<{ episode: string; seconds: number } | null>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (window.localStorage.getItem(ANIME_AUDIO_KEY) === "dub") setAudio("dub");
  }, []);

  const { loaded } = playback;
  const priorEpisodes = (playback.details?.seasons || [])
    .filter((season) => season.season_number > 0 && season.season_number < loaded.season)
    .reduce((total, season) => total + (season.episode_count || 0), 0);
  const sources = useAnimeSources(
    isAnime && playback.isReady && tmdbId && playback.details
      ? new URLSearchParams({
          type: playback.isEpisodic ? "tv" : "movie",
          id: tmdbId,
          season: String(loaded.season),
          episode: String(loaded.episode),
          priorEpisodes: String(priorEpisodes),
        }).toString()
      : null
  );
  const playingAudio: AnimeAudio | null = sources?.[audio]
    ? audio
    : sources?.sub
      ? "sub"
      : sources?.dub
        ? "dub"
        : null;
  const megaPlayUrl = !useVidy && playingAudio ? sources![playingAudio]! : null;

  const goBack = () => {
    if (window.history.length > 1) router.back();
    else router.push("/");
  };

  const playEpisode = (ref: EpisodeRef) => {
    // Choosing an episode is an explicit choice, so skip the resume prompt.
    setResumeChoice("resume");
    setIsDrawerOpen(false);
    setSwitched(null);
    setUseVidy(false);
    playback.selectEpisode(ref);
  };

  const episodeKey = `${loaded.season}:${loaded.episode}`;
  const switchedAt = switched?.episode === episodeKey ? switched.seconds : null;
  const startAt = switchedAt ?? (resumeChoice === "restart" ? 0 : playback.resumeSeconds);
  const { buildEmbedUrl } = playback;
  // Only rebuilt when a new episode loads; toggling autoplay mid-episode takes
  // effect from the next episode instead of reloading the player.
  const embedUrl = useMemo(
    () => buildEmbedUrl(startAt, autoNextRef.current),
    [buildEmbedUrl, startAt]
  );

  useMegaPlayBridge({
    frameRef,
    fullscreenRef: stageRef,
    embedUrl: resumeChoice === "pending" && playback.resumeSeconds >= MIN_RESUME_PROMPT_SECONDS
      ? null
      : megaPlayUrl,
    // MegaPlay keeps its own resume point, so starting over has to seek to 0.
    startAt: startAt > 0 || resumeChoice === "restart" ? startAt : null,
    onTime: playback.saveTime,
    onEnded: playback.markEnded,
    onError: () => switchSource(true),
  });

  const switchSource = (vidy: boolean, nextAudio = audio) => {
    const seconds = playback.readPosition();
    const ref = playback.current;
    setSwitched({ episode: `${ref.season}:${ref.episode}`, seconds });
    setResumeChoice("resume");
    playback.selectEpisode(ref);
    setUseVidy(vidy);
    setAudio(nextAudio);
  };

  const chooseAudio = (nextAudio: AnimeAudio) => {
    window.localStorage.setItem(ANIME_AUDIO_KEY, nextAudio);
    switchSource(false, nextAudio);
  };

  if (!playback.isReady) return <div className="loading">Loading...</div>;

  const needsResumePrompt =
    resumeChoice === "pending" && playback.resumeSeconds >= MIN_RESUME_PROMPT_SECONDS;
  const episodeName = playback.currentEpisodeInfo?.name;

  return (
    <div className="watch-layout">
      <header className="watch-bar">
        <button className="watch-bar-button" onClick={goBack} aria-label="Go back">
          <FaArrowLeft />
        </button>
        <div className="watch-bar-title">
          <h1>{playback.title}</h1>
          {playback.isEpisodic ? (
            <p>
              {episodeLabel(playback.current)}
              {episodeName ? ` · ${episodeName}` : ""}
            </p>
          ) : null}
        </div>
        {playingAudio ? (
          <div className="watch-sources" role="group" aria-label="Audio and player">
            {(["sub", "dub"] as const).map((option) => (
              <button
                key={option}
                className="watch-bar-button"
                onClick={() => chooseAudio(option)}
                disabled={!sources?.[option]}
                aria-pressed={!useVidy && playingAudio === option}
              >
                {option === "sub" ? "Sub" : "Dub"}
              </button>
            ))}
            <button
              className="watch-bar-button"
              onClick={() => switchSource(true)}
              aria-pressed={useVidy}
              title="Backup player"
            >
              Vidy
            </button>
          </div>
        ) : null}
        {playback.isEpisodic ? (
          <div className="watch-bar-actions">
            <label className="watch-autonext">
              <input type="checkbox" checked={autoNext} onChange={toggleAutoNext} />
              Autoplay next
            </label>
            <button
              className="watch-bar-button with-label"
              onClick={() => setIsDrawerOpen((open) => !open)}
              aria-expanded={isDrawerOpen}
            >
              <FaListUl /> Episodes
            </button>
            {playback.nextEpisode ? (
              <button
                className="watch-bar-button with-label"
                onClick={() => playEpisode(playback.nextEpisode!)}
                title={`Play ${episodeLabel(playback.nextEpisode)}`}
              >
                <FaStepForward /> Next
              </button>
            ) : null}
          </div>
        ) : null}
      </header>

      <div className="watch-stage" ref={stageRef}>
        {needsResumePrompt ? (
          <div className="resume-prompt" role="dialog" aria-label="Resume playback">
            <h2>Welcome back</h2>
            <p>
              {playback.isEpisodic ? `${episodeLabel(playback.loaded)} · ` : ""}
              You stopped at {formatTimestamp(playback.resumeSeconds)}.
            </p>
            <div className="resume-actions">
              <button className="btn-play" onClick={() => setResumeChoice("resume")} autoFocus>
                <FaPlay /> Resume from {formatTimestamp(playback.resumeSeconds)}
              </button>
              <button className="btn-more-info" onClick={() => setResumeChoice("restart")}>
                <FaRedo /> Start over
              </button>
            </div>
          </div>
        ) : isAnime && !sources ? (
          <div className="loading">Loading...</div>
        ) : (
          // Keyed for anime so switching doesn't add iframe history entries.
          <MediaDetailShell
            key={isAnime ? megaPlayUrl || embedUrl : undefined}
            frameRef={frameRef}
            title={playback.title}
            embedUrl={megaPlayUrl || embedUrl}
          />
        )}

        {playback.showUpNext && playback.nextEpisode ? (
          <UpNextCard
            next={playback.nextEpisode}
            autoNext={autoNext}
            onPlay={() => playEpisode(playback.nextEpisode!)}
            onDismiss={playback.dismissUpNext}
          />
        ) : null}

        {isDrawerOpen && tmdbId ? (
          <EpisodeDrawer
            tmdbId={tmdbId}
            seasons={playback.seasonNumbers}
            current={playback.current}
            progress={playback.progressPercent}
            onSelect={playEpisode}
            onClose={() => setIsDrawerOpen(false)}
          />
        ) : null}
      </div>
    </div>
  );
}

function UpNextCard({
  next,
  autoNext,
  onPlay,
  onDismiss,
}: {
  next: EpisodeRef;
  autoNext: boolean;
  onPlay: () => void;
  onDismiss: () => void;
}) {
  const [secondsLeft, setSecondsLeft] = useState(UP_NEXT_SECONDS);
  const onPlayRef = useRef(onPlay);
  onPlayRef.current = onPlay;

  useEffect(() => {
    if (!autoNext) return;
    if (secondsLeft <= 0) {
      onPlayRef.current();
      return;
    }
    const timeout = window.setTimeout(() => setSecondsLeft((value) => value - 1), 1000);
    return () => window.clearTimeout(timeout);
  }, [autoNext, secondsLeft]);

  return (
    <div className="up-next-card" role="status">
      <span className="up-next-kicker">Up next</span>
      <strong>{episodeLabel(next)}</strong>
      <div className="up-next-actions">
        <button className="btn-play" onClick={onPlay}>
          <FaPlay /> {autoNext ? `Play in ${secondsLeft}s` : "Play now"}
        </button>
        <button className="btn-more-info" onClick={onDismiss} aria-label="Dismiss up next">
          <FaTimes />
        </button>
      </div>
    </div>
  );
}

function EpisodeDrawer({
  tmdbId,
  seasons,
  current,
  progress,
  onSelect,
  onClose,
}: {
  tmdbId: string;
  seasons: number[];
  current: EpisodeRef;
  progress: number;
  onSelect: (ref: EpisodeRef) => void;
  onClose: () => void;
}) {
  const [season, setSeason] = useState(current.season);
  const [episodes, setEpisodes] = useState<EpisodeInfo[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    setEpisodes(null);
    tmdbFetch<{ episodes?: EpisodeInfo[] }>(`tv/${tmdbId}/season/${season}`)
      .then((data) => {
        if (!cancelled) setEpisodes(Array.isArray(data.episodes) ? data.episodes : []);
      })
      .catch(() => {
        if (!cancelled) setEpisodes([]);
      });
    return () => {
      cancelled = true;
    };
  }, [tmdbId, season]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  return (
    <aside className="episode-drawer" aria-label="Episodes">
      <button className="tm-close" onClick={onClose} aria-label="Close episodes">
        <FaTimes />
      </button>
      {episodes === null ? (
        <div className="tm-loading">Loading</div>
      ) : (
        <EpisodeList
          episodes={episodes}
          seasons={seasons}
          season={season}
          activeEpisode={season === current.season ? current.episode : undefined}
          activeProgress={progress}
          onSeasonChange={setSeason}
          onEpisodeSelect={(episode) => onSelect({ season, episode })}
        />
      )}
    </aside>
  );
}
