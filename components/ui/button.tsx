import type { ButtonHTMLAttributes } from "react";
import { clsx } from "clsx";

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary";
};

export function Button({
  className,
  variant = "primary",
  ...props
}: ButtonProps) {
  return (
    <button
      className={clsx(
        "inline-flex items-center justify-center rounded-lg px-6 py-3 font-semibold outline-none transition focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60",
        variant === "primary" &&
          "bg-brand-pink text-white hover:bg-brand-pink-hover",
        variant === "secondary" &&
          "bg-white text-brand-pink ring-1 ring-inset ring-brand-pink/30 hover:bg-brand-pink/5",
        className,
      )}
      {...props}
    />
  );
}
