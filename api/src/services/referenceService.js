// api/src/services/referenceService.js
// Customer reference map: keeps ReferenceCustomer rows in step with the board
// and places pins on the map.
//
// A board customer (Account) is added automatically the first time any of its
// machines reaches DELIVERED (or a later stage). A reference that was removed
// from the map (isActive=false) is never re-added.

import { STAGES } from '../state.js';
import { geocodeAddress } from './geocodeService.js';

export const DELIVERED_STAGES = STAGES.slice(STAGES.indexOf('DELIVERED'));
export const REFERENCE_STATUSES = ['GREAT', 'ASK_FIRST', 'DO_NOT_USE'];

const clean = v => (typeof v === 'string' && v.trim() ? v.trim() : null);

// ── Machine type (for the filter) ───────────────────────────────────────────
export function machineType(model) {
  const m = String(model || '');
  if (/sander/i.test(m)) return 'Sander';
  if (/press\s*brake|\b\d{2,4}\s*T\b/i.test(m)) return 'Press brake';
  if (/tube/i.test(m)) return 'Tube laser';
  if (/\d\s*kW\b|fiber/i.test(m)) return 'Fiber laser';
  if (/\d\s*W\b|co2/i.test(m)) return 'Other laser';
  if (/laser|^\s*S[LS]X?\d/i.test(m)) return 'Fiber laser';
  return 'Other';
}

// ── Free-text address parsing ("123 Main St, Phoenix, AZ 85015") ────────────
export function parseFreeAddress(text) {
  const t = clean(text);
  if (!t) return {};
  const oneLine = t.replace(/\s*\n+\s*/g, ', ').replace(/,\s*(USA|US|United States)\.?$/i, '');
  const m = oneLine.match(/^(.*?),\s*([^,]+?),\s*([A-Za-z]{2})\.?\s*(\d{5})?(?:-\d{4})?$/);
  if (m) return { street: clean(m[1]), city: clean(m[2]), state: m[3].toUpperCase(), zip: m[4] || null };
  const z = oneLine.match(/\b(\d{5})(?:-\d{4})?\s*$/);
  return { street: oneLine, zip: z ? z[1] : null };
}

// Contact + address for a board account, preferring the invoicing Customer's
// structured address when one is linked.
async function accountDetails(prisma, accountId) {
  const account = await prisma.account.findUnique({
    where: { id: accountId },
    include: { Customer: true },
  });
  if (!account) return null;
  const c = account.Customer && !account.Customer.isDeleted ? account.Customer : null;

  let addr = {};
  if (c && (c.shippingAddress || c.shippingCity) && !c.shippingSameAsBilling) {
    addr = { street: c.shippingAddress, city: c.shippingCity, state: c.shippingState, zip: c.shippingZipCode };
  } else if (c && (c.billingAddress || c.billingCity)) {
    addr = { street: c.billingAddress, city: c.billingCity, state: c.billingState, zip: c.billingZipCode };
  } else {
    addr = parseFreeAddress(account.address);
  }

  const customerName = c ? [c.firstName, c.lastName].filter(Boolean).join(' ') : null;
  return {
    companyName: clean(account.name) || clean(c?.companyName) || clean(c?.company) || 'Unknown customer',
    contactName: clean(account.contactName) || clean(customerName),
    phone: clean(account.phone) || clean(c?.phone),
    email: clean(account.email) || clean(c?.email),
    street: clean(addr.street),
    city: clean(addr.city),
    state: clean(addr.state)?.toUpperCase() || null,
    zip: clean(addr.zip),
  };
}

// ── Geocoding queue (one at a time, never blocks a request) ─────────────────
let geocodeChain = Promise.resolve();

export async function geocodeReference(prisma, referenceId) {
  const ref = await prisma.referenceCustomer.findUnique({ where: { id: referenceId } });
  if (!ref || ref.geocodeStatus === 'MANUAL') return ref;
  const hit = await geocodeAddress(ref);
  return prisma.referenceCustomer.update({
    where: { id: referenceId },
    data: hit
      ? { latitude: hit.lat, longitude: hit.lng, geocodeStatus: hit.status, geocodedAt: new Date() }
      : { latitude: null, longitude: null, geocodeStatus: 'FAILED', geocodedAt: new Date() },
  });
}

export function queueGeocode(prisma, referenceId) {
  geocodeChain = geocodeChain
    .then(() => geocodeReference(prisma, referenceId))
    .catch(e => console.error('[REFERENCES] Geocode failed for', referenceId, e.message));
  return geocodeChain;
}

// ── Auto-add from the board ─────────────────────────────────────────────────
async function accountHasDeliveredMachine(prisma, accountId) {
  const n = await prisma.orderItem.count({
    where: { archivedAt: null, currentStage: { in: DELIVERED_STAGES }, order: { accountId } },
  });
  return n > 0;
}

