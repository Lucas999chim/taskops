import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Dev binds 0.0.0.0. Browsers that open 127.0.0.1 must be allowed
  // or Next blocks HMR and the page never hydrates.
  allowedDevOrigins: ["127.0.0.1"],
  // Ant Design's style registry calls Math.random() while rendering.
  // Cache Components treats that as a prerender error, so the shell
  // stays on ordinary server rendering.
  cacheComponents: false,
};

export default nextConfig;
