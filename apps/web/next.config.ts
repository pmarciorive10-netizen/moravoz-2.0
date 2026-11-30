import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  transpilePackages: ['@moravoz/brand', '@moravoz/shared-types'],
};

export default nextConfig;
