// api/src/mcp/oauth.js
//
// OAuth 2.1 authorization server for the MCP connector.
//
//   GET  /.well-known/oauth-authorization-server     RFC 8414 metadata
//   GET  /.well-known/oauth-protected-resource[/...]  RFC 9728 metadata
//   POST /oauth/register                             RFC 7591 dynamic client registration
//   GET  /oauth/authorize                            login + consent page
//   POST /oauth/authorize                            credential check, issues code
//   POST /oauth/token                                authorization_code / refresh_token
//   POST /oauth/revoke                               RFC 7009 refresh-token revocation
//
// Users sign in with their normal Order Tracker email + password. Access tokens
// are short-lived JWTs (audience = the MCP resource URL) signed with a key that
// the regular app API does not accept. Refresh tokens are random, stored hashed,
// and rotated on every use. Authorization codes live in memory (single PM2
// instance) for 5 minutes and are single-use. PKCE S256 is mandatory.

import express from 'express';
import cors from 'cors';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';
import { comparePassword } from '../utils/password.js';
import {
  ISSUER, RESOURCE, SCOPES,
  AUTHORIZATION_ENDPOINT, TOKEN_ENDPOINT, REGISTRATION_ENDPOINT, REVOCATION_ENDPOINT,
  ACCESS_TOKEN_KEY, ACCESS_TOKEN_TTL_SECONDS, REFRESH_TOKEN_TTL_DAYS, AUTH_CODE_TTL_MS,
  isUserAllowed, isRedirectUriAllowed, sha256Hex, randomToken,
} from './config.js';

const prisma = new PrismaClient();

// ---------------------------------------------------------------- helpers

const authCodes = new Map(); // code -> { clientId, userId, redirectUri, codeChallenge, scope, resource, expiresAt }

function sweepCodes() {
  const now = Date.now();
  for (const [k, v] of authCodes) if (v.expiresAt < now) authCodes.delete(k);
}

// Tiny fixed-window limiter, keyed by purpose + IP.
const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  const h = hits.get(key);
  if (!h || now - h.start > windowMs) {
    hits.set(key, { start: now, count: 1 });
    return false;
  }
  h.count += 1;
  return h.count > max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of hits) if (now - v.start > 60 * 60 * 1000) hits.delete(k);
  sweepCodes();
}, 10 * 60 * 1000).unref();

function normResource(r) {
  return String(r || '').replace(/\/+$/, '');
}

function resourceOk(r) {
  return !r || normResource(r) === normResource(RESOURCE);
}

function parseScope(requested) {
  // No scope requested -> grant everything the server offers. Unknown scopes
  // (e.g. openid/email/profile) are dropped rather than rejected.
  const asked = String(requested || '').split(/\s+/).filter(Boolean).filter((s) => SCOPES.includes(s));
  return asked.length ? [...new Set(asked)].join(' ') : SCOPES.join(' ');
}

function pkceOk(verifier, challenge) {
  if (!verifier || !challenge) return false;
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const computed = crypto.createHash('sha256').update(verifier).digest('base64url');
  const a = Buffer.from(computed);
  const b = Buffer.from(String(challenge));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function tokenError(res, status, error, description) {
  res.set('Cache-Control', 'no-store');
  return res.status(status).json({ error, error_description: description });
}

function redirectWith(res, redirectUri, params) {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, v);
  }
  u.searchParams.set('iss', ISSUER); // RFC 9207, on every success and error response
  return res.redirect(302, u.toString());
}

function parseRedirectUris(client) {
  try { return JSON.parse(client.redirectUris || '[]'); } catch { return []; }
}

async function loadClient(clientId) {
  if (!clientId) return null;
  const c = await prisma.mcpOAuthClient.findUnique({ where: { id: String(clientId) } });
  return c && !c.revokedAt ? c : null;
}

function signAccessToken({ user, clientId, scope }) {
  return jwt.sign(
    { sub: user.id, scope, client_id: clientId, typ: 'mcp+at' },
    ACCESS_TOKEN_KEY,
    { algorithm: 'HS256', expiresIn: ACCESS_TOKEN_TTL_SECONDS, issuer: ISSUER, audience: RESOURCE }
  );
}

