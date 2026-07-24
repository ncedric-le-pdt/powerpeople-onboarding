import Link from "next/link";
import { ShieldCheck, Save, RefreshCw } from "lucide-react";
import { Card } from "@/components/ui/card";

const features = [
  {
    icon: ShieldCheck,
    title: "Secure Data Handling",
    description:
      "Your information is handled securely and protected throughout the onboarding process.",
  },
  {
    icon: Save,
    title: "Automatic Progress Saving",
    description:
      "Every step you complete is saved automatically, so nothing is ever lost.",
  },
  {
    icon: RefreshCw,
    title: "Continue Anytime",
    description:
      "Pause whenever you need to and pick up right where you left off.",
  },
];

export default function HomePage() {
  return (
    <>
      <main className="flex flex-1 flex-col items-center bg-gray-50 px-4">
        <section className="flex w-full max-w-3xl flex-col items-center py-20 text-center sm:py-28">
          <h1 className="text-5xl font-bold tracking-tight text-blue-700 sm:text-6xl">
            PowerPeople
          </h1>
          <p className="mt-4 text-xl font-medium text-gray-700">
            Employee Onboarding Portal
          </p>
          <p className="mt-6 max-w-xl text-base text-gray-600">
            Onboarding is secure and can be resumed at any time, so you can
            complete it at your own pace without losing your progress.
          </p>
          <Link
            href="/start"
            className="mt-10 inline-flex items-center justify-center rounded-lg bg-blue-600 px-6 py-3 font-semibold text-white transition hover:bg-blue-700"
          >
            Start Onboarding
          </Link>
        </section>

        <section className="grid w-full max-w-5xl grid-cols-1 gap-6 pb-24 sm:grid-cols-3">
          {features.map(({ icon: Icon, title, description }) => (
            <Card key={title} className="flex flex-col items-start gap-3">
              <span className="rounded-lg bg-blue-50 p-2.5 text-blue-600">
                <Icon className="size-6" aria-hidden />
              </span>
              <h2 className="text-lg font-semibold text-gray-900">{title}</h2>
              <p className="text-sm text-gray-600">{description}</p>
            </Card>
          ))}
        </section>
      </main>

      <footer className="border-t border-gray-200 bg-white px-4 py-6 text-center text-sm text-gray-500">
        © {new Date().getFullYear()} PowerPeople. All rights reserved.
      </footer>
    </>
  );
}
