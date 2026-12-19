import { useEffect, useRef, useState } from "react";
import videojs from "video.js";
import "video.js/dist/video-js.css";
import "@videojs/themes/dist/forest/index.css";
import type { DirectVideoSource } from "../utils/videoSources";

type DirectVideoPlayerProps = {
  source: DirectVideoSource;
  title?: string;
  startAt?: number;
  autoPlay?: boolean;
  onProgress?: (timestamp: number, duration: number) => void;
  onEnded?: () => void;
  onError?: (message: string) => void;
};

export default function DirectVideoPlayer({
  source,
  title,
  startAt = 0,
  autoPlay = true,
  onProgress,
  onEnded,
  onError,
}: DirectVideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const playerRef = useRef<any>(null);
  const pendingStartRef = useRef(Math.max(0, Number(startAt) || 0));
  const onProgressRef = useRef(onProgress);
  const onEndedRef = useRef(onEnded);
  const onErrorRef = useRef(onError);
  onProgressRef.current = onProgress;
  onEndedRef.current = onEnded;
  onErrorRef.current = onError;

  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState("");

  useEffect(() => {
    if (!videoRef.current) return;

    pendingStartRef.current = Math.max(0, Number(startAt) || 0);
    setErrorMessage("");
    setIsLoading(true);

    const player = videojs(
      videoRef.current,
      {
        controls: true,
        fill: true,
        responsive: true,
        autoplay: autoPlay,
        preload: "auto",
        playbackRates: [0.5, 1, 1.25, 1.5, 2],
        html5: {
          vhs: {
            overrideNative: true,
            enableLowInitialPlaylist: false,
          },
          hls: {
            overrideNative: true,
            smoothQualityChange: true,
          },
        },
        sources: [
          {
            src: source.proxiedUrl,
            type: source.protocol === "hls" ? "application/x-mpegURL" : "video/mp4",
          },
        ],
      },
      () => {
        playerRef.current = player;
        let lastReportAt = 0;

        const reportProgress = () => {
          const currentTime = Number(player.currentTime()) || 0;
          const rawDuration = Number(player.duration());
          const duration = Number.isFinite(rawDuration) ? Math.max(0, rawDuration) : 0;
          onProgressRef.current?.(currentTime, duration);
        };

        player.on("loadedmetadata", () => {
          const target = pendingStartRef.current;
          pendingStartRef.current = 0;
          if (target <= 0) return;
          const rawDuration = Number(player.duration());
          const duration = Number.isFinite(rawDuration) ? Math.max(0, rawDuration) : 0;
          const seekTo = duration > 0 ? Math.min(target, Math.max(0, duration - 1)) : target;
          if (seekTo > 0) {
            try {
              player.currentTime(seekTo);
            } catch {}
          }
        });

        player.on("loadeddata", () => setIsLoading(false));
        player.on("canplay", () => setIsLoading(false));
        player.on("playing", () => {
          setIsLoading(false);
          setErrorMessage("");
        });
        player.on("waiting", () => setIsLoading(true));

        player.on("timeupdate", () => {
          const now = Date.now();
          if (now - lastReportAt < 4000) return;
          lastReportAt = now;
          reportProgress();
        });

        player.on("pause", reportProgress);

        player.on("ended", () => {
          reportProgress();
          onEndedRef.current?.();
        });

        player.on("error", () => {
          const message =
            player.error()?.message || "The video stream could not be loaded.";
          try {
            pendingStartRef.current = Number(player.currentTime()) || pendingStartRef.current;
          } catch {}
          setIsLoading(false);
          setErrorMessage(message);
          onErrorRef.current?.(message);
        });

        const reportOnPageHide = () => reportProgress();
        window.addEventListener("pagehide", reportOnPageHide);
        player.on("dispose", () => {
          window.removeEventListener("pagehide", reportOnPageHide);
        });

        if (autoPlay) {
          const playPromise = player.play();
          if (playPromise && typeof playPromise.catch === "function") {
            playPromise.catch(() => {});
          }
        }
      }
    );

    return () => {
      try {
        const currentTime = Number(player.currentTime()) || 0;
        const rawDuration = Number(player.duration());
        const duration = Number.isFinite(rawDuration) ? Math.max(0, rawDuration) : 0;
        if (currentTime > 0) onProgressRef.current?.(currentTime, duration);
      } catch {}

      try {
        if (!player.isDisposed()) player.dispose();
      } catch {}
      playerRef.current = null;
    };
  }, [source.proxiedUrl, source.protocol, startAt, autoPlay]);

  const retry = () => {
    const player = playerRef.current;
    if (!player || player.isDisposed()) return;

    setErrorMessage("");
    setIsLoading(true);
    try {
      player.error(null);
    } catch {}
    player.src({
      src: source.proxiedUrl,
      type: source.protocol === "hls" ? "application/x-mpegURL" : "video/mp4",
    });
    player.load();
    if (autoPlay) {
      const playPromise = player.play();
      if (playPromise && typeof playPromise.catch === "function") {
        playPromise.catch(() => {});
      }
    }
  };

  return (
    <div className="videojs-container direct-video-player">
      <div data-vjs-player>
        <video
          ref={videoRef}
          className="video-js vjs-theme-forest vjs-big-play-centered"
          playsInline
          aria-label={title ? `Video player for ${title}` : "Video player"}
        />
      </div>

      {isLoading && !errorMessage ? (
        <div className="videojs-loading">
          <div className="loading-spinner" />
          <p>Loading stream...</p>
        </div>
      ) : null}

      {errorMessage ? (
        <div className="videojs-error" role="alert">
          <h3>Playback error</h3>
          <p>{errorMessage}</p>
          <div className="error-actions">
            <button onClick={retry} className="retry-button">
              Retry
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
