// api/src/utils/costVisibility.js
//
// Product/bundle cost and margin are visible to ADMIN, ACCOUNTANT and
// SUPER_ADMIN only. Agents (and anyone else) get catalog responses with every
// cost/margin field removed server-side, so nothing reaches their browser.

const COST_ROLES = ['SUPER_ADMIN', 'ACCOUNTANT', 'ADMIN'];

const COST_KEYS = new Set([
  'cost', 'unitCost', 'margin', 'marginPercent', 'marginAmount', 'componentCost', 'totalCost',
]);

export function canSeeCost(user) {
  return !!user && COST_ROLES.includes(user.role);
}

export function stripCost(value) {
  if (Array.isArray(value)) return value.map(stripCost);
  if (value && typeof value === 'object' && !(value instanceof Date) && !Buffer.isBuffer(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (COST_KEYS.has(k)) continue;
      out[k] = stripCost(v);
    }
    return out;
  }
  return value;
}

// Router middleware: strip cost/margin from every GET response for users who
// may not see them.
export function hideCostFromNonAdmins(req, res, next) {
  if (req.method === 'GET' && !canSeeCost(req.user)) {
    const json = res.json.bind(res);
    res.json = (body) => json(stripCost(body));
  }
  next();
}

// Estimate/invoice line items built in the browser copy unitCost from the
// catalog. Agents no longer receive cost, so fill any missing unitCost from the
// product at creation time (same value the line would have had before).
export async function fillMissingUnitCosts(prisma, items) {
  const missing = items.filter((i) => i.productId && (i.unitCost === undefined || i.unitCost === null || i.unitCost === ''));
  if (missing.length === 0) return items;
  const ids = [...new Set(missing.map((i) => i.productId))];
  const products = await prisma.product.findMany({ where: { id: { in: ids } }, select: { id: true, cost: true } });
  const costById = new Map(products.map((p) => [p.id, p.cost]));
  for (const item of missing) {
    const c = costById.get(item.productId);
    if (c !== undefined && c !== null) item.unitCost = c;
  }
  return items;
}

// Middleware for POST /estimates and POST /invoices: backfill unitCost on
// body items before the route copies them.
export function backfillItemCosts(prisma) {
  return async (req, res, next) => {
    try {
      if (req.method === 'POST' && req.path === '/' && Array.isArray(req.body?.items)) {
        await fillMissingUnitCosts(prisma, req.body.items);
      }
    } catch (e) {
      console.error('[costVisibility] unitCost backfill failed:', e.message);
    }
    next();
  };
}
