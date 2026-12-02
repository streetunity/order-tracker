// api/src/mcp/server.js
//
// Streamable HTTP MCP endpoint (stateless, JSON responses) at backend /mcp,
// public https://smt-orders.com/api/mcp. Requires an OAuth access token from
// ./oauth.js. A fresh tool registry is built per request, bound to the
// authenticated user. Protocol handling lives in ./protocol.js (no SDK).

import express from 'express';
import cors from 'cors';
import { PrismaClient } from '@prisma/client';
import { ToolRegistry, handleMessage } from './protocol.js';
import { verifyMcpAccessToken } from './oauth.js';
import { isUserAllowed, wwwAuthenticate } from './config.js';
import { registerTools } from './tools.js';
import { registerAttachmentTools } from './toolsAttachments.js';

const prisma = new PrismaClient();

const INSTRUCTIONS = `SMT Order Tracker for Stealth Machine Tools (fiber lasers, tube lasers, press brakes).
Two customer models: order-tracker "accounts" own production orders; invoicing "customers" own estimates and invoices.
Orders contain items; each item moves through stages PENDING_FUNDING > MANUFACTURING > TESTING > SHIPPING > AT_SEA > SMT > QC > DELIVERED > ONSITE > COMPLETED > FOLLOW_UP.
Use search or search_orders to find ids before calling get_/write tools. Call list_reference_data for valid sales reps, manufacturers and user ids.
Attachment links (s3Url) are private and cannot be downloaded; to reuse a stored file on another product use copy_product_attachments.
Write tools act as the connected user and trigger the same emails, commission and invoice-schedule logic as the web app. Confirm with the user before deleting or voiding anything, changing stages, recording payments, changing prices, or replacing notes.`;

async function bearerAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
  if (!token) {
    res.set('WWW-Authenticate', wwwAuthenticate());
    return res.status(401).json({ error: 'unauthorized', error_description: 'Bearer token required' });
  }
  const claims = verifyMcpAccessToken(token);
  if (!claims) {
    res.set('WWW-Authenticate', wwwAuthenticate({ error: 'invalid_token', description: 'Token is invalid or expired' }));
    return res.status(401).json({ error: 'invalid_token' });
  }
  try {
    const user = await prisma.user.findUnique({
      where: { id: claims.userId },
      select: { id: true, email: true, name: true, role: true, isActive: true },
    });
    if (!isUserAllowed(user)) {
      res.set('WWW-Authenticate', wwwAuthenticate({ error: 'invalid_token', description: 'User is not allowed' }));
      return res.status(401).json({ error: 'invalid_token' });
    }
    req.mcpAuth = { user, scopes: claims.scope.split(' ').filter(Boolean), clientId: claims.clientId };
    next();
  } catch (e) {
    console.error('[MCP] auth lookup failed:', e);
    res.status(500).json({ error: 'server_error' });
  }
}

export function createMcpRouter() {
  const router = express.Router();

  router.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Mcp-Session-Id', 'MCP-Protocol-Version', 'Last-Event-ID'],
    exposedHeaders: ['WWW-Authenticate', 'Mcp-Session-Id'],
  }));
  router.use(express.json({ limit: '2mb' }));

  const serverInfo = { name: 'smt-order-tracker', title: 'SMT Order Tracker', version: '1.4.0' };

  router.post('/', bearerAuth, async (req, res) => {
    const registry = new ToolRegistry();
    registerTools(registry, req.mcpAuth);
    registerAttachmentTools(registry, req.mcpAuth);

    const body = req.body;
    const batch = Array.isArray(body);
    const messages = batch ? body : [body];
    if (messages.length === 0) {
      return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
    }

    try {
      const replies = [];
      for (const msg of messages) {
        if (msg?.method === 'tools/call') {
          console.log(`[MCP] ${req.mcpAuth.user.email} -> ${msg?.params?.name}`);
        }
        const reply = await handleMessage(msg, { registry, serverInfo, instructions: INSTRUCTIONS });
        if (reply) replies.push(reply);
      }
      // Only notifications/responses -> 202 with no body (Streamable HTTP).
      if (replies.length === 0) return res.status(202).end();
      res.json(batch ? replies : replies[0]);
    } catch (e) {
      console.error('[MCP] request error:', e);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
      }
    }
  });

  // Stateless server: no standalone SSE stream and no sessions to delete.
  const notAllowed = (req, res) => {
    res.set('Allow', 'POST');
    res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  };
  router.get('/', notAllowed);
  router.delete('/', notAllowed);

  return router;
}

export default createMcpRouter;
