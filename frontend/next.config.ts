import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Dev binds 0.0.0.0. Browsers that open 127.0.0.1 must be allowed
  // or Next blocks HMR and the page never hydrates.
  allowedDevOrigins: ["127.0.0.1"],
  // Emit .next/standalone so the runtime image only needs the server bundle,
  // static assets, and public files instead of the full dependency tree.
  output: "standalone",
  cacheComponents: false,
};

export default nextConfig;
