// api/src/mcp/tools.js
//
// Tool catalog for the Order Tracker MCP connector. Every tool proxies to the
// existing REST API (see backend.js) as the connected user, so permissions and
// side effects match the web app. Results are trimmed to what is useful in a
// chat and stripped of tokens/secrets.
//
// Full create/edit/delete for products (incl. spec-sheet/image attachments),
// bundles, order items, estimates and invoices (estimate/invoice deletes are
// the app's soft delete). Deliberately NOT
// exposed: refunds, whole-order deletes, commission approvals/payouts/rep
// switches, user and settings admin. Do those in the app.

import { s as z } from './schema.js';
import { api, apiUpload, seg, BackendError } from './backend.js';
import { fileInput, fetchToolFile } from './files.js';
import { PUBLIC_ORIGIN, wwwAuthenticate } from './config.js';

const STAGES = [
  'PENDING_FUNDING', 'MANUFACTURING', 'TESTING', 'SHIPPING', 'AT_SEA',
  'SMT', 'QC', 'DELIVERED', 'ONSITE', 'COMPLETED', 'FOLLOW_UP',
];
const STAGE_ENUM = z.enum(STAGES);

// ---------------------------------------------------------------- shaping

const trackingUrl = (t) => (t ? `${PUBLIC_ORIGIN}/t/${t}` : null);
const orderUrl = (id) => `${PUBLIC_ORIGIN}/admin/orders/${id}`;
const invUrl = (kind, id) => `${PUBLIC_ORIGIN}/invoicing/${kind}/${id}`;

const SECRET_KEY = /(token|password|secret|hash|apikey)/i;

// Generic cleanup for invoicing objects: drop null/empty, secrets, and cap
// nested arrays so a single record cannot flood the chat.
function prune(v, depth = 0) {
  if (v === null || v === undefined) return undefined;
  if (Array.isArray(v)) {
    if (depth > 3) return `[${v.length} items]`;
    const out = v.slice(0, 50).map((x) => prune(x, depth + 1)).filter((x) => x !== undefined);
    if (v.length > 50) out.push(`... ${v.length - 50} more`);
    return out;
  }
  if (typeof v === 'object' && !(v instanceof Date)) {
    if (depth > 4) return undefined;
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (SECRET_KEY.test(k)) continue;
      const p = prune(x, depth + 1);
      if (p === undefined || p === '' || (Array.isArray(p) && p.length === 0)) continue;
      out[k] = p;
    }
    return Object.keys(out).length ? out : undefined;
  }
  return v;
}

function slimItem(i) {
  return prune({
    id: i.id,
    productCode: i.productCode,
    qty: i.qty,
    serialNumber: i.serialNumber,
    modelNumber: i.modelNumber,
    voltage: i.voltage,
    laserWattage: i.laserWattage,
    currentStage: i.currentStage,
    manufacturer: i.manufacturer?.name,
    isOrdered: i.isOrdered,
    orderedAt: i.orderedAt,
    itemPrice: i.itemPrice,
    notes: i.notes,
    privateItemNote: i.privateItemNote,
    archived: i.archivedAt ? true : undefined,
  }) || {};
}

function slimAccount(a) {
  if (!a) return undefined;
  return prune({ id: a.id, name: a.name, contactName: a.contactName, email: a.email, phone: a.phone, address: a.address, machineVoltage: a.machineVoltage, notes: a.notes });
}

function slimOrder(o, detail = false) {
  const base = {
    id: o.id,
    poNumber: o.poNumber,
    salesRep: o.sku,
    account: slimAccount(o.account),
    currentStage: o.currentStage,
    orderDate: o.orderDate,
    etaDate: o.etaDate,
    onsiteInstallationDate: o.onsiteInstallationDate,
    isLocked: o.isLocked || undefined,
    isArchived: o.isArchived || undefined,
    createdBy: o.createdBy?.name,
    createdAt: o.createdAt,
    trackingUrl: trackingUrl(o.trackingToken),
    appUrl: orderUrl(o.id),
    items: (o.items || []).filter((i) => detail || !i.archivedAt).map(slimItem),
  };
  if (detail) {
    Object.assign(base, {
      internalNotes: o.internalNotes,
      discount: o.discount,
      customerDocsLink: o.customerDocsLink,
      trackingNumber: o.trackingNumber,
      shippingCarrier: o.shippingCarrier,
      commissionReps: o.commissionReps,
      stageHistory: (o.statusEvents || []).slice(-20).map((e) => ({ stage: e.stage, at: e.createdAt, note: e.note || undefined })),
      recentActivity: (o.auditLogs || []).map((l) => ({ action: l.action, by: l.performedBy?.name || l.performedByName, at: l.createdAt })),
    });
  }
  return prune(base);
}

function textResult(obj) {
  return { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 1) }] };
}

function errorResult(message, meta) {
  return { isError: true, content: [{ type: 'text', text: message }], ...(meta ? { _meta: meta } : {}) };
}

const contains = (hay, q) => String(hay || '').toLowerCase().includes(String(q || '').toLowerCase());

// ---------------------------------------------------------------- registry

