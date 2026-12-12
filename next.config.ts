import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  typescript: {
    ignoreBuildErrors: false,
  },
  reactStrictMode: true,
  output: 'standalone',
  turbopack: {
    // Pin the Turbopack workspace root to this repo so it is not inferred from a
    // parent directory (e.g. a lockfile outside the Git repository).
    root: import.meta.dirname,
  },
  experimental: {
    // Avoid Windows sharing violations in Turbopack's persistent dev cache.
    turbopackFileSystemCacheForDev: process.platform !== 'win32',
  },
};

export default nextConfig;