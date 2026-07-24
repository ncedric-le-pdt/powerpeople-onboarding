import type { Metadata } from "next";
import { Card } from "@/components/ui/card";
import { StartForm } from "@/components/start-form";

export const metadata: Metadata = {
  title: "Start Onboarding | PowerPeople",
  description: "Enter your email and phone number to begin onboarding.",
};

export default function StartPage() {
  return (
    <main className="flex flex-1 items-center justify-center bg-gray-50 px-4 py-16">
      <Card className="w-full max-w-md">
        <div className="mb-6 text-center">
          <h1 className="text-2xl font-bold text-gray-900">Start Onboarding</h1>
          <p className="mt-2 text-sm text-gray-600">
            We just need a couple of details to get you started. You can pause
            and resume at any time.
          </p>
        </div>
        <StartForm />
      </Card>
    </main>
  );
}
