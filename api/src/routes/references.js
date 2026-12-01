// api/src/routes/references.js
// Customer reference map.
//
// Access: SUPER_ADMIN, ADMIN, ACCOUNTANT, AGENT (all agents see every customer).
// Blocked: MANUFACTURER, BROKER, and any other role.
//
// GET    /references                 list (with machine summary + pins)
// GET    /references/zip/:zip        ZIP -> lat/lng for "near" search
// GET    /references/:id             full detail (machines, calls)
// POST   /references                 add a customer manually
// PUT    /references/:id             edit details / machines (re-geocodes on address change)
// PUT    /references/:id/location    set the pin by hand
// POST   /references/:id/geocode     retry the address lookup
// DELETE /references/:id             remove from the map (admins only)
// POST   /references/:id/calls       log a reference call
// DELETE /references/:id/calls/:cid  delete a call (who logged it, or admins)
// POST   /references/import          CSV import ({ csv, dryRun })

import express from 'express';
import { authGuard } from '../middleware/auth.js';
import { geocodeZip } from '../services/geocodeService.js';
import {
  DELIVERED_STAGES, REFERENCE_STATUSES,
  machineType, boardMachinesFromOrders,
  geocodeReference, queueGeocode, syncAllDeliveredAccounts, queuePendingGeocodes,
  parseCsv, parseMachines, parseStatus, normalizeCompany,
  normalizeCountry, inferCountry, cleanState,
} from '../services/referenceService.js';

const ALLOWED_ROLES = ['SUPER_ADMIN', 'ADMIN', 'ACCOUNTANT', 'AGENT'];
const ADMIN_ROLES = ['SUPER_ADMIN', 'ADMIN', 'ACCOUNTANT'];

function referenceGuard(req, res, next) {
  if (!req.user || !ALLOWED_ROLES.includes(req.user.role)) {
    return res.status(403).json({ error: 'Access denied' });
  }
  next();
}

const str = v => (typeof v === 'string' ? (v.trim() || null) : v == null ? null : String(v).trim() || null);
const ADDRESS_FIELDS = ['street', 'city', 'state', 'zip', 'country'];
const COUNTRIES = ['US', 'CA', 'MX'];
const EDIT_FIELDS = ['companyName', 'contactName', 'title', 'phone', 'email', ...ADDRESS_FIELDS, 'notes'];

function pickFields(body) {
  const data = {};
  for (const f of EDIT_FIELDS) {
    if (body[f] !== undefined) data[f] = str(body[f]);
  }
  if (data.state) data.state = cleanState(data.state);
  if (body.country !== undefined) {
    data.country = COUNTRIES.includes(body.country) ? body.country : normalizeCountry(body.country);
  }
  if (body.referenceStatus !== undefined) {
    if (!REFERENCE_STATUSES.includes(body.referenceStatus)) throw Object.assign(new Error('Invalid reference status'), { status: 400 });
    data.referenceStatus = body.referenceStatus;
  }
  return data;
}

function cleanMachines(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((m, i) => ({
      model: str(m?.model),
      quantity: Math.max(1, parseInt(m?.quantity, 10) || 1),
      yearInstalled: parseInt(m?.yearInstalled, 10) || null,
      notes: str(m?.notes),
      sortOrder: i,
    }))
    .filter(m => m.model);
}

const ORDERS_INCLUDE = {
  orders: {
    select: {
      id: true,
      items: {
        where: { archivedAt: null },
        select: {
          id: true, productCode: true, laserWattage: true, qty: true, currentStage: true, archivedAt: true,
          statusEvents: { where: { stage: 'DELIVERED' }, select: { stage: true, createdAt: true }, orderBy: { createdAt: 'asc' }, take: 1 },
        },
      },
    },
  },
};

function shape(ref) {
  const board = boardMachinesFromOrders(ref.account?.orders || []);
  const manual = (ref.machines || []).map(m => ({ ...m, source: 'MANUAL', delivered: true }));
  const machines = [...board, ...manual];
  const counted = machines.filter(m => m.delivered);
  const summary = counted.map(m => (m.quantity > 1 ? `${m.quantity} x ${m.model}` : m.model));
  const { account, ...rest } = ref;
  return {
    ...rest,
    machines,
    machineSummary: summary.join(', '),
    machineTypes: [...new Set(counted.map(m => machineType(m.model)))],
    needsLocation: ref.latitude == null || ref.longitude == null,
  };
}

