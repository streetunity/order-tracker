/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  images: {
    unoptimized: true
  },
  // Prevent Next.js from trying to statically generate API routes
  skipTrailingSlashRedirect: true,
  skipMiddlewareUrlNormalize: true,
  
  async rewrites() {
    // OAuth discovery for the MCP connector (ChatGPT / Claude) must live at the
    // site root (/.well-known/...), which Nginx sends to Next.js. Forward just
    // these two metadata documents to the backend, in every environment.
    const BACKEND_URL = process.env.BACKEND_INTERNAL_URL || 'http://127.0.0.1:4000';
    const wellKnown = [
      { source: '/.well-known/oauth-authorization-server', destination: `${BACKEND_URL}/.well-known/oauth-authorization-server` },
      { source: '/.well-known/oauth-authorization-server/:path*', destination: `${BACKEND_URL}/.well-known/oauth-authorization-server/:path*` },
      { source: '/.well-known/oauth-protected-resource', destination: `${BACKEND_URL}/.well-known/oauth-protected-resource` },
      { source: '/.well-known/oauth-protected-resource/:path*', destination: `${BACKEND_URL}/.well-known/oauth-protected-resource/:path*` },
    ];

    // Only rewrite /api in development (when not behind Nginx)
    if (process.env.NODE_ENV === 'development') {
      const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000';
      return [
        ...wellKnown,
        {
          source: '/api/:path*',
          destination: `${API_URL}/:path*`
        }
      ];
    }
    
    // In production, Nginx handles /api/* routing
    return wellKnown;
  }
};

module.exports = nextConfig;