export function registerTools(server, ctx) {
  const { user, scopes } = ctx;
  const call = (method, path, opts) => api(user, method, path, opts);

  function tool(name, { title, description, input = {}, write = false, destructive = false, idempotent = false, fileParams }, handler) {
    const needed = write ? ['read', 'write'] : ['read'];
    server.registerTool(
      name,
      {
        title,
        description,
        inputSchema: input,
        annotations: {
          title,
          readOnlyHint: !write,
          destructiveHint: write ? destructive : false,
          idempotentHint: write ? idempotent : true,
          openWorldHint: false,
        },
        _meta: {
          securitySchemes: [{ type: 'oauth2', scopes: needed }],
          ...(fileParams ? { 'openai/fileParams': fileParams } : {}),
        },
      },
      async (args) => {
        if (write && !scopes.includes('write')) {
          return errorResult('This connection only has read access. Reconnect and allow write access to make changes.', {
            'mcp/www_authenticate': [wwwAuthenticate({ error: 'insufficient_scope', description: 'write scope required', scope: 'read write' })],
          });
        }
        try {
          return textResult(await handler(args || {}));
        } catch (e) {
          if (e instanceof BackendError) {
            return errorResult(`Order Tracker returned ${e.status}: ${e.message}`);
          }
          console.error(`[MCP] tool ${name} failed:`, e);
          return errorResult(`Tool failed: ${e.message}`);
        }
      }
    );
  }

  const limitArg = z.number().int().min(1).max(100).optional().describe('Max results (default 25)');

  // ============================================================ READ

  tool('whoami', {
    title: 'Who am I',
    description: 'Show the Order Tracker user this connection acts as, their role, and the granted access.',
  }, async () => ({ id: user.id, name: user.name, email: user.email, role: user.role, access: scopes }));

  tool('search', {
    title: 'Search Order Tracker',
    description: 'Search across orders, order-tracker accounts, invoicing customers, estimates and invoices. Returns ids for the fetch tool. Matches PO number, sales rep, account/contact/company name, email, phone, product code, serial number, estimate/invoice/customer numbers.',
    input: { query: z.string().min(2).describe('Search text') },
  }, async ({ query }) => {
    const settle = (p) => p.then((v) => v, () => []);
    const [orders, accounts, customers, estimates, invoices] = await Promise.all([
      settle(call('GET', '/orders', { query: { search: query, includeArchived: 'all' } })),
      settle(call('GET', '/accounts')),
      settle(call('GET', '/customers', { query: { search: query } })),
      settle(call('GET', '/estimates', { query: { search: query } })),
      settle(call('GET', '/invoices', { query: { search: query } })),
    ]);
    const results = [];
    for (const o of (orders || []).slice(0, 15)) {
      results.push({ id: `order:${o.id}`, title: `Order ${o.poNumber || o.id} -- ${o.account?.name || ''} (${o.currentStage})`, url: orderUrl(o.id) });
    }
    for (const a of (accounts || []).filter((a) => [a.name, a.contactName, a.email, a.phone].some((f) => contains(f, query))).slice(0, 10)) {
      results.push({ id: `account:${a.id}`, title: `Account ${a.name}${a.contactName ? ` (${a.contactName})` : ''}`, url: `${PUBLIC_ORIGIN}/admin` });
    }
    for (const c of (customers || []).slice(0, 10)) {
      results.push({ id: `customer:${c.id}`, title: `Customer ${c.customerNumber || ''} ${[c.firstName, c.lastName].filter(Boolean).join(' ')}${c.companyName ? ` -- ${c.companyName}` : ''}`.trim(), url: invUrl('customers', c.id) });
    }
    for (const e of (estimates || []).slice(0, 10)) {
      results.push({ id: `estimate:${e.id}`, title: `Estimate ${e.estimateNumber || e.id} (${e.status || ''})`, url: invUrl('estimates', e.id) });
    }
    for (const i of (invoices || []).slice(0, 10)) {
      results.push({ id: `invoice:${i.id}`, title: `Invoice ${i.invoiceNumber || i.id} (${i.status || ''})`, url: invUrl('invoices', i.id) });
    }
    return { results };
  });

  tool('fetch', {
    title: 'Fetch record',
    description: 'Fetch the full record for an id returned by search, e.g. "order:abc123", "account:...", "customer:...", "estimate:...", "invoice:...".',
    input: { id: z.string().describe('Prefixed id from search') },
  }, async ({ id }) => {
    const [kind, ...rest] = String(id).split(':');
    const rid = rest.join(':');
    if (!rid) throw new Error('id must look like "order:<id>"');
    let data; let title; let url;
    if (kind === 'order') {
      const o = await call('GET', `/orders/${seg(rid)}`);
      data = slimOrder(o, true); title = `Order ${o.poNumber || o.id}`; url = orderUrl(o.id);
    } else if (kind === 'account') {
      const a = await call('GET', `/accounts/${seg(rid)}`);
      data = prune(a); title = `Account ${a.name}`; url = `${PUBLIC_ORIGIN}/admin`;
    } else if (kind === 'customer') {
      const c = await call('GET', `/customers/${seg(rid)}`);
      data = prune(c); title = `Customer ${c.customerNumber || rid}`; url = invUrl('customers', rid);
    } else if (kind === 'estimate') {
      const e = await call('GET', `/estimates/${seg(rid)}`);
      data = prune(e); title = `Estimate ${e.estimateNumber || rid}`; url = invUrl('estimates', rid);
    } else if (kind === 'invoice') {
      const i = await call('GET', `/invoices/${seg(rid)}`);
      data = prune(i); title = `Invoice ${i.invoiceNumber || rid}`; url = invUrl('invoices', rid);
    } else {
      throw new Error(`Unknown record type "${kind}"`);
    }
    return { id, title, text: JSON.stringify(data, null, 1), url, metadata: { type: kind } };
  });

  tool('search_orders', {
    title: 'Search orders',
    description: 'List production orders, newest first. Filter by free text (PO, sales rep, account/contact name, product code, serial number, manufacturer), stage, or account. Returns order + item stages.',
    input: {
      query: z.string().optional().describe('Free-text search'),
      stage: STAGE_ENUM.optional().describe('Only orders at this order-level stage'),
      accountId: z.string().optional(),
      archived: z.enum(['exclude', 'only', 'include']).optional().describe('Default exclude'),
      limit: limitArg,
    },
  }, async ({ query, stage, accountId, archived = 'exclude', limit = 25 }) => {
    const includeArchived = archived === 'only' ? 'true' : archived === 'include' ? 'all' : undefined;
    const orders = await call('GET', '/orders', { query: { search: query, stage, accountId, includeArchived } });
    return { total: orders.length, showing: Math.min(limit, orders.length), orders: orders.slice(0, limit).map((o) => slimOrder(o)) };
  });

  tool('get_order', {
    title: 'Get order',
    description: 'Full detail for one order: account, items (stage, serial, manufacturer, price), internal notes, stage history, commission reps, recent activity, tracking link.',
    input: { orderId: z.string() },
  }, async ({ orderId }) => slimOrder(await call('GET', `/orders/${seg(orderId)}`), true));

  tool('list_accounts', {
    title: 'List customer accounts',
    description: 'Order-tracker customer accounts (the companies orders belong to). Optional text filter on name, contact, email, phone.',
    input: { query: z.string().optional(), limit: limitArg },
  }, async ({ query, limit = 25 }) => {
    let rows = await call('GET', '/accounts');
    if (query) rows = rows.filter((a) => [a.name, a.contactName, a.email, a.phone].some((f) => contains(f, query)));
    return { total: rows.length, accounts: rows.slice(0, limit).map(slimAccount) };
  });

  tool('get_account', {
    title: 'Get account',
    description: 'One order-tracker account with its orders.',
    input: { accountId: z.string() },
  }, async ({ accountId }) => {
    const [account, orders] = await Promise.all([
      call('GET', `/accounts/${seg(accountId)}`),
      call('GET', '/orders', { query: { accountId, includeArchived: 'all' } }),
    ]);
    return { account: slimAccount(account), orders: orders.map((o) => slimOrder(o)) };
  });

  tool('search_customers', {
    title: 'Search invoicing customers',
    description: 'Invoicing-side customers (used for estimates and invoices). Search by customer number, name, company, email, phone.',
    input: { query: z.string().optional(), status: z.string().optional(), limit: limitArg },
  }, async ({ query, status, limit = 25 }) => {
    const rows = await call('GET', '/customers', { query: { search: query, status } });
    return { total: rows.length, customers: rows.slice(0, limit).map((c) => prune(c)) };
  });

  tool('get_customer', {
    title: 'Get invoicing customer',
    description: 'One invoicing customer with contacts and related records.',
    input: { customerId: z.string() },
  }, async ({ customerId }) => prune(await call('GET', `/customers/${seg(customerId)}`)));

  tool('search_estimates', {
    title: 'Search estimates',
    description: 'List estimates/quotes, newest first. Filter by text (estimate number or customer), status, customer, date range (YYYY-MM-DD).',
    input: {
      query: z.string().optional(), status: z.string().optional(), customerId: z.string().optional(),
      dateFrom: z.string().optional(), dateTo: z.string().optional(), limit: limitArg,
    },
  }, async ({ query, status, customerId, dateFrom, dateTo, limit = 25 }) => {
    const rows = await call('GET', '/estimates', { query: { search: query, status, customerId, dateFrom, dateTo } });
    return { total: rows.length, estimates: rows.slice(0, limit).map((e) => prune({ ...e, items: undefined, appUrl: invUrl('estimates', e.id) })) };
  });

  tool('get_estimate', {
    title: 'Get estimate',
    description: 'One estimate with line items and totals.',
    input: { estimateId: z.string() },
  }, async ({ estimateId }) => prune({ ...(await call('GET', `/estimates/${seg(estimateId)}`)), appUrl: invUrl('estimates', estimateId) }));

  tool('search_invoices', {
    title: 'Search invoices',
    description: 'List invoices, newest first. Filter by text, status, customer, overdue, date range (YYYY-MM-DD).',
    input: {
      query: z.string().optional(), status: z.string().optional(), customerId: z.string().optional(),
      overdue: z.boolean().optional(), dateFrom: z.string().optional(), dateTo: z.string().optional(), limit: limitArg,
    },
  }, async ({ query, status, customerId, overdue, dateFrom, dateTo, limit = 25 }) => {
    const rows = await call('GET', '/invoices', { query: { search: query, status, customerId, overdue: overdue ? 'true' : undefined, dateFrom, dateTo } });
    return { total: rows.length, invoices: rows.slice(0, limit).map((i) => prune({ ...i, items: undefined, appUrl: invUrl('invoices', i.id) })) };
  });

  tool('get_invoice', {
    title: 'Get invoice',
    description: 'One invoice with line items, payment schedule, payments and balance.',
    input: { invoiceId: z.string() },
  }, async ({ invoiceId }) => prune({ ...(await call('GET', `/invoices/${seg(invoiceId)}`)), appUrl: invUrl('invoices', invoiceId) }));

  tool('search_leads', {
    title: 'Search leads',
    description: 'List sales leads. Filter by text, status, source.',
    input: { query: z.string().optional(), status: z.string().optional(), source: z.string().optional(), limit: limitArg },
  }, async ({ query, status, source, limit = 25 }) => {
    const rows = await call('GET', '/leads', { query: { search: query, status, source } });
    return { total: rows.length, leads: rows.slice(0, limit).map((l) => prune(l)) };
  });

  tool('search_products', {
    title: 'Search products',
    description: 'Product catalog used on estimates and invoices (machines, options, consumables) with prices. Active products only unless includeInactive. For imports, search by SKU first to avoid duplicates.',
    input: { query: z.string().optional(), category: z.string().optional(), includeInactive: z.boolean().optional(), limit: limitArg },
  }, async ({ query, category, includeInactive, limit = 25 }) => {
    const rows = await call('GET', '/products', { query: { search: query, category, includeInactive: includeInactive ? 'true' : undefined } });
    return { total: rows.length, products: rows.slice(0, limit).map((p) => prune(p)) };
  });

  tool('get_product', {
    title: 'Get product',
    description: 'One catalog product with its full stored record (complete description, price, cost, margin, attachments). Use after create_product/update_product to verify.',
    input: { productId: z.string() },
  }, async ({ productId }) => prune(await call('GET', `/products/${seg(productId)}`)));

  tool('get_my_commissions', {
    title: 'My commissions',
    description: "The connected user's own commission payouts and year totals (calculated, pending, approved, paid, projected).",
    input: { year: z.number().int().optional().describe('Defaults to current year'), status: z.string().optional() },
  }, async ({ year, status }) => {
    const y = year || new Date().getFullYear();
    const [summary, payouts] = await Promise.all([
      call('GET', '/commissions/my/summary', { query: { year: y } }),
      call('GET', '/commissions/my', { query: { year: y, status } }),
    ]);
    return { summary, payouts: prune(payouts) };
  });

  tool('get_order_commission', {
    title: 'Order commission',
    description: 'Commission record for one order: reps, split percentages, phases and payout status.',
    input: { orderId: z.string() },
  }, async ({ orderId }) => prune(await call('GET', `/commissions/order/${seg(orderId)}`)));

  tool('list_calendar_events', {
    title: 'Calendar events',
    description: 'Installs, time off and other calendar events in a date range (YYYY-MM-DD).',
    input: { start: z.string(), end: z.string() },
  }, async ({ start, end }) => prune(await call('GET', '/calendar/events', { query: { start, end } })) || []);

  tool('sales_summary', {
    title: 'Year-to-date sales',
    description: 'Total item value of orders created this calendar year (scoped to what the user may see).',
  }, async () => call('GET', '/orders/yearly-total'));

  tool('list_reference_data', {
    title: 'Reference data',
    description: 'Lookup lists needed for writes: order stages in pipeline order, sales reps (valid salesRep values), active manufacturers (ids), internal users (ids for calendar assignees).',
  }, async () => {
    const settle = (p) => p.then((v) => v, () => []);
    const [salesReps, manufacturers, internalUsers] = await Promise.all([
      settle(call('GET', '/users/sales-reps')),
      settle(call('GET', '/manufacturers/active')),
      settle(call('GET', '/users/internal')),
    ]);
    return {
      stages: STAGES,
      stageRules: 'Stages advance one step at a time unless allowFastForward is true. Moving backward is only allowed for items with allowBackward.',
      paymentMethods: ['CHECK', 'CASH', 'WIRE', 'OTHER'],
      calendarEventTypes: ['INSTALL', 'TIME_OFF', 'BLOCKED', 'OTHER'],
      salesReps: salesReps.map((r) => r.name),
      manufacturers,
      internalUsers,
    };
  });

  // ============================================================ WRITE

  const orderItemInput = z.object({
    productCode: z.string().describe('Machine/product code, e.g. "FL-3015 3kW"'),
    qty: z.number().int().min(1).optional(),
    serialNumber: z.string().optional(),
    modelNumber: z.string().optional(),
    voltage: z.string().optional(),
    laserWattage: z.string().optional(),
    notes: z.string().optional(),
  });

  tool('create_account', {
    title: 'Create account',
    description: 'Create an order-tracker customer account (needed before create_order). Check list_accounts first to avoid duplicates.',
    input: {
      name: z.string().describe('Company name'),
      contactName: z.string().optional(), email: z.string().optional(), phone: z.string().optional(),
      address: z.string().optional(), machineVoltage: z.string().optional(), notes: z.string().optional(),
    },
    write: true,
  }, async (args) => slimAccount(await call('POST', '/accounts', { body: args })));

  tool('create_order', {
    title: 'Create order',
    description: 'Create a production order for an account. salesRep must be a name from list_reference_data.salesReps. Items start in PENDING_FUNDING.',
    input: {
      accountId: z.string(),
      poNumber: z.string().optional(),
      salesRep: z.string().optional().describe('Sales rep name (stored as the order SKU field)'),
      orderDate: z.string().optional().describe('YYYY-MM-DD, default today'),
      discount: z.number().optional(),
      items: z.array(orderItemInput).min(1),
    },
    write: true,
  }, async ({ accountId, poNumber, salesRep, orderDate, discount, items }) => {
    const o = await call('POST', '/orders', { body: { accountId, poNumber, sku: salesRep, orderDate, discount, items } });
    return slimOrder(o, true);
  });

  tool('add_order_items', {
    title: 'Add items to order',
    description: 'Add one or more items to an existing (unlocked) order.',
    input: { orderId: z.string(), items: z.array(orderItemInput).min(1) },
    write: true,
  }, async ({ orderId, items }) => prune(await call('POST', `/orders/${seg(orderId)}/items`, { body: { items } })));

  tool('update_order_item', {
    title: 'Update order item',
    description: 'Change fields on one order item. Only send the fields to change. manufacturerId comes from list_reference_data.',
    input: {
      orderId: z.string(), itemId: z.string(),
      productCode: z.string().optional(), qty: z.number().int().min(1).optional(),
      serialNumber: z.string().optional(), modelNumber: z.string().optional(),
      voltage: z.string().optional(), laserWattage: z.string().optional(),
      notes: z.string().optional(), privateItemNote: z.string().optional(),
      itemPrice: z.number().optional(), manufacturerId: z.string().optional(),
      hasExtendedShipping: z.boolean().optional(),
    },
    write: true,
    idempotent: true,
  }, async ({ orderId, itemId, ...fields }) => {
    const body = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    if (Object.keys(body).length === 0) throw new Error('No fields to update');
    return prune(await call('PATCH', `/orders/${seg(orderId)}/items/${seg(itemId)}`, { body }));
  });

  tool('set_order_internal_notes', {
    title: 'Set internal notes',
    description: 'Write the internal (staff-only) notes on an order. mode "append" adds a dated line; "replace" overwrites.',
    input: { orderId: z.string(), text: z.string(), mode: z.enum(['append', 'replace']).optional().describe('Default append') },
    write: true,
    destructive: true,
  }, async ({ orderId, text, mode = 'append' }) => {
    let notes = text;
    if (mode === 'append') {
      const o = await call('GET', `/orders/${seg(orderId)}`);
      const stamp = new Date().toISOString().slice(0, 10);
      notes = [o.internalNotes, `[${stamp} ${user.name}] ${text}`].filter(Boolean).join('\n');
    }
    await call('PATCH', `/orders/${seg(orderId)}/internal-notes`, { body: { internalNotes: notes } });
    return { ok: true, orderId, internalNotes: notes };
  });

  tool('change_order_stage', {
    title: 'Change order stage',
    description: 'Move a whole order to a new stage. Fires commission and invoice-schedule triggers and customer/internal notifications exactly like the board. Normal moves are one step forward; set allowFastForward to skip ahead.',
    input: { orderId: z.string(), nextStage: STAGE_ENUM, note: z.string().optional(), allowFastForward: z.boolean().optional() },
    write: true,
    destructive: true,
  }, async ({ orderId, nextStage, note, allowFastForward }) =>
    prune(await call('POST', `/orders/${seg(orderId)}/stage`, { body: { nextStage, note, allowFastForward: !!allowFastForward } })));

  tool('change_item_stage', {
    title: 'Change item stage',
    description: 'Move one item to a new stage. Fires item-level commission/notification triggers like the board. One step forward by default; allowFastForward skips ahead, allowBackward moves back.',
    input: {
      orderId: z.string(), itemId: z.string(), nextStage: STAGE_ENUM, note: z.string().optional(),
      allowFastForward: z.boolean().optional(), allowBackward: z.boolean().optional(),
    },
    write: true,
    destructive: true,
  }, async ({ orderId, itemId, nextStage, note, allowFastForward, allowBackward }) =>
    prune(await call('POST', `/orders/${seg(orderId)}/items/${seg(itemId)}/stage`, {
      body: { nextStage, note, allowFastForward: !!allowFastForward, allowBackward: !!allowBackward },
    })));

  tool('set_item_ordered', {
    title: 'Mark item ordered',
    description: 'Mark (ordered=true) or unmark (ordered=false) an item as ordered from the manufacturer.',
    input: { orderId: z.string(), itemId: z.string(), ordered: z.boolean() },
    write: true,
    idempotent: true,
  }, async ({ orderId, itemId, ordered }) =>
    prune(await call('POST', `/orders/${seg(orderId)}/items/${seg(itemId)}/${ordered ? 'ordered' : 'unordered'}`, { body: {} })) || { ok: true });

  tool('create_customer', {
    title: 'Create invoicing customer',
    description: 'Create an invoicing customer (needed for estimates/invoices). Search first to avoid duplicates. defaultPaymentScheduleType defaults to 50_40_10.',
    input: {
      firstName: z.string(), lastName: z.string(), email: z.string(),
      phone: z.string().optional(), companyName: z.string().optional(),
      billingAddress: z.string().optional(), billingCity: z.string().optional(), billingState: z.string().optional(),
      billingZipCode: z.string().optional(), billingCountry: z.string().optional(),
      sameAsBilling: z.boolean().optional(),
      shippingAddress: z.string().optional(), shippingCity: z.string().optional(), shippingState: z.string().optional(),
      shippingZipCode: z.string().optional(), shippingCountry: z.string().optional(),
      taxExempt: z.boolean().optional(), defaultPaymentScheduleType: z.string().optional(),
      notes: z.string().optional(), leadId: z.string().optional(),
    },
    write: true,
  }, async (args) => prune(await call('POST', '/customers', { body: args })));

  const lineItem = z.object({
    name: z.string(),
    description: z.string().optional(),
    quantity: z.number().min(0).optional(),
    unitPrice: z.number().describe('Price per unit in USD'),
    productId: z.string().optional().describe('Catalog product id from search_products'),
    sku: z.string().optional(),
    taxable: z.boolean().optional(),
  });

  tool('create_estimate', {
    title: 'Create estimate',
    description: 'Create a draft estimate/quote for an invoicing customer with line items. Prices come from search_products unless the user gives them.',
    input: {
      customerId: z.string(),
      items: z.array(lineItem).min(1),
      estimateDate: z.string().optional(), expiryDate: z.string().optional(),
      taxRate: z.number().optional(),
      discountType: z.enum(['PERCENTAGE', 'FIXED']).optional(), discountValue: z.number().optional(),
      shippingAmount: z.number().optional(),
      notes: z.string().optional().describe('Customer-visible notes'),
      internalNotes: z.string().optional(),
    },
    write: true,
  }, async (args) => {
    const e = await call('POST', '/estimates', { body: args });
    return prune({ ...e, appUrl: invUrl('estimates', e.id) });
  });

  tool('add_estimate_item', {
    title: 'Add estimate line',
    description: 'Add a line to an estimate: either a catalog productId, or a custom line (customName + customPrice).',
    input: {
      estimateId: z.string(), productId: z.string().optional(), quantity: z.number().min(0).optional(),
      customName: z.string().optional(), customDescription: z.string().optional(), customPrice: z.number().optional(),
      taxable: z.boolean().optional(),
    },
    write: true,
  }, async ({ estimateId, ...body }) => prune(await call('POST', `/estimates/${seg(estimateId)}/items`, { body })));

  tool('convert_estimate_to_invoice', {
    title: 'Convert estimate to invoice',
    description: 'Turn an accepted estimate into an invoice. Uses the customer default payment schedule unless one is given.',
    input: {
      estimateId: z.string(), paymentScheduleType: z.string().optional(),
      notes: z.string().optional(), internalNotes: z.string().optional(),
    },
    write: true,
  }, async ({ estimateId, ...body }) => {
    const i = await call('POST', `/invoices/from-estimate/${seg(estimateId)}`, { body });
    return prune({ ...i, appUrl: i?.id ? invUrl('invoices', i.id) : undefined });
  });

  tool('create_invoice', {
    title: 'Create invoice',
    description: 'Create an invoice directly (without an estimate) for an invoicing customer.',
    input: {
      customerId: z.string(),
      items: z.array(lineItem).min(1),
      invoiceDate: z.string().optional(), dueDate: z.string().optional(),
      paymentScheduleType: z.string().optional(),
      taxRate: z.number().optional(),
      discountType: z.enum(['PERCENTAGE', 'FIXED']).optional(), discountValue: z.number().optional(),
      shippingAmount: z.number().optional(),
      notes: z.string().optional(), internalNotes: z.string().optional(),
    },
    write: true,
  }, async (args) => {
    const i = await call('POST', '/invoices', { body: args });
    return prune({ ...i, appUrl: invUrl('invoices', i.id) });
  });

  tool('record_invoice_payment', {
    title: 'Record invoice payment',
    description: 'Record a payment that was received (check, cash, wire) against an invoice. Does not charge anyone. Optionally tie it to a payment-schedule row.',
    input: {
      invoiceId: z.string(),
      amount: z.number().positive(),
      paymentMethod: z.enum(['CHECK', 'CASH', 'WIRE', 'OTHER']),
      paymentDate: z.string().optional(),
      checkNumber: z.string().optional(), wireReference: z.string().optional(), referenceNumber: z.string().optional(),
      notes: z.string().optional(), scheduleItemId: z.string().optional(),
    },
    write: true,
    destructive: true,
  }, async ({ invoiceId, ...body }) => prune(await call('POST', `/invoices/${seg(invoiceId)}/payments`, { body })));

  tool('create_lead', {
    title: 'Create lead',
    description: 'Create a sales lead. Fails if a lead with the same email exists.',
    input: {
      firstName: z.string(), lastName: z.string(), email: z.string(),
      phone: z.string().optional(), company: z.string().optional(),
      city: z.string().optional(), state: z.string().optional(),
      source: z.string().optional(), interestedIn: z.string().optional(),
      budget: z.string().optional(), timeline: z.string().optional(),
      followUpDate: z.string().optional(), notes: z.string().optional(),
    },
    write: true,
  }, async (args) => prune(await call('POST', '/leads', { body: args })));

  tool('create_product', {
    title: 'Create product',
    description: 'Add a product to the catalog used on estimates and invoices. SKU must be unique; run search_products first to avoid duplicates. Requires ADMIN or SUPER_ADMIN.',
    input: {
      sku: z.string().min(1).describe('Unique SKU'),
      name: z.string().min(1),
      description: z.string().optional().describe('Sales description shown on estimates/invoices'),
      modelNumber: z.string().optional(),
      price: z.number().min(0).optional().describe('Sell price in USD (default 0)'),
      cost: z.number().min(0).optional().describe('Cost in USD, used for margin'),
      category: z.string().optional(),
      taxable: z.boolean().optional().describe('Default true'),
    },
    write: true,
  }, async (args) => prune(await call('POST', '/products', { body: args })));

  tool('update_product', {
    title: 'Update product',
    description: 'Change fields on a catalog product. Only send the fields to change. isActive=false hides it from new estimates. productId comes from search_products.',
    input: {
      productId: z.string(),
      sku: z.string().min(1).optional(), name: z.string().min(1).optional(),
      description: z.string().optional(), modelNumber: z.string().optional(),
      price: z.number().min(0).optional(), cost: z.number().min(0).optional(),
      category: z.string().optional(), taxable: z.boolean().optional(), isActive: z.boolean().optional(),
    },
    write: true,
    idempotent: true,
  }, async ({ productId, ...fields }) => {
    const body = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    if (Object.keys(body).length === 0) throw new Error('No fields to update');
    return prune(await call('PATCH', `/products/${seg(productId)}`, { body }));
  });

  const pick = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
  const needFields = (o) => { if (Object.keys(o).length === 0) throw new Error('No fields to update'); return o; };

  tool('delete_product', {
    title: 'Delete product',
    description: 'Deactivate a product (sets isActive=false; it is hidden from pickers but kept, with its attachments, and can be reactivated with update_product). This does NOT permanently delete. To remove a product for good use permanently_delete_product.',
    input: { productId: z.string() },
    write: true,
    destructive: true,
  }, async ({ productId }) => prune(await call('DELETE', `/products/${seg(productId)}`)) || { ok: true, productId });

  tool('permanently_delete_product', {
    title: 'Permanently delete product',
    description: 'Permanently delete a product record and its own attachments (cannot be undone). Refuses while any bundle, estimate, invoice or estimate template references the product and returns those blockers. Files that another product or bundle still uses (for example copies made with copy_product_attachments are separate files and are never touched) are kept. Call first with confirm=false to preview blockers and the attachment count, show that to the user, and only call again with confirm=true after the user explicitly confirms. Returns productId, name, attachmentsDeleted, filesDeleted and blockers.',
    input: {
      productId: z.string(),
      confirm: z.boolean().describe('false = preview only; true = delete (only after the user explicitly confirms)'),
    },
    write: true,
    destructive: true,
  }, async ({ productId, confirm }) => {
    try {
      return prune(await call('POST', `/products/${seg(productId)}/permanent-delete`, { body: { confirm: confirm === true } }));
    } catch (e) {
      if (e instanceof BackendError && e.status === 409 && e.body) return prune(e.body);
      throw e;
    }
  });

  // ---------------------------------------------------------- catalog extras

  const fileArgs = {
    file: fileInput.optional().describe('File attached in this chat (PDF, JPG, PNG, WEBP; max 10 MB)'),
    sourceUrl: z.string().optional().describe('Public https link to the file, if it is not attached in the chat'),
    fileName: z.string().optional().describe('Name to store it under (defaults to the original file name)'),
  };

  tool('list_product_categories', {
    title: 'Product categories',
    description: 'Distinct product categories already used in the catalog. Reuse these when creating products.',
  }, async () => call('GET', '/products/categories'));

  tool('list_product_attachments', {
    title: 'Product attachments',
    description: 'Files attached to a product (spec sheets, images) with their flags and links.',
    input: { productId: z.string() },
  }, async ({ productId }) => prune(await call('GET', `/products/${seg(productId)}/attachments`)) || []);

  tool('attach_product_file', {
    title: 'Attach file to product',
    description: 'Upload a spec sheet or image to a product. Pass the file attached in the chat, or a public https sourceUrl. Allowed: PDF, JPG, PNG, WEBP up to 10 MB. includeInEstimate (default true) adds it to estimate PDFs; isPrimary marks the main image. Call once per product when one file covers several products.',
    input: {
      productId: z.string(),
      ...fileArgs,
      includeInEstimate: z.boolean().optional(),
      includeInInvoice: z.boolean().optional(),
      isPrimary: z.boolean().optional(),
    },
    write: true,
    fileParams: ['file'],
  }, async ({ productId, file, sourceUrl, fileName, includeInEstimate, includeInInvoice, isPrimary }) => {
    const f = await fetchToolFile({ file, sourceUrl, fileName });
    const res = await apiUpload(user, `/products/${seg(productId)}/attachments`, {
      fields: { includeInEstimate, includeInInvoice, isPrimary },
      file: f,
    });
    return { ...prune(res), uploaded: { name: f.name, type: f.type, bytes: f.buffer.length } };
  });

  tool('update_product_attachment', {
    title: 'Update product attachment',
    description: 'Change an attachment\'s flags: includeInEstimate, includeInInvoice, isPrimary, sortOrder.',
    input: {
      productId: z.string(), attachmentId: z.string(),
      includeInEstimate: z.boolean().optional(), includeInInvoice: z.boolean().optional(),
      isPrimary: z.boolean().optional(), sortOrder: z.number().int().optional(),
    },
    write: true,
    idempotent: true,
  }, async ({ productId, attachmentId, ...f }) =>
    prune(await call('PATCH', `/products/${seg(productId)}/attachments/${seg(attachmentId)}`, { body: needFields(pick(f)) })));

  tool('delete_product_attachment', {
    title: 'Delete product attachment',
    description: 'Remove a file from a product (also deletes it from storage).',
    input: { productId: z.string(), attachmentId: z.string() },
    write: true,
    destructive: true,
  }, async ({ productId, attachmentId }) =>
    prune(await call('DELETE', `/products/${seg(productId)}/attachments/${seg(attachmentId)}`)) || { ok: true, attachmentId });

  tool('search_bundles', {
    title: 'Search bundles',
    description: 'Product bundles (packages of catalog products sold together, e.g. machine + options).',
    input: { query: z.string().optional(), includeInactive: z.boolean().optional(), limit: limitArg },
  }, async ({ query, includeInactive, limit = 25 }) => {
    const rows = await call('GET', '/bundles', { query: { search: query, includeInactive: includeInactive ? 'true' : undefined } });
    return { total: rows.length, bundles: rows.slice(0, limit).map((b) => prune(b)) };
  });

  tool('get_bundle', {
    title: 'Get bundle',
    description: 'One bundle with its component products, quantities, computed price/cost and attachments.',
    input: { bundleId: z.string() },
  }, async ({ bundleId }) => prune(await call('GET', `/bundles/${seg(bundleId)}`)));

  const bundleItem = z.object({ productId: z.string(), quantity: z.number().min(0).optional() });

  tool('create_bundle', {
    title: 'Create bundle',
    description: 'Create a bundle from catalog products. Price and cost are computed from the components. SKU is generated if omitted.',
    input: {
      name: z.string().min(1), sku: z.string().optional(), description: z.string().optional(),
      items: z.array(bundleItem).optional(),
    },
    write: true,
  }, async (args) => prune(await call('POST', '/bundles', { body: args })));

  tool('update_bundle', {
    title: 'Update bundle',
    description: 'Change bundle name, SKU, description or active status. Price is always recomputed from components.',
    input: {
      bundleId: z.string(), name: z.string().optional(), sku: z.string().optional(),
      description: z.string().optional(), isActive: z.boolean().optional(),
    },
    write: true,
    idempotent: true,
  }, async ({ bundleId, ...f }) => prune(await call('PATCH', `/bundles/${seg(bundleId)}`, { body: needFields(pick(f)) })));

  tool('add_bundle_item', {
    title: 'Add product to bundle',
    description: 'Add a catalog product to a bundle.',
    input: { bundleId: z.string(), productId: z.string(), quantity: z.number().min(0).optional() },
    write: true,
  }, async ({ bundleId, ...body }) => prune(await call('POST', `/bundles/${seg(bundleId)}/items`, { body: pick(body) })));

  tool('update_bundle_item', {
    title: 'Update bundle line',
    description: 'Change quantity or order of a product inside a bundle. itemId comes from get_bundle.',
    input: { bundleId: z.string(), itemId: z.string(), quantity: z.number().min(0).optional(), sortOrder: z.number().int().optional() },
    write: true,
    idempotent: true,
  }, async ({ bundleId, itemId, ...f }) => prune(await call('PATCH', `/bundles/${seg(bundleId)}/items/${seg(itemId)}`, { body: needFields(pick(f)) })));

  tool('delete_bundle_item', {
    title: 'Remove product from bundle',
    description: 'Remove a product line from a bundle.',
    input: { bundleId: z.string(), itemId: z.string() },
    write: true,
    destructive: true,
  }, async ({ bundleId, itemId }) => prune(await call('DELETE', `/bundles/${seg(bundleId)}/items/${seg(itemId)}`)) || { ok: true, itemId });

  tool('delete_bundle', {
    title: 'Delete bundle',
    description: 'Delete a bundle. The component products are not affected. Confirm with the user first.',
    input: { bundleId: z.string() },
    write: true,
    destructive: true,
  }, async ({ bundleId }) => prune(await call('DELETE', `/bundles/${seg(bundleId)}`)) || { ok: true, bundleId });

  tool('attach_bundle_file', {
    title: 'Attach file to bundle',
    description: 'Upload a spec sheet or image to a bundle (chat attachment or public https sourceUrl). PDF, JPG, PNG, WEBP up to 10 MB.',
    input: { bundleId: z.string(), ...fileArgs, includeInEstimate: z.boolean().optional() },
    write: true,
    fileParams: ['file'],
  }, async ({ bundleId, file, sourceUrl, fileName, includeInEstimate }) => {
    const f = await fetchToolFile({ file, sourceUrl, fileName });
    const res = await apiUpload(user, `/bundles/${seg(bundleId)}/attachments`, { fields: { includeInEstimate }, file: f });
    return { ...prune(res), uploaded: { name: f.name, type: f.type, bytes: f.buffer.length } };
  });

  tool('delete_bundle_attachment', {
    title: 'Delete bundle attachment',
    description: 'Remove a file from a bundle.',
    input: { bundleId: z.string(), attachmentId: z.string() },
    write: true,
    destructive: true,
  }, async ({ bundleId, attachmentId }) =>
    prune(await call('DELETE', `/bundles/${seg(bundleId)}/attachments/${seg(attachmentId)}`)) || { ok: true, attachmentId });

  tool('update_order', {
    title: 'Update order',
    description: 'Change order header fields: PO number, sales rep, dates, tracking, order-level discount, customer docs link. Only send what changes. Changing salesRep or discount updates the commission like the app does.',
    input: {
      orderId: z.string(),
      poNumber: z.string().optional(),
      salesRep: z.string().optional().describe('Name from list_reference_data.salesReps'),
      orderDate: z.string().optional(), etaDate: z.string().optional(), onsiteInstallationDate: z.string().optional(),
      trackingNumber: z.string().optional(), shippingCarrier: z.string().optional(),
      discount: z.number().min(0).optional().describe('Order-level discount in USD'),
      customerDocsLink: z.string().optional(),
    },
    write: true,
    idempotent: true,
  }, async ({ orderId, salesRep, customerDocsLink, ...rest }) => {
    const body = pick({ ...rest, sku: salesRep });
    if (customerDocsLink === undefined) needFields(body);
    // The route returns early after a docs-link change, so send it on its own.
    if (customerDocsLink !== undefined) await call('PATCH', `/orders/${seg(orderId)}`, { body: { customerDocsLink } });
    if (Object.keys(body).length) await call('PATCH', `/orders/${seg(orderId)}`, { body });
    return slimOrder(await call('GET', `/orders/${seg(orderId)}`), true);
  });

  tool('delete_order_item', {
    title: 'Delete order item',
    description: 'Remove an item (machine) from an order. Confirm with the user first.',
    input: { orderId: z.string(), itemId: z.string() },
    write: true,
    destructive: true,
  }, async ({ orderId, itemId }) => prune(await call('DELETE', `/orders/${seg(orderId)}/items/${seg(itemId)}`)) || { ok: true, itemId });

  tool('update_estimate', {
    title: 'Update estimate',
    description: 'Change estimate header fields and recalculate totals: tax rate, discount, shipping, expiry, status, notes, terms. Only send what changes.',
    input: {
      estimateId: z.string(),
      expiryDate: z.string().optional(),
      taxRate: z.number().min(0).optional().describe('Percent, e.g. 8.25'),
      discountType: z.enum(['PERCENTAGE', 'FIXED']).optional(), discountValue: z.number().min(0).optional(),
      shippingAmount: z.number().min(0).optional(),
      status: z.string().optional().describe('e.g. DRAFT, SENT, ACCEPTED, DECLINED'),
      notes: z.string().optional(), internalNotes: z.string().optional(), termsConditions: z.string().optional(),
    },
    write: true,
    idempotent: true,
  }, async ({ estimateId, ...f }) => prune({ ...(await call('PUT', `/estimates/${seg(estimateId)}`, { body: needFields(pick(f)) })), appUrl: invUrl('estimates', estimateId) }));

  tool('update_estimate_item', {
    title: 'Update estimate line',
    description: 'Change a line on an estimate (quantity, unit price, name, description, taxable, line discount). Totals are recalculated. itemId comes from get_estimate.',
    input: {
      estimateId: z.string(), itemId: z.string(),
      quantity: z.number().min(0).optional(), unitPrice: z.number().optional(),
      name: z.string().optional(), description: z.string().optional(), taxable: z.boolean().optional(),
      discountType: z.enum(['PERCENTAGE', 'FIXED']).optional(), discountValue: z.number().min(0).optional(),
    },
    write: true,
    idempotent: true,
  }, async ({ estimateId, itemId, ...f }) => prune(await call('PATCH', `/estimates/${seg(estimateId)}/items/${seg(itemId)}`, { body: needFields(pick(f)) })));

  tool('delete_estimate_item', {
    title: 'Delete estimate line',
    description: 'Remove a line from an estimate. Totals are recalculated.',
    input: { estimateId: z.string(), itemId: z.string() },
    write: true,
    destructive: true,
  }, async ({ estimateId, itemId }) => prune(await call('DELETE', `/estimates/${seg(estimateId)}/items/${seg(itemId)}`)) || { ok: true, itemId });

  tool('delete_estimate', {
    title: 'Delete estimate',
    description: 'Delete an estimate (soft delete, same as the app). Confirm with the user first.',
    input: { estimateId: z.string() },
    write: true,
    destructive: true,
  }, async ({ estimateId }) => {
    await call('DELETE', `/estimates/${seg(estimateId)}`);
    return { ok: true, estimateId, deleted: true };
  });

  tool('update_invoice', {
    title: 'Update invoice',
    description: 'Change invoice header fields and recalculate totals and balance: due date, payment terms, tax rate, discount, shipping, status, notes, terms. Only send what changes.',
    input: {
      invoiceId: z.string(),
      dueDate: z.string().optional(), paymentTerms: z.string().optional(),
      taxRate: z.number().min(0).optional().describe('Percent, e.g. 8.25'),
      discountType: z.enum(['PERCENTAGE', 'FIXED']).optional(), discountValue: z.number().min(0).optional(),
      shippingAmount: z.number().min(0).optional(),
      status: z.string().optional(),
      notes: z.string().optional(), internalNotes: z.string().optional(), termsConditions: z.string().optional(),
    },
    write: true,
    idempotent: true,
  }, async ({ invoiceId, ...f }) => prune({ ...(await call('PUT', `/invoices/${seg(invoiceId)}`, { body: needFields(pick(f)) })), appUrl: invUrl('invoices', invoiceId) }));

  tool('add_invoice_item', {
    title: 'Add invoice line',
    description: 'Add a line to an invoice: either a catalog productId, or a custom line (customName + customPrice). Totals are recalculated.',
    input: {
      invoiceId: z.string(), productId: z.string().optional(), quantity: z.number().min(0).optional(),
      customName: z.string().optional(), customDescription: z.string().optional(),
      customPrice: z.number().optional(), customCost: z.number().optional(), taxable: z.boolean().optional(),
    },
    write: true,
  }, async ({ invoiceId, ...f }) => prune(await call('POST', `/invoices/${seg(invoiceId)}/items`, { body: pick(f) })));

  tool('update_invoice_item', {
    title: 'Update invoice line',
    description: 'Change a line on an invoice (quantity, unit price, name, description, taxable). Totals are recalculated. itemId comes from get_invoice.',
    input: {
      invoiceId: z.string(), itemId: z.string(),
      quantity: z.number().min(0).optional(), unitPrice: z.number().optional(),
      name: z.string().optional(), description: z.string().optional(), taxable: z.boolean().optional(),
    },
    write: true,
    idempotent: true,
  }, async ({ invoiceId, itemId, ...f }) => prune(await call('PATCH', `/invoices/${seg(invoiceId)}/items/${seg(itemId)}`, { body: needFields(pick(f)) })));

  tool('delete_invoice_item', {
    title: 'Delete invoice line',
    description: 'Remove a line from an invoice. Totals are recalculated.',
    input: { invoiceId: z.string(), itemId: z.string() },
    write: true,
    destructive: true,
  }, async ({ invoiceId, itemId }) => prune(await call('DELETE', `/invoices/${seg(invoiceId)}/items/${seg(itemId)}`)) || { ok: true, itemId });

  tool('void_invoice', {
    title: 'Void invoice',
    description: 'Mark an invoice VOID. Refused if it has payments (refund those in the app first). Confirm with the user first.',
    input: { invoiceId: z.string() },
    write: true,
    destructive: true,
  }, async ({ invoiceId }) => prune(await call('POST', `/invoices/${seg(invoiceId)}/void`, { body: {} })));

  tool('delete_invoice', {
    title: 'Delete invoice',
    description: 'Delete an invoice (soft delete, same as the app). Confirm with the user first.',
    input: { invoiceId: z.string() },
    write: true,
    destructive: true,
  }, async ({ invoiceId }) => {
    await call('DELETE', `/invoices/${seg(invoiceId)}`);
    return { ok: true, invoiceId, deleted: true };
  });

  tool('add_comment', {
    title: 'Add comment',
    description: 'Add an internal comment to an estimate or invoice. @mentions notify users.',
    input: { content: z.string(), estimateId: z.string().optional(), invoiceId: z.string().optional() },
    write: true,
  }, async ({ content, estimateId, invoiceId }) => {
    if (!estimateId && !invoiceId) throw new Error('Give estimateId or invoiceId');
    return prune(await call('POST', '/comments', { body: { content, estimateId, invoiceId } }));
  });

  tool('create_calendar_event', {
    title: 'Create calendar event',
    description: 'Add a calendar event: INSTALL (link orderId), TIME_OFF, BLOCKED or OTHER. Dates YYYY-MM-DD. assigneeIds from list_reference_data.internalUsers.',
    input: {
      type: z.enum(['INSTALL', 'TIME_OFF', 'BLOCKED', 'OTHER']),
      title: z.string().optional(),
      startDate: z.string(), endDate: z.string().optional(),
      allDay: z.boolean().optional(),
      orderId: z.string().optional(), notes: z.string().optional(),
      assigneeIds: z.array(z.string()).optional(),
    },
    write: true,
  }, async (args) => prune(await call('POST', '/calendar/events', { body: args })));
}