async function loadOne(prisma, id) {
  const ref = await prisma.referenceCustomer.findUnique({
    where: { id },
    include: {
      account: { include: ORDERS_INCLUDE },
      machines: { orderBy: { sortOrder: 'asc' } },
      calls: { orderBy: { calledAt: 'desc' } },
    },
  });
  return ref ? shape(ref) : null;
}

export function createReferencesRouter(prisma) {
  const router = express.Router();
  router.use(authGuard, referenceGuard);

  // Pick up anything waiting for a pin from before the last restart.
  queuePendingGeocodes(prisma).catch(e => console.error('[REFERENCES] queuePendingGeocodes:', e.message));

  // ── List ──────────────────────────────────────────────────────────────────
  router.get('/', async (req, res) => {
    try {
      await syncAllDeliveredAccounts(prisma).catch(e => console.error('[REFERENCES] sync:', e.message));
      const refs = await prisma.referenceCustomer.findMany({
        where: { isActive: true },
        include: {
          account: { include: ORDERS_INCLUDE },
          machines: { orderBy: { sortOrder: 'asc' } },
          calls: { select: { calledAt: true }, orderBy: { calledAt: 'desc' } },
        },
        orderBy: { companyName: 'asc' },
      });
      const yearStart = new Date(new Date().getFullYear(), 0, 1);
      res.json(refs.map(r => {
        const s = shape(r);
        const callsThisYear = r.calls.filter(c => c.calledAt >= yearStart).length;
        const lastCalledAt = r.calls[0]?.calledAt || null;
        delete s.calls;
        return { ...s, callsThisYear, lastCalledAt };
      }));
    } catch (e) {
      console.error('[REFERENCES] GET / error:', e);
      res.status(500).json({ error: e.message });
    }
  });

  router.get('/zip/:zip', async (req, res) => {
    try {
      const hit = await geocodeZip(req.params.zip, COUNTRIES.includes(req.query.country) ? req.query.country : undefined);
      if (!hit) return res.status(404).json({ error: 'ZIP not found' });
      res.json(hit);
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // ── CSV import ────────────────────────────────────────────────────────────
  router.post('/import', async (req, res) => {
    try {
      const { csv, dryRun = true } = req.body || {};
      const rows = parseCsv(csv);
      if (rows.length === 0) return res.status(400).json({ error: 'No rows found in the CSV' });
      if (!('company' in rows[0])) return res.status(400).json({ error: 'The CSV needs a "company" column' });

      const [existingRefs, accounts] = await Promise.all([
        prisma.referenceCustomer.findMany({ select: { id: true, companyName: true, accountId: true, isActive: true } }),
        prisma.account.findMany({ select: { id: true, name: true } }),
      ]);
      const refByName = new Map(existingRefs.map(r => [normalizeCompany(r.companyName), r]));
      const refByAccount = new Map(existingRefs.filter(r => r.accountId).map(r => [r.accountId, r]));
      const accountByName = new Map(accounts.map(a => [normalizeCompany(a.name), a]));

      const plan = rows.map((row, i) => {
        const company = str(row.company);
        if (!company) return { row: i + 2, action: 'SKIP', reason: 'No company name' };
        const key = normalizeCompany(company);
        const acct = accountByName.get(key);
        const ref = refByName.get(key) || (acct && refByAccount.get(acct.id));
        const machines = parseMachines(row.machines);
        const base = { row: i + 2, company, city: str(row.city), state: cleanState(row.state), country: inferCountry({ country: row.country ? normalizeCountry(row.country) : null, state: row.state, zip: row.zip }), machines: machines.length };
        if (ref) return { ...base, action: 'MERGE', referenceId: ref.id, matchedName: ref.companyName, reason: ref.isActive ? 'Already on the map' : 'Was removed from the map; will be restored' };
        if (acct) return { ...base, action: 'LINK', accountId: acct.id, matchedName: acct.name, reason: 'Matches a board customer' };
        return { ...base, action: 'CREATE' };
      });

      if (dryRun) {
        return res.json({
          dryRun: true,
          counts: plan.reduce((c, p) => ({ ...c, [p.action]: (c[p.action] || 0) + 1 }), {}),
          rows: plan,
        });
      }

      const results = [];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i], p = plan[i];
        if (p.action === 'SKIP') { results.push(p); continue; }
        const fields = {
          contactName: str(row.contact_name), title: str(row.title), phone: str(row.phone), email: str(row.email),
          street: str(row.street), city: str(row.city), state: cleanState(row.state), zip: str(row.zip),
          notes: str(row.notes),
        };
        const country = p.country;
        const status = parseStatus(row.reference_status);
        const machines = parseMachines(row.machines);

        if (p.action === 'MERGE') {
          const cur = await prisma.referenceCustomer.findUnique({ where: { id: p.referenceId }, include: { machines: true } });
          const data = { isActive: true };
          if (!cur.street && fields.street && country !== cur.country) data.country = country;
          for (const [k, v] of Object.entries(fields)) {
            if (v && !cur[k]) data[k] = v;
            if (k === 'notes' && v && cur.notes && !cur.notes.includes(v)) data.notes = `${cur.notes}\n${v}`;
          }
          if (status && cur.referenceStatus === 'ASK_FIRST') data.referenceStatus = status;
          const have = new Set(cur.machines.map(m => m.model.toLowerCase()));
          const add = machines.filter(m => !have.has(m.model.toLowerCase()))
            .map((m, j) => ({ ...m, sortOrder: cur.machines.length + j }));
          await prisma.referenceCustomer.update({
            where: { id: cur.id },
            data: { ...data, machines: add.length ? { create: add } : undefined },
          });
          if (ADDRESS_FIELDS.some(f => data[f]) && cur.geocodeStatus !== 'MANUAL') queueGeocode(prisma, cur.id);
          results.push({ ...p, referenceId: cur.id });
          continue;
        }

        const created = await prisma.referenceCustomer.create({
          data: {
            ...fields,
            country,
            companyName: p.company,
            accountId: p.action === 'LINK' ? p.accountId : null,
            source: p.action === 'LINK' ? 'BOARD' : 'IMPORT',
            referenceStatus: status || 'ASK_FIRST',
            geocodeStatus: 'PENDING',
            createdById: req.user.id,
            createdByName: req.user.name,
            machines: machines.length ? { create: machines } : undefined,
          },
        });
        queueGeocode(prisma, created.id);
        results.push({ ...p, referenceId: created.id });
      }

      res.json({
        dryRun: false,
        counts: results.reduce((c, p) => ({ ...c, [p.action]: (c[p.action] || 0) + 1 }), {}),
        rows: results,
        note: 'Pins are being placed in the background; refresh in a minute or two.',
      });
    } catch (e) {
      console.error('[REFERENCES] import error:', e);
      res.status(e.status || 500).json({ error: e.message });
    }
  });

  // ── Detail ────────────────────────────────────────────────────────────────
  router.get('/:id', async (req, res) => {
    try {
      const ref = await loadOne(prisma, req.params.id);
      if (!ref) return res.status(404).json({ error: 'Not found' });
      res.json(ref);
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // ── Create (manual) ───────────────────────────────────────────────────────
  router.post('/', async (req, res) => {
    try {
      const data = pickFields(req.body || {});
      if (!data.companyName) return res.status(400).json({ error: 'Company name is required' });
      const machines = cleanMachines(req.body.machines);
      if (!data.country) data.country = inferCountry({ state: data.state, zip: data.zip });
      const created = await prisma.referenceCustomer.create({
        data: {
          ...data,
          source: 'MANUAL',
          referenceStatus: data.referenceStatus || 'ASK_FIRST',
          geocodeStatus: 'PENDING',
          createdById: req.user.id,
          createdByName: req.user.name,
          machines: machines.length ? { create: machines } : undefined,
        },
      });
      await geocodeReference(prisma, created.id).catch(e => console.error('[REFERENCES] geocode:', e.message));
      res.status(201).json(await loadOne(prisma, created.id));
    } catch (e) {
      console.error('[REFERENCES] POST / error:', e);
      res.status(e.status || 500).json({ error: e.message });
    }
  });

  // ── Edit ──────────────────────────────────────────────────────────────────
  router.put('/:id', async (req, res) => {
    try {
      const cur = await prisma.referenceCustomer.findUnique({ where: { id: req.params.id } });
      if (!cur) return res.status(404).json({ error: 'Not found' });
      const data = pickFields(req.body || {});
      if ('companyName' in data && !data.companyName) return res.status(400).json({ error: 'Company name is required' });

      const addressChanged = ADDRESS_FIELDS.some(f => f in data && (data[f] || null) !== (cur[f] || null));
      if (addressChanged) data.geocodeStatus = 'PENDING';

      await prisma.$transaction(async tx => {
        await tx.referenceCustomer.update({ where: { id: cur.id }, data });
        if (Array.isArray(req.body.machines)) {
          await tx.referenceMachine.deleteMany({ where: { referenceId: cur.id } });
          const machines = cleanMachines(req.body.machines);
          if (machines.length) {
            await tx.referenceMachine.createMany({ data: machines.map(m => ({ ...m, referenceId: cur.id })) });
          }
        }
      });

      if (addressChanged) {
        await geocodeReference(prisma, cur.id).catch(e => console.error('[REFERENCES] geocode:', e.message));
      }
      res.json(await loadOne(prisma, cur.id));
    } catch (e) {
      console.error('[REFERENCES] PUT /:id error:', e);
      res.status(e.status || 500).json({ error: e.message });
    }
  });

  router.put('/:id/location', async (req, res) => {
    try {
      const lat = Number(req.body?.latitude), lng = Number(req.body?.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        return res.status(400).json({ error: 'Invalid coordinates' });
      }
      await prisma.referenceCustomer.update({
        where: { id: req.params.id },
        data: { latitude: lat, longitude: lng, geocodeStatus: 'MANUAL', geocodedAt: new Date() },
      });
      res.json(await loadOne(prisma, req.params.id));
    } catch (e) {
      res.status(e.code === 'P2025' ? 404 : 500).json({ error: e.message });
    }
  });

  router.post('/:id/geocode', async (req, res) => {
    try {
      await prisma.referenceCustomer.update({ where: { id: req.params.id }, data: { geocodeStatus: 'PENDING' } });
      await geocodeReference(prisma, req.params.id);
      res.json(await loadOne(prisma, req.params.id));
    } catch (e) {
      res.status(e.code === 'P2025' ? 404 : 500).json({ error: e.message });
    }
  });

  router.delete('/:id', async (req, res) => {
    try {
      if (!ADMIN_ROLES.includes(req.user.role)) return res.status(403).json({ error: 'Only admins can remove customers from the map' });
      await prisma.referenceCustomer.update({ where: { id: req.params.id }, data: { isActive: false } });
      res.json({ success: true });
    } catch (e) {
      res.status(e.code === 'P2025' ? 404 : 500).json({ error: e.message });
    }
  });

  // ── Reference calls ───────────────────────────────────────────────────────
  router.post('/:id/calls', async (req, res) => {
    try {
      const { prospect, note, calledAt } = req.body || {};
      const when = calledAt ? new Date(calledAt) : new Date();
      if (Number.isNaN(when.getTime())) return res.status(400).json({ error: 'Invalid date' });
      await prisma.referenceCall.create({
        data: {
          referenceId: req.params.id,
          prospect: str(prospect), note: str(note), calledAt: when,
          loggedById: req.user.id, loggedByName: req.user.name,
        },
      });
      res.status(201).json(await loadOne(prisma, req.params.id));
    } catch (e) {
      res.status(e.code === 'P2003' ? 404 : 500).json({ error: e.message });
    }
  });

  router.delete('/:id/calls/:callId', async (req, res) => {
    try {
      const call = await prisma.referenceCall.findUnique({ where: { id: req.params.callId } });
      if (!call || call.referenceId !== req.params.id) return res.status(404).json({ error: 'Not found' });
      if (call.loggedById !== req.user.id && !ADMIN_ROLES.includes(req.user.role)) {
        return res.status(403).json({ error: 'Only the person who logged this call or an admin can delete it' });
      }
      await prisma.referenceCall.delete({ where: { id: call.id } });
      res.json(await loadOne(prisma, req.params.id));
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  return router;
}

export { DELIVERED_STAGES };
