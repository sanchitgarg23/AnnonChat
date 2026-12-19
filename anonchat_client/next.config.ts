import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Produces a minimal server for Docker. Vercel ignores this and builds its own way.
  output: "standalone",
};

export default nextConfig;
