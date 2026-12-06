import type { NextConfig } from "next";
import { contentSecurityPolicy } from "./lib/echo/providers/registry";

// Cloudflare Workers (vinext) path: the Worker bundle in .cloudflare/output IS
// the deploy artifact, and vinext's extra standalone emitter conflicts with the
// Cloudflare vite plugin ("No build output found in dist" — cloudflare/vinext
// #2966). The vinext scripts export VINEXT=1, so this stays "standalone" for
// every Next.js CLI invocation (next build / next dev) and is omitted only on
// the vinext path. The original standalone deployment is unchanged.
const isVinext = process.env.VINEXT === "1";

const nextConfig: NextConfig = {
  output: isVinext ? undefined : "standalone",
  reactStrictMode: false,
  devIndicators: false,
  // allow the sandbox preview proxy to fetch /_next/* assets without warnings
  allowedDevOrigins: ["*.space-z.ai", "*.localhost"],
  async headers() {
    const headers = [];
    // A2/§5.4: the Content-Security-Policy allowlist is GENERATED from the
    // provider registry (single source of truth, doc 07 §3). Production
    // only — the dev server's HMR websocket would fight a strict CSP.
    if (process.env.NODE_ENV === "production") {
      headers.push({
        source: "/:path*",
        headers: [
          {
            key: "Content-Security-Policy",
            value: contentSecurityPolicy(),
          },
        ],
      });
    }
    return headers;
  },
};

export default nextConfig;
