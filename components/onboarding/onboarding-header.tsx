import Image from "next/image";
import powerPeopleLogo from "@/public/powerpeople-logo.png";

export function OnboardingHeader() {
  return (
    <div className="flex w-full justify-center">
      <Image
        src={powerPeopleLogo}
        alt="PowerPeople"
        className="h-auto w-[240px] sm:w-[276px]"
      />
    </div>
  );
}
