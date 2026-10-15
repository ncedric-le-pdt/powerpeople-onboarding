"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ActionResult } from "@/lib/belehrungen/portal-types";
import type { VideoUrls } from "@/lib/belehrungen/portal-service";

type VideoPlayerProps = {
  title: string;
  lastPositionSeconds: number;
  loadUrls: () => Promise<ActionResult<VideoUrls>>;
  onStarted: () => void;
  onPosition: (seconds: number) => void;
  onEnded: () => void;
  onSessionLost?: () => void;
};

const POSITION_INTERVAL_MS = 15_000;

/**
 * Plain HTML5 player. Pausing, seeking in both directions, replaying and
 * revisiting are all allowed. The component only reports three facts to
 * the server: playback started, the current position (for resuming), and
 * that the end was reached. Reaching the end is a playback event, not
 * proof that anyone watched.
 *
 * The signed URL is requested on mount and again if the browser reports a
 * media error (e.g. the 1-hour URL expired during a long session).
 */
export function VideoPlayer({
  title,
  lastPositionSeconds,
  loadUrls,
  onStarted,
  onPosition,
  onEnded,
  onSessionLost,
}: VideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const lastReportRef = useRef(0);
  const resumeAtRef = useRef(lastPositionSeconds);
  const retriesRef = useRef(0);
  const [urls, setUrls] = useState<VideoUrls | null>(null);
  const [error, setError] = useState<string | null>(null);

  const fetchUrls = useCallback(async () => {
    const result = await loadUrls();
    if (!result.ok) {
      if (result.reason === "session") onSessionLost?.();
      setError("Das Video kann gerade nicht geladen werden. Bitte lade die Seite neu.");
      return;
    }
    setError(null);
    setUrls(result.data);
  }, [loadUrls, onSessionLost]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial fetch of the signed URL
    void fetchUrls();
  }, [fetchUrls]);

  return (
    <div className="flex flex-col gap-2">
      {error && (
        <p role="alert" className="text-sm font-semibold text-red-800">
          {error}
        </p>
      )}
      {urls && (
        <video
          ref={videoRef}
          key={urls.videoUrl}
          src={urls.videoUrl}
          className="aspect-video w-full rounded-lg bg-black"
          controls
          playsInline
          preload="metadata"
          aria-label={title}
          crossOrigin={urls.subtitleUrl ? "anonymous" : undefined}
          onLoadedMetadata={(event) => {
            const video = event.currentTarget;
            if (resumeAtRef.current > 0 && resumeAtRef.current < video.duration - 1) {
              video.currentTime = resumeAtRef.current;
            }
          }}
          onPlay={() => onStarted()}
          onTimeUpdate={(event) => {
            const now = Date.now();
            if (now - lastReportRef.current >= POSITION_INTERVAL_MS) {
              lastReportRef.current = now;
              resumeAtRef.current = event.currentTarget.currentTime;
              onPosition(event.currentTarget.currentTime);
            }
          }}
          onPause={(event) => {
            if (!event.currentTarget.ended) {
              resumeAtRef.current = event.currentTarget.currentTime;
              onPosition(event.currentTarget.currentTime);
            }
          }}
          onEnded={() => {
            resumeAtRef.current = 0;
            onEnded();
          }}
          onError={() => {
            // One refresh covers an expired signed URL; beyond that, stop retrying.
            if (retriesRef.current < 2) {
              retriesRef.current += 1;
              void fetchUrls();
            } else {
              setError("Das Video kann gerade nicht abgespielt werden. Bitte lade die Seite neu.");
            }
          }}
        >
          {urls.subtitleUrl && <track kind="subtitles" srcLang="de" label="Deutsch" src={urls.subtitleUrl} default />}
        </video>
      )}
      {!urls && !error && <div className="aspect-video w-full animate-pulse rounded-lg bg-brand-border" aria-hidden="true" />}
    </div>
  );
}
