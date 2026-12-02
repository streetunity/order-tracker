// api/src/mcp/toolsAttachments.js
//
// Attachment copy tool for the MCP connector, kept beside tools.js.
// Product attachment links (s3Url) are private, so the assistant cannot
// download and re-upload them. This tool asks the backend to copy the stored
// files server-side (POST /products/:id/attachments/copy).

import { s as z } from './schema.js';
import { api, seg, BackendError } from './backend.js';
import { wwwAuthenticate } from './config.js';

const text = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 1) }] });
const fail = (message, meta) => ({ isError: true, content: [{ type: 'text', text: message }], ...(meta ? { _meta: meta } : {}) });
const pick = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

export function registerAttachmentTools(server, ctx) {
  const { user, scopes } = ctx;
  const title = 'Copy attachments to product';

  server.registerTool(
    'copy_product_attachments',
    {
      title,
      description: 'Copy files already stored in the app (spec sheets, images) from another product or a bundle onto a product, server-side. Use this instead of downloading attachment links (they are private and return 403). Each copy is an independent file, so deleting the original later does not affect it. Give exactly one of sourceProductId or sourceBundleId. attachmentIds limits the copy to specific files (default: all). preserveSettings (default true) keeps includeInEstimate/includeInInvoice/isPrimary (primary only if the product has none yet). skipDuplicates (default true) skips files already on the product with the same name and size. Returns copied, skipped and failed lists.',
      inputSchema: {
        productId: z.string().describe('Destination product ID'),
        sourceProductId: z.string().optional().describe('Copy from this product'),
        sourceBundleId: z.string().optional().describe('Copy from this bundle'),
        attachmentIds: z.array(z.string()).optional().describe('Only these source attachment IDs'),
        preserveSettings: z.boolean().optional(),
        skipDuplicates: z.boolean().optional(),
      },
      annotations: { title, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { securitySchemes: [{ type: 'oauth2', scopes: ['read', 'write'] }] },
    },
    async (args = {}) => {
      if (!scopes.includes('write')) {
        return fail('This connection only has read access. Reconnect and allow write access to make changes.', {
          'mcp/www_authenticate': [wwwAuthenticate({ error: 'insufficient_scope', description: 'write scope required', scope: 'read write' })],
        });
      }
      const { productId, ...rest } = args;
      try {
        return text(await api(user, 'POST', `/products/${seg(productId)}/attachments/copy`, { body: pick(rest) }));
      } catch (e) {
        if (e instanceof BackendError) return fail(`Order Tracker returned ${e.status}: ${e.message}`);
        console.error('[MCP] tool copy_product_attachments failed:', e);
        return fail(`Tool failed: ${e.message}`);
      }
    }
  );
}