export async function ensureReferenceForAccount(prisma, accountId) {
  if (!accountId) return null;
  const existing = await prisma.referenceCustomer.findUnique({ where: { accountId } });
  if (existing) return existing;
  if (!(await accountHasDeliveredMachine(prisma, accountId))) return null;

  const details = await accountDetails(prisma, accountId);
  if (!details) return null;

  let ref;
  try {
    ref = await prisma.referenceCustomer.create({
      data: { ...details, accountId, source: 'BOARD', referenceStatus: 'ASK_FIRST', geocodeStatus: 'PENDING' },
    });
  } catch (e) {
    // Unique accountId race: another request created it first.
    if (e.code === 'P2002') return prisma.referenceCustomer.findUnique({ where: { accountId } });
    throw e;
  }
  console.log(`[REFERENCES] Added ${ref.companyName} to the reference map`);
  queueGeocode(prisma, ref.id);
  return ref;
}

// Call after any stage change. Never throws, never blocks the caller.
export function syncReferenceForOrder(prisma, orderId) {
  (async () => {
    const order = await prisma.order.findUnique({ where: { id: orderId }, select: { accountId: true } });
    if (order?.accountId) await ensureReferenceForAccount(prisma, order.accountId);
  })().catch(e => console.error('[REFERENCES] Sync failed for order', orderId, e.message));
}

// Safety net / backfill: every account with a delivered machine and no reference.
let lastFullSync = 0;
export async function syncAllDeliveredAccounts(prisma, { force = false } = {}) {
  if (!force && Date.now() - lastFullSync < 5 * 60 * 1000) return 0;
  lastFullSync = Date.now();
  const accounts = await prisma.account.findMany({
    where: {
      reference: { is: null },
      orders: { some: { items: { some: { archivedAt: null, currentStage: { in: DELIVERED_STAGES } } } } },
    },
    select: { id: true },
  });
  let added = 0;
  for (const a of accounts) {
    if (await ensureReferenceForAccount(prisma, a.id)) added++;
  }
  return added;
}

// Re-queue anything still waiting for a pin (e.g. after a restart).
export async function queuePendingGeocodes(prisma) {
  const pending = await prisma.referenceCustomer.findMany({
    where: { isActive: true, geocodeStatus: 'PENDING' },
    select: { id: true },
  });
  pending.forEach(p => queueGeocode(prisma, p.id));
  return pending.length;
}

// ── Machines for display ────────────────────────────────────────────────────
// Board machines come from order items; manual ones from ReferenceMachine.
export function boardMachinesFromOrders(orders = []) {
  const out = [];
  for (const o of orders) {
    for (const it of o.items || []) {
      if (it.archivedAt) continue;
      const delivered = DELIVERED_STAGES.includes(it.currentStage);
      const deliveredEvent = (it.statusEvents || []).find(e => e.stage === 'DELIVERED');
      const name = [it.productCode, it.laserWattage].filter(Boolean).join(' ');
      out.push({
        id: it.id,
        source: 'BOARD',
        model: name || 'Machine',
        quantity: it.qty || 1,
        delivered,
        deliveredAt: deliveredEvent?.createdAt || null,
        stage: it.currentStage,
        orderId: o.id,
      });
    }
  }
  return out;
}

// ── CSV import helpers ──────────────────────────────────────────────────────
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  const src = String(text || '').replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(f => f.trim())) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some(f => f.trim())) rows.push(row);
  if (rows.length === 0) return [];
  const header = rows[0].map(h => h.trim().toLowerCase().replace(/[\s-]+/g, '_'));
  return rows.slice(1).map(r => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()])));
}

// "3 x SL3015CP 2kW (2021)" -> { model, quantity: 3, yearInstalled: 2021 }
export function parseMachines(text) {
  return String(text || '').split(';').map(s => s.trim()).filter(Boolean).map((s, i) => {
    let quantity = 1, yearInstalled = null, model = s;
    const q = model.match(/^(\d+)\s*x\s+(.+)$/i);
    if (q) { quantity = parseInt(q[1], 10); model = q[2]; }
    const y = model.match(/\((\d{4})\)\s*$/);
    if (y) { yearInstalled = parseInt(y[1], 10); model = model.slice(0, y.index).trim(); }
    return { model, quantity, yearInstalled, sortOrder: i };
  });
}

export function parseStatus(text) {
  const t = String(text || '').trim().toLowerCase();
  if (t.startsWith('great')) return 'GREAT';
  if (t.startsWith('do not') || t.startsWith("don't") || t === 'no') return 'DO_NOT_USE';
  if (t.startsWith('ask')) return 'ASK_FIRST';
  return null;
}

export function normalizeCompany(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\b(llc|inc|incorporated|corp|corporation|co|company|ltd|dba)\b\.?/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
