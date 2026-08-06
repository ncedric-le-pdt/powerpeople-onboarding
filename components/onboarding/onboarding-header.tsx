import Image from "next/image";

export function OnboardingHeader() {
  return (
    <div className="flex w-full justify-center">
      <Image
        src="/powerpeople-logo.png"
        width={785}
        height={257}
        alt="PowerPeople"
        className="h-auto w-[240px] sm:w-[276px]"
      />
    </div>
  );
}
