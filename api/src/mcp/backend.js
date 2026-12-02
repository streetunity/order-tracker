// api/src/mcp/backend.js
//
// Loopback client used by MCP tools. Every tool call is forwarded to the
// existing REST API on this same server, authenticated as the connected user
// with a 5-minute app JWT. That way all role checks, agent data isolation,
// commission triggers, invoice schedule triggers, audit logs and emails run
// exactly as they do when the user clicks in the web app.

import { generateToken } from '../middleware/auth.js';

const BACKEND = (process.env.MCP_BACKEND_URL || `http://127.0.0.1:${process.env.PORT || 4000}`).replace(/\/+$/, '');

export class BackendError extends Error {
  constructor(status, message, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export const seg = (v) => encodeURIComponent(String(v));

export async function api(user, method, path, { query, body } = {}) {
  const url = new URL(`${BACKEND}${path}`);
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }

  const token = generateToken(user, { expiresIn: '5m' });
  let r;
  try {
    r = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-MCP-Client': 'connector',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    throw new BackendError(502, `Order Tracker API unreachable: ${e.message}`);
  }

  const text = await r.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  if (!r.ok) {
    const msg = (data && typeof data === 'object' && (data.error || data.message)) || r.statusText || 'Request failed';
    throw new BackendError(r.status, String(msg), data);
  }
  return data;
}
