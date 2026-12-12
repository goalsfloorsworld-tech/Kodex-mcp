import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,

  // 1) Keep PGlite OUT of the bundler. Its WASM + .data assets are resolved at
  //    runtime via relative paths; a bundler rewriting them breaks instantiation.
  serverExternalPackages: ["@electric-sql/pglite"],

  // 2) Because it is external, node-file-trace may not follow the .wasm/.data files
  //    into the Lambda. Force them in, for the MCP route specifically.
  outputFileTracingIncludes: {
    "/api/mcp": [
      "./node_modules/@electric-sql/pglite/dist/**",
    ],
  },

  // 3) NO custom `webpack` override. Next 16 builds with Turbopack by default and a
  //    webpack-only key is ignored there — it would silently do nothing while forcing
  //    the slow path for anyone running `next build --webpack`. PGlite is external
  //    (above), so its WASM is never handed to a bundler in the first place.

  // 4) The dashboard is the only UI; no remote images.
  images: { unoptimized: true },

  productionBrowserSourceMaps: false,

  headers: async () => [
    {
      source: "/api/mcp",
      headers: [
        { key: "Cache-Control", value: "no-store" },
        { key: "X-Content-Type-Options", value: "nosniff" },
      ],
    },
    {
      source: "/(.*)",
      headers: [
        { key: "Referrer-Policy", value: "no-referrer" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "X-Content-Type-Options", value: "nosniff" },
      ],
    },
  ],
};

export default nextConfig;
