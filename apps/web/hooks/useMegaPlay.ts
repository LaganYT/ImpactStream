import { RefObject, useEffect, useRef, useState } from "react";
import { AnimeSources, MEGAPLAY_ORIGIN } from "../utils/megaplay";
import { parseVidyMessageData } from "../utils/vidy";

/** Looks up MegaPlay embeds for an episode; null while the lookup is running. */
export function useAnimeSources(query: string | null) {
  const [result, setResult] = useState<{ query: string; sources: AnimeSources } | null>(null);

  useEffect(() => {
    if (!query) return;

    let cancelled = false;
    fetch(`/api/anime-source?${query}`)
      .then((response) => (response.ok ? response.json() : Promise.reject()))
      .then((data: { sources: AnimeSources }) => {
        if (!cancelled) setResult({ query, sources: data.sources });
      })
      .catch(() => {
        if (!cancelled) setResult({ query, sources: {} });
      });

    return () => {
      cancelled = true;
    };
  }, [query]);

  return result && result.query === query ? result.sources : null;
}

type MegaPlayBridgeOptions = {
  frameRef: RefObject<HTMLIFrameElement | null>;
  fullscreenRef: RefObject<HTMLElement | null>;
  embedUrl: string | null;
  /** Where to resume; 0 forces the beginning, null leaves the player alone. */
  startAt: number | null;
  onTime: (time: number, duration: number) => void;
  onEnded: () => void;
  onError: () => void;
};

const MAX_SEEK_ATTEMPTS = 5;
const SEEK_RETRY_MS = 1000;
// MegaPlay applies its own remembered position once the video starts, which can
// undo an earlier seek. A resume only counts after it has held this long.
const RESUME_SETTLE_MS = 3000;

export function useMegaPlayBridge(options: MegaPlayBridgeOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const { embedUrl } = options;

  useEffect(() => {
    if (!embedUrl) return;

    let seekAttempts = 0;
    let lastSeekAt = 0;
    let onTargetSince = 0;
    let hasResumed = false;

    const post = (message: object) =>
      optionsRef.current.frameRef.current?.contentWindow?.postMessage(
        JSON.stringify(message),
        MEGAPLAY_ORIGIN
      );

    const seek = () => {
      const { startAt } = optionsRef.current;
      if (startAt === null) return;
      seekAttempts += 1;
      lastSeekAt = Date.now();
      post({ cmd: "SEEK", value: startAt });
    };

    const sendFullscreenState = () =>
      post({ megaFullscreenState: Boolean(document.fullscreenElement) });

    const handleMessage = (event: MessageEvent) => {
      const { frameRef, fullscreenRef, startAt, onTime, onEnded, onError } = optionsRef.current;
      if (event.origin !== MEGAPLAY_ORIGIN) return;
      if (event.source !== frameRef.current?.contentWindow) return;

      const message = parseVidyMessageData(event.data) as {
        event?: string;
        time?: number;
        duration?: number;
        megaCommand?: string;
      } | null;
      if (!message) return;

      // Outside Apple browsers the player asks the page to handle fullscreen.
      if (message.megaCommand) {
        const wantsFullscreen =
          message.megaCommand === "enterFullscreen" ||
          (message.megaCommand === "toggleFullscreen" && !document.fullscreenElement);
        if (message.megaCommand === "getFullscreenState") sendFullscreenState();
        else if (wantsFullscreen) fullscreenRef.current?.requestFullscreen().catch(() => {});
        else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
        return;
      }

      if (message.event === "PLAYER_READY") {
        seek();
      } else if (message.event === "time") {
        const time = Number(message.time);
        const duration = Number(message.duration);
        if (!Number.isFinite(time) || !(duration > 0)) return;

        // Don't overwrite the saved position until the resume seek has landed.
        if (!hasResumed && startAt !== null) {
          const now = Date.now();
          if (Math.abs(time - startAt) < 20) {
            onTargetSince ||= now;
            if (now - onTargetSince < RESUME_SETTLE_MS) return;
          } else if (seekAttempts < MAX_SEEK_ATTEMPTS) {
            onTargetSince = 0;
            if (now - lastSeekAt >= SEEK_RETRY_MS) seek();
            return;
          }
        }
        hasResumed = true;
        onTime(time, duration);
      } else if (message.event === "complete") {
        onEnded();
      } else if (message.event === "error") {
        onError();
      }
    };

    window.addEventListener("message", handleMessage);
    document.addEventListener("fullscreenchange", sendFullscreenState);
    return () => {
      window.removeEventListener("message", handleMessage);
      document.removeEventListener("fullscreenchange", sendFullscreenState);
    };
  }, [embedUrl]);
}
