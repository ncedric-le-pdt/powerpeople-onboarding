"use client";

import Link from "next/link";
import { useCallback, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2 } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Questionnaire } from "@/components/belehrungen/questionnaire";
import { VideoPlayer } from "@/components/belehrungen/video-player";
import {
  getStageQuestionsAction,
  getVideoUrlsAction,
  gradeStageAction,
  recordVideoEventAction,
} from "@/app/belehrungen/actions";
import {
  PORTAL_PATHS,
  PORTAL_STAGE_LABELS,
  type PortalQuestion,
  type PortalStageContent,
  type QuestionFormat,
} from "@/lib/belehrungen/portal-types";

type TrainingStageProps = {
  content: PortalStageContent;
  /** The page that follows once this stage is passed. */
  nextHref: string;
  nextLabel: string;
};

/**
 * One training stage: the video first, and directly below it the
 * questionnaire. The questions are not in the page until the database has
 * recorded the end of playback: the stage payload carries none before that,
 * and the questions are then requested separately, which the database
 * refuses ('video_required') until the end is recorded. The server also
 * refuses a grading request before that point. The employee can revisit the
 * video while answering; wrong answers never require replaying.
 */
export function TrainingStage({ content, nextHref, nextLabel }: TrainingStageProps) {
  const router = useRouter();
  const { stage } = content;
  const [videoEnded, setVideoEnded] = useState(content.videoEnded);
  const [passed, setPassed] = useState(content.passed);
  const [questions, setQuestions] = useState<PortalQuestion[]>(content.questions);
  const [format, setFormat] = useState<QuestionFormat>(content.questionFormat);
  const [questionsFailed, setQuestionsFailed] = useState(false);
  const [playbackIncomplete, setPlaybackIncomplete] = useState(false);
  const startedRef = useRef(content.videoStarted);

  const sessionLost = useCallback(() => router.push(`${PORTAL_PATHS.invalid}?grund=sitzung`), [router]);

  const loadUrls = useCallback(() => getVideoUrlsAction(stage), [stage]);

  const loadQuestions = useCallback(async () => {
    setQuestionsFailed(false);
    const result = await getStageQuestionsAction(stage);
    if (!result.ok) {
      if (result.reason === "session") sessionLost();
      setQuestionsFailed(true);
      return;
    }
    setQuestions(result.data.questions);
    setFormat(result.data.questionFormat);
  }, [stage, sessionLost]);

  const report = useCallback(
    async (event: "started" | "position" | "ended", position?: number) => {
      const result = await recordVideoEventAction(stage, event, position);
      if (!result.ok && result.reason === "session") sessionLost();
      if (event === "ended") setPlaybackIncomplete(!result.ok && result.reason === "playback_incomplete");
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
          onStarted={(positionSeconds) => {
            if (!startedRef.current) {
              startedRef.current = true;
              void report("started", positionSeconds);
            }
          }}
          onPosition={(seconds) => void report("position", seconds)}
          onEnded={(positionSeconds) => {
            // The server needs a recorded start before it accepts the end, and
            // accepts the end only after substantially complete playback.
            void (async () => {
              if (!startedRef.current) {
                startedRef.current = true;
                await report("started", 0);
              }
              if (await report("ended", positionSeconds)) {
                setVideoEnded(true);
                await loadQuestions();
              }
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
            "Die Fragen erscheinen, sobald das Video einmal vollständig angesehen wurde."
          )}
        </p>
        {playbackIncomplete && !videoEnded && (
          <p role="alert" className="text-sm font-semibold text-red-800">
            Das Video wurde noch nicht vollständig angesehen. Vorspulen zählt nicht. Bitte sieh das Video bis zum Ende an;
            du kannst zurückspulen und jederzeit pausieren.
          </p>
        )}
      </Card>

      {videoEnded && !content.passed && (
        <Card className="flex flex-col gap-4">
          <h2 className="text-lg font-bold text-brand-charcoal">2. Fragen beantworten</h2>
          {questions.length > 0 ? (
            <Questionnaire
              questions={questions}
              format={format}
              grade={(answers) => gradeStageAction(stage, answers)}
              onResult={(result) => {
                if (result.passed) setPassed(true);
              }}
              onSessionLost={sessionLost}
            />
          ) : questionsFailed ? (
            <div className="flex flex-col gap-3">
              <p role="alert" className="text-sm font-semibold text-red-800">
                Die Fragen konnten nicht geladen werden.
              </p>
              <button
                type="button"
                onClick={() => void loadQuestions()}
                className="inline-flex w-full items-center justify-center rounded-lg border-2 border-brand-pink px-6 py-3 font-semibold text-brand-pink sm:w-auto sm:self-start"
              >
                Fragen erneut laden
              </button>
            </div>
          ) : (
            <p className="text-sm text-brand-muted">Die Fragen werden geladen …</p>
          )}
        </Card>
      )}
      {passed && (
        <Card className="flex flex-col gap-3 border-2 border-green-600 bg-green-50">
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
        </Card>
      )}
    </div>
  );
}
