import type { NextConfig } from "next";

const isProd = process.env.NODE_ENV === "production";

const appContentSecurityPolicy = [
  "default-src 'self'",
  // Next.js hydration scripts + Google Drive Picker API loader
  `script-src 'self' 'unsafe-inline'${isProd ? "" : " 'unsafe-eval'"} https://apis.google.com https://accounts.google.com`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://*.googleusercontent.com https://lh3.googleusercontent.com https://www.gstatic.com",
  "font-src 'self' data:",
  "connect-src 'self' https://apis.google.com https://www.googleapis.com https://accounts.google.com https://vercel.com https://*.vercel-storage.com https://*.blob.vercel-storage.com",
  "frame-src 'self' https://docs.google.com https://drive.google.com https://accounts.google.com",
  "form-action 'self' https://accounts.google.com",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join("; ");

const commonSecurityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" },
  { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
  ...(isProd
    ? [
        {
          key: "Strict-Transport-Security",
          value: "max-age=31536000; includeSubDomains",
        },
      ]
    : []),
];

const nextConfig: NextConfig = {
  output: "standalone",
  poweredByHeader: false,
  serverExternalPackages: ["pdf-parse", "pdfjs-dist", "@napi-rs/canvas"],
  experimental: {
    serverActions: {
      bodySizeLimit: "20mb",
    },
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: commonSecurityHeaders,
      },
      {
        source: "/((?!api/files/).*)",
        headers: [
          {
            key: "Content-Security-Policy",
            value: appContentSecurityPolicy,
          },
        ],
      },
    ];
  },
};

export default nextConfig;
