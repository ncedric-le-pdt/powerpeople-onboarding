import type { Metadata } from "next";
import Image from "next/image";
import { Card } from "@/components/ui/card";
import { StartModeSwitcher } from "@/components/start-mode-switcher";
import powerPeopleLogo from "@/public/powerpeople-logo.png";

export const metadata: Metadata = {
  title: "Onboarding starten | PowerPeople",
  description:
    "Geben Sie Ihre Kontaktdaten ein, um mit dem Onboarding zu beginnen.",
};

export default function StartPage() {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-6 bg-brand-bg-secondary px-4 py-10 sm:gap-8 sm:px-6 sm:py-16 lg:px-8">
      <Image
        src={powerPeopleLogo}
        alt="PowerPeople"
        className="h-auto w-[240px] sm:w-[276px]"
      />

      <Card className="w-full max-w-md">
        <StartModeSwitcher />
      </Card>
    </main>
  );
}
