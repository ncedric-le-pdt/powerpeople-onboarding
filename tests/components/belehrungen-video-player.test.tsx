// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { VideoPlayer } from "@/components/belehrungen/video-player";

const URLS = { ok: true as const, data: { videoUrl: "https://files.example.invalid/v.mp4?token=1", subtitleUrl: null } };

function setup(overrides: Partial<React.ComponentProps<typeof VideoPlayer>> = {}) {
  const props = {
    title: "Sicherheitsbelehrung",
    lastPositionSeconds: 0,
    loadUrls: vi.fn().mockResolvedValue(URLS),
    onStarted: vi.fn(),
    onPosition: vi.fn(),
    onEnded: vi.fn(),
    ...overrides,
  };
  const view = render(<VideoPlayer {...props} />);
  return { props, ...view };
}

const video = () => screen.findByLabelText("Sicherheitsbelehrung") as Promise<HTMLVideoElement>;

describe("VideoPlayer", () => {
  test("uses the native controls, so pausing, seeking both ways and replaying are all possible", async () => {
    setup();
    const el = await video();
    expect(el).toHaveAttribute("controls");
    expect(el).toHaveAttribute("playsinline");
    expect(el.getAttribute("src") ?? el.src).toContain("v.mp4");
    expect(el).not.toHaveAttribute("disablepictureinpicture");
  });

  test("reports start, pause position and end", async () => {
    const { props } = setup();
    const el = await video();
    Object.defineProperty(el, "currentTime", { value: 42, writable: true });
    fireEvent.play(el);
    fireEvent.pause(el);
    fireEvent.ended(el);
    expect(props.onStarted).toHaveBeenCalledTimes(1);
    expect(props.onStarted).toHaveBeenCalledWith(42);
    expect(props.onPosition).toHaveBeenCalledWith(42);
    expect(props.onEnded).toHaveBeenCalledTimes(1);
    expect(props.onEnded).toHaveBeenCalledWith(42); // the position the end was reached at, for the server's check
  });

  test("a seek is reported at once with the new position (the server decides whether it earns credit)", async () => {
    const { props } = setup();
    const el = await video();
    Object.defineProperty(el, "currentTime", { value: 500, writable: true });
    fireEvent.seeked(el);
    expect(props.onPosition).toHaveBeenCalledWith(500);
    expect(props.onEnded).not.toHaveBeenCalled();
  });

  test("while playing, the position is reported about every five seconds, not more often", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { props } = setup();
      const el = await video();
      Object.defineProperty(el, "currentTime", { value: 10, writable: true });
      vi.setSystemTime(new Date("2026-11-19T10:00:00Z"));
      fireEvent.timeUpdate(el);
      fireEvent.timeUpdate(el);
      expect(props.onPosition).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date("2026-11-19T10:00:03Z"));
      fireEvent.timeUpdate(el);
      expect(props.onPosition).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date("2026-11-19T10:00:06Z"));
      fireEvent.timeUpdate(el);
      expect(props.onPosition).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("adds the German subtitle track only when the version has one", async () => {
    setup({ loadUrls: vi.fn().mockResolvedValue({ ok: true, data: { videoUrl: "https://x.invalid/v.mp4", subtitleUrl: "https://x.invalid/s.vtt" } }) });
    const el = await video();
    const track = el.querySelector("track")!;
    expect(track).toHaveAttribute("srclang", "de");
    expect(track).toHaveAttribute("kind", "subtitles");
  });

  test("a failed authorization shows a message and reports a lost session", async () => {
    const onSessionLost = vi.fn();
    setup({ loadUrls: vi.fn().mockResolvedValue({ ok: false, reason: "session" }), onSessionLost });
    expect(await screen.findByRole("alert")).toHaveTextContent(/nicht geladen werden/);
    expect(onSessionLost).toHaveBeenCalled();
  });

  test("a media error refreshes the signed URL at most twice", async () => {
    const loadUrls = vi.fn().mockResolvedValue(URLS);
    setup({ loadUrls });
    const el = await video();
    for (let i = 0; i < 4; i++) await act(async () => { fireEvent.error(el); });
    await waitFor(() => expect(loadUrls).toHaveBeenCalledTimes(3)); // initial + 2 refreshes
    expect(await screen.findByRole("alert")).toHaveTextContent(/nicht abgespielt werden/);
  });
});
