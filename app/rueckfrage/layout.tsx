import type { Metadata } from "next";
import Image from "next/image";

// Applicant-facing page: reached by the emailed link only, no login. Never
// indexed, never sends a Referer, never cached.
export const metadata: Metadata = {
  title: "Rückfrage | PowerPeople",
  description: "Antwort auf eine Rückfrage zu Ihrer Bewerbung.",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default function InformationRequestLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <div className="flex flex-1 flex-col bg-brand-bg-secondary">
      <header className="border-b border-brand-border bg-white">
        <div className="mx-auto flex w-full max-w-2xl items-center px-4 py-3 sm:px-6">
          <Image
            src="/powerpeople-logo.png"
            width={785}
            height={257}
            alt="PowerPeople"
            className="h-auto w-[132px] sm:w-[160px]"
            priority
          />
        </div>
      </header>
      <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-6 px-4 py-6 sm:px-6 sm:py-10">{children}</main>
    </div>
  );
}
