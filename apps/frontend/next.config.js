/** @type {import('next').NextConfig} */
const nextConfig = {
  // Self-contained server bundle for a small Docker image (see Dockerfile).
  output: 'standalone',
  poweredByHeader: false,
  async headers() {
    // The CSP is per request (nonce) and set in middleware.ts; static headers here.
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
    ];
  },
};
module.exports = nextConfig;
