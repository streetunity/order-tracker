// api/src/mcp/config.js
//
// Shared settings for the MCP connector (ChatGPT / Claude) and its OAuth
// authorization server.
//
// Public URL layout (production, behind Nginx):
//   https://smt-orders.com/api/mcp                      MCP endpoint (backend /mcp)
//   https://smt-orders.com/api/oauth/*                  OAuth endpoints (backend /oauth/*)
//   https://smt-orders.com/.well-known/oauth-*          metadata (Next.js rewrite -> backend)
//   https://smt-orders.com/api/.well-known/oauth-*      same metadata via the /api prefix
//
// Nginx strips /api before proxying to the backend, so every backend path
// below is mounted WITHOUT the /api prefix.

import crypto from 'crypto';

function trimSlash(s) {
  return String(s || '').replace(/\/+$/, '');
}

// Public origin, e.g. https://smt-orders.com. This is also the OAuth issuer.
export const PUBLIC_ORIGIN = trimSlash(
  process.env.MCP_PUBLIC_ORIGIN || process.env.PUBLIC_BASE_URL || 'https://smt-orders.com'
);

// Public prefix that Nginx maps to the backend root. '' when running the
// backend directly (local testing).
export const PUBLIC_API_PREFIX = process.env.MCP_PUBLIC_API_PREFIX !== undefined
  ? trimSlash(process.env.MCP_PUBLIC_API_PREFIX)
  : '/api';

export const PUBLIC_API_BASE = `${PUBLIC_ORIGIN}${PUBLIC_API_PREFIX}`;

export const ISSUER = PUBLIC_ORIGIN;
export const RESOURCE = `${PUBLIC_API_BASE}/mcp`;
export const RESOURCE_METADATA_URL = `${PUBLIC_API_BASE}/.well-known/oauth-protected-resource`;

export const AUTHORIZATION_ENDPOINT = `${PUBLIC_API_BASE}/oauth/authorize`;
export const TOKEN_ENDPOINT = `${PUBLIC_API_BASE}/oauth/token`;
export const REGISTRATION_ENDPOINT = `${PUBLIC_API_BASE}/oauth/register`;
export const REVOCATION_ENDPOINT = `${PUBLIC_API_BASE}/oauth/revoke`;

export const SCOPES = ['read', 'write'];

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;            // 1 hour
export const REFRESH_TOKEN_TTL_DAYS = 60;
export const AUTH_CODE_TTL_MS = 5 * 60 * 1000;              // 5 minutes

// Who may connect. If MCP_ALLOWED_EMAILS is set, only those users may sign in.
// Otherwise users with a role in MCP_ALLOWED_ROLES may (default SUPER_ADMIN only).
// Manufacturer and broker accounts are always refused.
const allowedEmails = (process.env.MCP_ALLOWED_EMAILS || '')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const allowedRoles = (process.env.MCP_ALLOWED_ROLES || 'SUPER_ADMIN')
  .split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);

export function isUserAllowed(user) {
  if (!user || !user.isActive) return false;
  if (['MANUFACTURER', 'BROKER'].includes(user.role)) return false;
  if (allowedEmails.length > 0) return allowedEmails.includes(String(user.email || '').toLowerCase());
  return allowedRoles.includes(user.role);
}

// Redirect URIs a dynamically registered client may use. Prefix match on the
// full URL. Anything else is refused at registration, so a stranger cannot
// register a client that sends authorization codes to their own server.
const DEFAULT_REDIRECT_PREFIXES = [
  'https://chatgpt.com/connector_platform_oauth_redirect',
  'https://chatgpt.com/connector/oauth/',
  'https://chat.openai.com/connector_platform_oauth_redirect',
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
];

const redirectPrefixes = [
  ...DEFAULT_REDIRECT_PREFIXES,
  ...(process.env.MCP_EXTRA_REDIRECT_PREFIXES || '').split(',').map((s) => s.trim()).filter(Boolean),
];

// Loopback redirects (any port) are allowed for desktop clients such as the
// Codex app and Claude Code, which catch the OAuth callback on the user's own
// machine (RFC 8252 section 7.3). A code sent there never leaves that machine.
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

export function isRedirectUriAllowed(uri) {
  let u;
  try { u = new URL(uri); } catch { return false; }
  if (u.hash) return false;
  if (LOOPBACK_HOSTS.includes(u.hostname)) return u.protocol === 'http:' || u.protocol === 'https:';
  if (u.protocol !== 'https:') return false;
  return redirectPrefixes.some((p) => uri.startsWith(p));
}

// Access tokens are signed with a key derived from JWT_SECRET so they can never
// be replayed against the normal app API (which verifies with JWT_SECRET itself).
const BASE_SECRET = process.env.JWT_SECRET || 'dev-secret-key-change-in-production';
export const ACCESS_TOKEN_KEY = crypto
  .createHmac('sha256', BASE_SECRET)
  .update('smt-mcp-access-token-v1')
  .digest();

export function sha256Hex(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function wwwAuthenticate({ error, description, scope = SCOPES.join(' ') } = {}) {
  const parts = [`resource_metadata="${RESOURCE_METADATA_URL}"`, `scope="${scope}"`];
  if (error) parts.push(`error="${error}"`);
  if (description) parts.push(`error_description="${String(description).replace(/"/g, "'")}"`);
  return `Bearer ${parts.join(', ')}`;
}
