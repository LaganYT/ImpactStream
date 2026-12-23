import type { Ref } from "react";

type MediaDetailShellProps = {
  embedUrl: string;
  title?: string;
  frameRef?: Ref<HTMLIFrameElement>;
};

export default function MediaDetailShell({ embedUrl, title, frameRef }: MediaDetailShellProps) {
  return (
    <div className="watch-screen">
      <iframe
        ref={frameRef}
        src={embedUrl}
        title={title}
        allowFullScreen
        allow="encrypted-media; autoplay *; fullscreen *; picture-in-picture"
        className="watch-frame"
      />
    </div>
  );
}
