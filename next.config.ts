import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The only pictures served through next/image are the app's own static logo,
  // so the server-side optimiser (/_next/image) is switched off entirely: it
  // has repeatedly been a remote-code and request-forgery surface.
  images: { unoptimized: true },
};

export default nextConfig;
