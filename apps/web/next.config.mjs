/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  webpack: (config, { dev }) => {
    if (dev) {
      // Prevent intermittent stale chunk refs like "./991.js" during long-running dev sessions on Windows.
      config.cache = false;
    }
    return config;
  }
};

export default nextConfig;