// Verify an MCP access token. Returns { userId, scope, clientId } or null.
export function verifyMcpAccessToken(token) {
  try {
    const p = jwt.verify(token, ACCESS_TOKEN_KEY, { algorithms: ['HS256'], issuer: ISSUER, audience: RESOURCE });
    if (p.typ !== 'mcp+at') return null;
    return { userId: p.sub, scope: String(p.scope || ''), clientId: p.client_id };
  } catch {
    return null;
  }
}

async function issueTokens({ user, clientId, scope }) {
  const refresh = randomToken(48);
  await prisma.mcpRefreshToken.create({
    data: {
      tokenHash: sha256Hex(refresh),
      userId: user.id,
      clientId,
      scope,
      expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000),
    },
  });
  return {
    access_token: signAccessToken({ user, clientId, scope }),
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: refresh,
    scope,
  };
}

// Client authentication at the token endpoint. Public clients (no secret)
// authenticate by PKCE alone; confidential clients must present their secret.
async function authenticateClient(req) {
  let clientId = req.body.client_id;
  let secret = req.body.client_secret;
  const basic = req.headers.authorization;
  if (basic && basic.startsWith('Basic ')) {
    const decoded = Buffer.from(basic.slice(6), 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    if (i > 0) {
      clientId = decodeURIComponent(decoded.slice(0, i));
      secret = decodeURIComponent(decoded.slice(i + 1));
    }
  }
  const client = await loadClient(clientId);
  if (!client) return null;
  if (client.clientSecretHash) {
    if (!secret || sha256Hex(secret) !== client.clientSecretHash) return null;
  }
  return client;
}

// ---------------------------------------------------------------- pages

function page(title, body) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
  body { margin:0; font-family: -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif; background:#f3f4f6; color:#111827; }
  .card { max-width: 420px; margin: 8vh auto; background:#fff; border-radius:12px; padding:28px; box-shadow:0 4px 24px rgba(0,0,0,.08); }
  h1 { font-size:20px; margin:0 0 6px; }
  p { font-size:14px; line-height:1.5; color:#374151; }
  .muted { color:#6b7280; font-size:13px; }
  label { display:block; font-size:13px; font-weight:600; margin:14px 0 6px; }
  input[type=email], input[type=password] { width:100%; box-sizing:border-box; padding:10px 12px; border:1px solid #d1d5db; border-radius:8px; font-size:15px; }
  .row { display:flex; gap:10px; margin-top:20px; }
  button { flex:1; padding:11px; border-radius:8px; font-size:15px; font-weight:600; cursor:pointer; border:1px solid #d1d5db; background:#fff; }
  button.primary { background:#111827; color:#fff; border-color:#111827; }
  .err { background:#fef2f2; color:#991b1b; border:1px solid #fecaca; padding:10px 12px; border-radius:8px; font-size:13px; margin-top:12px; }
  ul { padding-left:18px; font-size:14px; color:#374151; }
  code { font-size:12px; }
</style></head><body><div class="card">${body}</div></body></html>`;
}

function clientLabel(client, redirectUri) {
  let host = '';
  try { host = new URL(redirectUri).host; } catch { /* ignore */ }
  if (host.endsWith('chatgpt.com') || host.endsWith('openai.com')) return 'ChatGPT';
  if (host.endsWith('claude.ai') || host.endsWith('claude.com')) return 'Claude';
  return client.clientName || host || 'An application';
}

function renderLogin(res, { client, params, error, status = 200 }) {
  const appName = clientLabel(client, params.redirect_uri);
  const scopes = params.scope.split(' ');
  const hidden = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource']
    .map((k) => `<input type="hidden" name="${k}" value="${escapeHtml(params[k] || '')}">`).join('');
  res.set('X-Frame-Options', 'DENY');
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https:; frame-ancestors 'none'");
  res.set('Cache-Control', 'no-store');
  res.status(status).send(page(`Connect ${appName} to SMT Order Tracker`, `
    <h1>Connect ${escapeHtml(appName)}</h1>
    <p>${escapeHtml(appName)} is asking to use the SMT Order Tracker as you. It will be able to:</p>
    <ul>
      ${scopes.includes('read') ? '<li>Read orders, items, customers, estimates, invoices and your commissions</li>' : ''}
      ${scopes.includes('write') ? '<li>Create and change records (orders, stages, notes, estimates, invoices, payments)</li>' : ''}
    </ul>
    <p class="muted">Everything it does is limited by your role and recorded in the audit log under your name. You can disconnect it from ${escapeHtml(appName)} at any time.</p>
    ${error ? `<div class="err">${escapeHtml(error)}</div>` : ''}
    <form method="post" action="${escapeHtml(AUTHORIZATION_ENDPOINT)}">
      ${hidden}
      <label for="email">Email</label>
      <input id="email" name="email" type="email" autocomplete="username" required value="${escapeHtml(params.email || '')}">
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required>
      <div class="row">
        <button type="submit" name="decision" value="deny" formnovalidate>Cancel</button>
        <button type="submit" name="decision" value="approve" class="primary">Allow</button>
      </div>
    </form>`));
}

function renderFatal(res, message) {
  res.set('X-Frame-Options', 'DENY');
  res.status(400).send(page('Authorization error', `
    <h1>Can't connect</h1>
    <div class="err">${escapeHtml(message)}</div>
    <p class="muted">Close this window and try connecting again.</p>`));
}

// Validate the request parameters shared by GET and POST /oauth/authorize.
// Returns { fatal } (show an error page, never redirect), { redirectError }
// (send the error back to the client), or { client, params }.
async function validateAuthorizeRequest(src) {
  const params = {
    response_type: src.response_type,
    client_id: src.client_id,
    redirect_uri: src.redirect_uri,
    state: src.state,
    code_challenge: src.code_challenge,
    code_challenge_method: src.code_challenge_method || 'S256',
    resource: src.resource,
    scope: parseScope(src.scope),
  };

  const client = await loadClient(params.client_id);
  if (!client) return { fatal: 'Unknown client. Remove the connector and add it again.' };

  const registered = parseRedirectUris(client);
  if (!params.redirect_uri || !registered.includes(params.redirect_uri)) {
    return { fatal: 'The redirect URI does not match this client registration.' };
  }

  if (src.response_type !== undefined && params.response_type !== 'code') {
    return { redirectError: { error: 'unsupported_response_type', error_description: 'Only response_type=code is supported' }, params };
  }
  if (!params.code_challenge || params.code_challenge_method !== 'S256') {
    return { redirectError: { error: 'invalid_request', error_description: 'PKCE with S256 is required' }, params };
  }
  if (!resourceOk(params.resource)) {
    return { redirectError: { error: 'invalid_target', error_description: `resource must be ${RESOURCE}` }, params };
  }
  return { client, params };
}

// ---------------------------------------------------------------- router

export function createMcpOAuthRouter() {
  const router = express.Router();

  // This router is mounted at the app root, so middleware is attached per
  // route (never router.use) to avoid touching any other request.
  // Bearer/Basic auth only, no cookies -> open CORS is safe here.
  const openCors = cors({ origin: '*', methods: ['GET', 'POST', 'OPTIONS'], allowedHeaders: ['Content-Type', 'Authorization', 'MCP-Protocol-Version'] });
  const parseBody = [express.urlencoded({ extended: false, limit: '64kb' }), express.json({ limit: '64kb' })];
  const OAUTH_PATHS = ['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/*',
    '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/*',
    '/oauth/register', '/oauth/token', '/oauth/revoke', '/oauth/authorize'];
  router.options(OAUTH_PATHS, openCors);

  // --- metadata

  const asMetadata = () => ({
    issuer: ISSUER,
    authorization_endpoint: AUTHORIZATION_ENDPOINT,
    token_endpoint: TOKEN_ENDPOINT,
    registration_endpoint: REGISTRATION_ENDPOINT,
    revocation_endpoint: REVOCATION_ENDPOINT,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    scopes_supported: SCOPES,
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${ISSUER}`,
  });

  const prMetadata = () => ({
    resource: RESOURCE,
    authorization_servers: [ISSUER],
    scopes_supported: SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: 'SMT Order Tracker',
  });

  router.get('/.well-known/oauth-authorization-server', openCors, (req, res) => res.json(asMetadata()));
  router.get('/.well-known/oauth-authorization-server/*', openCors, (req, res) => res.json(asMetadata()));
  router.get('/.well-known/oauth-protected-resource', openCors, (req, res) => res.json(prMetadata()));
  router.get('/.well-known/oauth-protected-resource/*', openCors, (req, res) => res.json(prMetadata()));

  // --- dynamic client registration

  router.post('/oauth/register', openCors, parseBody, async (req, res) => {
    try {
      if (limited(`reg:${req.ip}`, 20, 60 * 60 * 1000)) {
        return tokenError(res, 429, 'slow_down', 'Too many registrations');
      }
      const body = req.body || {};
      const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
      if (redirectUris.length === 0) {
        return tokenError(res, 400, 'invalid_redirect_uri', 'redirect_uris is required');
      }
      const bad = redirectUris.find((u) => !isRedirectUriAllowed(u));
      if (bad) {
        return tokenError(res, 400, 'invalid_redirect_uri', `Redirect URI not allowed: ${bad}`);
      }

      const method = body.token_endpoint_auth_method || 'none';
      if (!['none', 'client_secret_post', 'client_secret_basic'].includes(method)) {
        return tokenError(res, 400, 'invalid_client_metadata', `Unsupported token_endpoint_auth_method: ${method}`);
      }

      const clientId = `mcp_${randomToken(18)}`;
      const secret = method === 'none' ? null : randomToken(32);

      await prisma.mcpOAuthClient.create({
        data: {
          id: clientId,
          clientName: body.client_name ? String(body.client_name).slice(0, 200) : null,
          redirectUris: JSON.stringify(redirectUris),
          tokenEndpointAuthMethod: method,
          clientSecretHash: secret ? sha256Hex(secret) : null,
        },
      });

      res.set('Cache-Control', 'no-store');
      res.status(201).json({
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
        client_name: body.client_name,
        redirect_uris: redirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: method,
        scope: SCOPES.join(' '),
      });
    } catch (e) {
      console.error('[MCP OAuth] register error:', e);
      tokenError(res, 500, 'server_error', 'Registration failed');
    }
  });

  // --- authorize (login + consent)

  router.get('/oauth/authorize', async (req, res) => {
    try {
      const v = await validateAuthorizeRequest(req.query);
      if (v.fatal) return renderFatal(res, v.fatal);
      if (v.redirectError) return redirectWith(res, v.params.redirect_uri, { ...v.redirectError, state: v.params.state });
      renderLogin(res, { client: v.client, params: v.params });
    } catch (e) {
      console.error('[MCP OAuth] authorize GET error:', e);
      renderFatal(res, 'Something went wrong. Please try again.');
    }
  });

  router.post('/oauth/authorize', parseBody, async (req, res) => {
    try {
      const body = req.body || {};
      const v = await validateAuthorizeRequest({ ...body, response_type: 'code' });
      if (v.fatal) return renderFatal(res, v.fatal);
      if (v.redirectError) return redirectWith(res, v.params.redirect_uri, { ...v.redirectError, state: v.params.state });
      const { client, params } = v;

      if (body.decision !== 'approve') {
        return redirectWith(res, params.redirect_uri, { error: 'access_denied', error_description: 'The user cancelled', state: params.state });
      }

      const email = String(body.email || '').trim().toLowerCase();
      params.email = email;

      if (limited(`login:${req.ip}`, 10, 15 * 60 * 1000) || limited(`login:${email}`, 10, 15 * 60 * 1000)) {
        return renderLogin(res, { client, params, error: 'Too many attempts. Wait 15 minutes and try again.', status: 429 });
      }

      const user = email ? await prisma.user.findUnique({ where: { email } }) : null;
      const ok = user && user.password && await comparePassword(String(body.password || ''), user.password);
      if (!ok) {
        return renderLogin(res, { client, params, error: 'Invalid email or password.', status: 401 });
      }
      if (!isUserAllowed(user)) {
        console.warn(`[MCP OAuth] refused connector sign-in for ${user.email} (${user.role})`);
        return renderLogin(res, { client, params, error: 'Your account is not enabled for AI connectors. Ask an administrator.', status: 403 });
      }

      sweepCodes();
      const code = randomToken(32);
      authCodes.set(code, {
        clientId: client.id,
        userId: user.id,
        redirectUri: params.redirect_uri,
        codeChallenge: params.code_challenge,
        scope: params.scope,
        resource: params.resource || RESOURCE,
        expiresAt: Date.now() + AUTH_CODE_TTL_MS,
      });

      prisma.mcpOAuthClient.update({ where: { id: client.id }, data: { lastUsedAt: new Date() } }).catch(() => {});
      console.log(`[MCP OAuth] ${user.email} authorized ${clientLabel(client, params.redirect_uri)} (${params.scope})`);

      return redirectWith(res, params.redirect_uri, { code, state: params.state });
    } catch (e) {
      console.error('[MCP OAuth] authorize POST error:', e);
      renderFatal(res, 'Something went wrong. Please try again.');
    }
  });

  // --- token

  router.post('/oauth/token', openCors, parseBody, async (req, res) => {
    try {
      const body = req.body || {};
      const client = await authenticateClient(req);
      if (!client) return tokenError(res, 401, 'invalid_client', 'Client authentication failed');

      if (!resourceOk(body.resource)) {
        return tokenError(res, 400, 'invalid_target', `resource must be ${RESOURCE}`);
      }

      if (body.grant_type === 'authorization_code') {
        const entry = authCodes.get(String(body.code || ''));
        authCodes.delete(String(body.code || '')); // single use, even on failure
        if (!entry || entry.expiresAt < Date.now()) return tokenError(res, 400, 'invalid_grant', 'Code is invalid or expired');
        if (entry.clientId !== client.id) return tokenError(res, 400, 'invalid_grant', 'Code was issued to another client');
        if (body.redirect_uri && body.redirect_uri !== entry.redirectUri) return tokenError(res, 400, 'invalid_grant', 'redirect_uri mismatch');
        if (!pkceOk(body.code_verifier, entry.codeChallenge)) return tokenError(res, 400, 'invalid_grant', 'PKCE verification failed');

        const user = await prisma.user.findUnique({ where: { id: entry.userId } });
        if (!isUserAllowed(user)) return tokenError(res, 400, 'invalid_grant', 'User is not allowed');

        res.set('Cache-Control', 'no-store');
        return res.json(await issueTokens({ user, clientId: client.id, scope: entry.scope }));
      }

      if (body.grant_type === 'refresh_token') {
        const hash = sha256Hex(String(body.refresh_token || ''));
        const row = await prisma.mcpRefreshToken.findUnique({ where: { tokenHash: hash } });
        if (!row || row.revokedAt || row.expiresAt < new Date() || row.clientId !== client.id) {
          return tokenError(res, 400, 'invalid_grant', 'Refresh token is invalid or expired');
        }
        const user = await prisma.user.findUnique({ where: { id: row.userId } });
        if (!isUserAllowed(user)) return tokenError(res, 400, 'invalid_grant', 'User is not allowed');

        // Optional down-scoping; never up-scoping.
        let scope = row.scope;
        if (body.scope) {
          const asked = String(body.scope).split(/\s+/).filter((s) => row.scope.split(' ').includes(s));
          if (asked.length) scope = asked.join(' ');
        }

        await prisma.mcpRefreshToken.update({ where: { id: row.id }, data: { revokedAt: new Date(), lastUsedAt: new Date() } });
        res.set('Cache-Control', 'no-store');
        return res.json(await issueTokens({ user, clientId: client.id, scope }));
      }

      return tokenError(res, 400, 'unsupported_grant_type', 'Use authorization_code or refresh_token');
    } catch (e) {
      console.error('[MCP OAuth] token error:', e);
      tokenError(res, 500, 'server_error', 'Token request failed');
    }
  });

  // --- revoke

  router.post('/oauth/revoke', openCors, parseBody, async (req, res) => {
    try {
      const token = String(req.body?.token || '');
      if (token) {
        await prisma.mcpRefreshToken.updateMany({
          where: { tokenHash: sha256Hex(token), revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
    } catch (e) {
      console.error('[MCP OAuth] revoke error:', e);
    }
    res.status(200).end();
  });

  return router;
}

export default createMcpOAuthRouter;
