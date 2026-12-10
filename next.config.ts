import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  typescript: {
    ignoreBuildErrors: false,
  },
  reactStrictMode: true,
  output: 'standalone',
  experimental: {
    // Avoid Windows sharing violations in Turbopack's persistent dev cache.
    turbopackFileSystemCacheForDev: process.platform !== 'win32',
  },
};

export default nextConfig;