"use client";

import Link from "next/link";
import { useCallback, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2 } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Questionnaire } from "@/components/belehrungen/questionnaire";
import { VideoPlayer } from "@/components/belehrungen/video-player";
import {
  getVideoUrlsAction,
  gradeStageAction,
  recordVideoEventAction,
} from "@/app/belehrungen/actions";
import { PORTAL_PATHS, PORTAL_STAGE_LABELS, type PortalStageContent } from "@/lib/belehrungen/portal-types";

type TrainingStageProps = {
  content: PortalStageContent;
  /** The page that follows once this stage is passed. */
  nextHref: string;
  nextLabel: string;
};

/**
 * One training stage: the video and its five-question questionnaire on the
 * same page, so the employee can revisit the video while answering. The
 * questionnaire can only be submitted after playback has reached the end
 * once (the server enforces this). Wrong answers never require replaying.
 */
export function TrainingStage({ content, nextHref, nextLabel }: TrainingStageProps) {
  const router = useRouter();
  const { stage } = content;
  const [videoEnded, setVideoEnded] = useState(content.videoEnded);
  const [passed, setPassed] = useState(content.passed);
  const startedRef = useRef(content.videoStarted);

  const sessionLost = useCallback(() => router.push(`${PORTAL_PATHS.invalid}?grund=sitzung`), [router]);

  const loadUrls = useCallback(() => getVideoUrlsAction(stage), [stage]);

  const report = useCallback(
    async (event: "started" | "position" | "ended", position?: number) => {
      const result = await recordVideoEventAction(stage, event, position);
      if (!result.ok && result.reason === "session") sessionLost();
      return result.ok;
    },
    [stage, sessionLost],
  );

  return (
    <div className="flex flex-col gap-6">
      <Card className="flex flex-col gap-4">
        <h2 className="text-lg font-bold text-brand-charcoal">1. Video ansehen</h2>
        <VideoPlayer
          title={PORTAL_STAGE_LABELS[stage]}
          lastPositionSeconds={content.lastPositionSeconds}
          loadUrls={loadUrls}
          onSessionLost={sessionLost}
          onStarted={() => {
            if (!startedRef.current) {
              startedRef.current = true;
              void report("started");
            }
          }}
          onPosition={(seconds) => void report("position", seconds)}
          onEnded={() => {
            // The server needs a recorded start before it accepts the end.
            void (async () => {
              if (!startedRef.current) {
                startedRef.current = true;
                await report("started");
              }
              if (await report("ended")) setVideoEnded(true);
            })();
          }}
        />
        <p className="text-sm text-brand-muted">
          Du kannst das Video pausieren, vor- und zurückspulen und jederzeit erneut abspielen – auch während du die
          Fragen beantwortest.
        </p>
        <p role="status" className="flex items-center gap-2 text-sm font-semibold text-brand-charcoal">
          {videoEnded ? (
            <>
              <CheckCircle2 aria-hidden="true" className="h-4 w-4 text-green-700" />
              Das Video wurde bis zum Ende abgespielt.
            </>
          ) : (
            "Das Video muss einmal bis zum Ende abgespielt werden, bevor du die Fragen absendest."
          )}
        </p>
      </Card>

      <Card className="flex flex-col gap-4">
        <h2 className="text-lg font-bold text-brand-charcoal">2. Fragen beantworten</h2>
        <Questionnaire
          questions={content.questions}
          videoRequired={!videoEnded}
          grade={(answers) => gradeStageAction(stage, answers)}
          onResult={(result) => {
            if (result.passed) setPassed(true);
          }}
          onSessionLost={sessionLost}
        />
        {passed && (
          <div className="flex flex-col gap-3 rounded-lg border-2 border-green-600 bg-green-50 p-4">
            <p className="font-semibold text-green-900">
              {PORTAL_STAGE_LABELS[stage]} bestanden. Dein Fortschritt ist gespeichert.
            </p>
            <Link
              href={nextHref}
              prefetch={false}
              className="inline-flex w-full items-center justify-center rounded-lg bg-brand-pink px-6 py-3 font-semibold text-white outline-none transition hover:bg-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2 sm:w-auto sm:self-start"
            >
              {nextLabel}
            </Link>
          </div>
        )}
      </Card>
    </div>
  );
}
