"use client";
export const dynamic = 'force-dynamic';

import { useState, useEffect, useMemo, useCallback } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import TopNav from '@/components/TopNav';
import ReferenceMap, { STATUS_COLORS } from './ReferenceMap';

const ALLOWED_ROLES = ['SUPER_ADMIN', 'ADMIN', 'ACCOUNTANT', 'AGENT'];
const ADMIN_ROLES = ['SUPER_ADMIN', 'ADMIN', 'ACCOUNTANT'];
const NAV_HEIGHT = 64;

const STATUS_LABELS = { GREAT: 'Great reference', ASK_FIRST: 'Ask first', DO_NOT_USE: 'Do not use' };
const STATUS_TEXT = { GREAT: '#86efac', ASK_FIRST: '#fcd34d', DO_NOT_USE: '#d4d4d4' };
const SOURCE_LABELS = { BOARD: 'From the board', MANUAL: 'Added manually', IMPORT: 'Imported' };
const COUNTRY_NAMES = { US: 'United States', CA: 'Canada', MX: 'Mexico' };
const STATE_HINTS = { US: 'TX', CA: 'ON', MX: 'Nuevo León' };
const POSTAL_HINTS = { US: '77002', CA: 'M5H 1J8', MX: '64000' };
const MACHINE_TYPES = ['Fiber laser', 'Tube laser', 'Press brake', 'Sander', 'Other laser', 'Other'];
const STAGE_LABELS = {
  PENDING_FUNDING: 'Pending funding', MANUFACTURING: 'Manufacturing', TESTING: 'Testing', SHIPPING: 'Shipping',
  AT_SEA: 'At sea', SMT: 'At SMT', QC: 'QC', DELIVERED: 'Delivered', ONSITE: 'Onsite', COMPLETED: 'Completed', FOLLOW_UP: 'Follow up',
};

function authHeaders() {
  const token = typeof window !== 'undefined' ? localStorage.getItem('token') : null;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/api/references${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function milesBetween(a, b) {
  const R = 3958.8, rad = d => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

function fmtDate(d) {
  if (!d) return '';
  return new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function cityLine(r) {
  const parts = [r.city, [r.state, r.zip].filter(Boolean).join(' ')];
  if (r.country && r.country !== 'US') parts.push(COUNTRY_NAMES[r.country] || r.country);
  return parts.filter(Boolean).join(', ');
}

// ── Shared styles ───────────────────────────────────────────────────────────
const inputSt = {
  width: '100%', padding: '10px 12px', background: '#0a0a0a', border: '1px solid #2a2a2a',
  borderRadius: '8px', color: '#e4e4e4', fontSize: '13px', fontFamily: 'inherit', boxSizing: 'border-box',
};
const labelSt = { fontSize: '10px', fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase', color: '#9a9a9a' };
const sectionSt = { fontSize: '10px', fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase', color: '#dc2626' };
const btn = {
  padding: '10px 16px', minHeight: '40px', borderRadius: '8px', fontSize: '13px', fontWeight: 500,
  cursor: 'pointer', fontFamily: 'inherit', border: '1px solid #2a2a2a', background: '#1a1a1a', color: '#d0d0d0',
};
const btnPrimary = { ...btn, background: '#dc2626', border: '1px solid #dc2626', color: '#fff', fontWeight: 600 };
const linkBtn = { background: 'none', border: 'none', color: '#f87171', fontSize: '12px', fontWeight: 600, cursor: 'pointer', padding: '6px 0', fontFamily: 'inherit' };

function Field({ label, children, style }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0, ...style }}>
      <span style={labelSt}>{label}</span>
      {children}
    </label>
  );
}

function ErrBox({ msg }) {
  if (!msg) return null;
  return <div style={{ padding: '10px 14px', background: '#2d0a0a', border: '1px solid #7f1d1d', borderRadius: '8px', color: '#fca5a5', fontSize: '13px' }}>{msg}</div>;
}

function StatusBadge({ status }) {
  return (
    <span style={{ fontSize: '11px', fontWeight: 700, color: STATUS_TEXT[status], background: `${STATUS_COLORS[status]}22`, border: `1px solid ${STATUS_COLORS[status]}`, borderRadius: '99px', padding: '3px 9px' }}>
      {STATUS_LABELS[status] || status}
    </span>
  );
}

function Modal({ title, onClose, children, width = 680 }) {
  return (
    <div role="dialog" aria-label={title} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 2000, display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '40px 16px', overflowY: 'auto' }}>
      <div style={{ width: '100%', maxWidth: `${width}px`, background: '#121212', border: '1px solid #262626', borderRadius: '14px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '18px 22px', borderBottom: '1px solid #1f1f1f' }}>
          <h2 style={{ margin: 0, fontSize: '18px', fontWeight: 700, color: '#f0f0f0' }}>{title}</h2>
          <button type="button" onClick={onClose} aria-label="Close" style={{ background: 'none', border: 'none', color: '#8a8a8a', fontSize: '22px', cursor: 'pointer', padding: '6px 10px' }}>&times;</button>
        </div>
        <div style={{ padding: '20px 22px' }}>{children}</div>
      </div>
    </div>
  );
}

// ── Add / edit form ─────────────────────────────────────────────────────────
function emptyForm() {
  return {
    companyName: '', contactName: '', title: '', phone: '', email: '',
    street: '', city: '', state: '', zip: '', country: 'US', referenceStatus: 'ASK_FIRST', notes: '',
    machines: [{ model: '', quantity: 1, yearInstalled: '' }],
  };
}

function formFromRef(r) {
  const manual = (r.machines || []).filter(m => m.source === 'MANUAL')
    .map(m => ({ model: m.model, quantity: m.quantity || 1, yearInstalled: m.yearInstalled || '' }));
  return {
    companyName: r.companyName || '', contactName: r.contactName || '', title: r.title || '',
    phone: r.phone || '', email: r.email || '', street: r.street || '', city: r.city || '',
    state: r.state || '', zip: r.zip || '', country: r.country || 'US', referenceStatus: r.referenceStatus || 'ASK_FIRST', notes: r.notes || '',
    machines: manual.length ? manual : (r.source === 'BOARD' ? [] : [{ model: '', quantity: 1, yearInstalled: '' }]),
  };
}

function ReferenceForm({ initial, boardMachines = [], saving, err, submitLabel, onSubmit, onCancel }) {
  const [f, setF] = useState(initial);
  const set = k => e => setF(prev => ({ ...prev, [k]: e.target.value }));
  const setMachine = (i, k, v) => setF(prev => ({ ...prev, machines: prev.machines.map((m, j) => (j === i ? { ...m, [k]: v } : m)) }));
  const addMachine = () => setF(prev => ({ ...prev, machines: [...prev.machines, { model: '', quantity: 1, yearInstalled: '' }] }));
  const removeMachine = i => setF(prev => ({ ...prev, machines: prev.machines.filter((_, j) => j !== i) }));

  function submit(e) {
    e.preventDefault();
    onSubmit({
      ...f,
      machines: f.machines.filter(m => m.model.trim()).map(m => ({
        model: m.model.trim(), quantity: parseInt(m.quantity, 10) || 1, yearInstalled: parseInt(m.yearInstalled, 10) || null,
      })),
    });
  }

  const grid2 = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px' };

  return (
    <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div style={sectionSt}>Company</div>
      <div style={grid2}>
        <Field label="Company name"><input required value={f.companyName} onChange={set('companyName')} style={inputSt} /></Field>
        <Field label="Contact name"><input value={f.contactName} onChange={set('contactName')} style={inputSt} /></Field>
        <Field label="Title / role"><input value={f.title} onChange={set('title')} style={inputSt} /></Field>
        <Field label="Phone"><input type="tel" value={f.phone} onChange={set('phone')} style={inputSt} /></Field>
        <Field label="Email" style={{ gridColumn: '1 / -1' }}><input type="email" value={f.email} onChange={set('email')} style={inputSt} /></Field>
      </div>

      <div style={sectionSt}>Location</div>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr) minmax(0, 1fr)', gap: '12px' }}>
        <Field label="Street address" style={{ gridColumn: '1 / -1' }}><input value={f.street} onChange={set('street')} style={inputSt} /></Field>
        <Field label="City"><input value={f.city} onChange={set('city')} style={inputSt} /></Field>
        <Field label={f.country === 'CA' ? 'Province' : 'State'}><input value={f.state} onChange={set('state')} maxLength={40} placeholder={STATE_HINTS[f.country]} style={inputSt} /></Field>
        <Field label={f.country === 'US' ? 'ZIP' : 'Postal code'}><input value={f.zip} onChange={set('zip')} maxLength={10} placeholder={POSTAL_HINTS[f.country]} style={inputSt} /></Field>
        <Field label="Country" style={{ gridColumn: '1 / -1' }}>
          <select value={f.country} onChange={set('country')} style={inputSt}>
            {Object.entries(COUNTRY_NAMES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </Field>
      </div>
      <div style={{ fontSize: '12px', color: '#8a8a8a', marginTop: '-6px' }}>The pin is placed from the address when you save. You can also drag the pin by hand afterwards.</div>

      <div style={sectionSt}>Machines</div>
      {boardMachines.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <div style={{ fontSize: '12px', color: '#8a8a8a' }}>From the board (edit these on the order):</div>
          {boardMachines.map(m => (
            <div key={m.id} style={{ fontSize: '13px', color: '#c4c4c4', padding: '8px 12px', background: '#161616', border: '1px solid #232323', borderRadius: '8px' }}>
              {m.quantity > 1 ? `${m.quantity} x ` : ''}{m.model} <span style={{ color: '#8a8a8a' }}>-- {STAGE_LABELS[m.stage] || m.stage}</span>
            </div>
          ))}
          <div style={{ fontSize: '12px', color: '#8a8a8a', marginTop: '4px' }}>Other machines they own:</div>
        </div>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
        {f.machines.map((m, i) => (
          <div key={i} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 3fr) 70px 90px 40px', gap: '8px', alignItems: 'center' }}>
            <input aria-label={`Machine ${i + 1} model`} placeholder="Model, e.g. SS3015CP 6kW" value={m.model} onChange={e => setMachine(i, 'model', e.target.value)} style={inputSt} />
            <input aria-label={`Machine ${i + 1} quantity`} type="number" min="1" value={m.quantity} onChange={e => setMachine(i, 'quantity', e.target.value)} style={inputSt} />
            <input aria-label={`Machine ${i + 1} year installed`} placeholder="Year" value={m.yearInstalled} onChange={e => setMachine(i, 'yearInstalled', e.target.value)} style={inputSt} />
            <button type="button" onClick={() => removeMachine(i)} aria-label={`Remove machine ${i + 1}`} style={{ ...btn, padding: 0, width: '40px' }}>&times;</button>
          </div>
        ))}
        <button type="button" onClick={addMachine} style={{ ...linkBtn, alignSelf: 'flex-start', fontSize: '13px' }}>+ Add a machine</button>
      </div>

      <div style={sectionSt}>Reference</div>
      <div role="radiogroup" aria-label="Reference status" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '8px' }}>
        {Object.entries(STATUS_LABELS).map(([k, label]) => {
          const on = f.referenceStatus === k;
          return (
            <label key={k} style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '11px 12px', borderRadius: '8px', cursor: 'pointer', fontSize: '13px', fontWeight: on ? 600 : 400, border: `1.5px solid ${on ? STATUS_COLORS[k] : '#262626'}`, background: on ? `${STATUS_COLORS[k]}1a` : '#0a0a0a', color: on ? '#f0f0f0' : '#a3a3a3' }}>
              <input type="radio" name="referenceStatus" checked={on} onChange={() => setF(prev => ({ ...prev, referenceStatus: k }))} style={{ accentColor: STATUS_COLORS[k] }} />
              {label}
            </label>
          );
        })}
      </div>
      <Field label="Notes">
        <textarea rows={4} value={f.notes} onChange={set('notes')} placeholder="e.g. Very open to talking with prospects. Good for press brake questions." style={{ ...inputSt, resize: 'vertical', lineHeight: 1.5 }} />
      </Field>

      <ErrBox msg={err} />
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
        <button type="button" onClick={onCancel} style={btn}>Cancel</button>
        <button type="submit" disabled={saving} style={{ ...btnPrimary, opacity: saving ? 0.7 : 1 }}>{saving ? 'Saving...' : submitLabel}</button>
      </div>
    </form>
  );
}

// ── CSV import ──────────────────────────────────────────────────────────────
const ACTION_LABELS = { CREATE: 'New', LINK: 'Link to board customer', MERGE: 'Merge into existing', SKIP: 'Skip' };

function ImportModal({ onClose, onDone }) {
  const [csv, setCsv] = useState('');
  const [fileName, setFileName] = useState('');
  const [preview, setPreview] = useState(null);
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  async function pickFile(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setErr(''); setPreview(null); setResult(null);
    setFileName(file.name);
    const text = await file.text();
    setCsv(text);
    setBusy(true);
    try { setPreview(await api('/import', { method: 'POST', body: { csv: text, dryRun: true } })); }
    catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }

  async function runImport() {
    setBusy(true); setErr('');
    try {
      const r = await api('/import', { method: 'POST', body: { csv, dryRun: false } });
      setResult(r);
      onDone();
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }

  const counts = (result || preview)?.counts || {};
  return (
    <Modal title="Import customers from CSV" onClose={onClose} width={860}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div style={{ fontSize: '13px', color: '#a3a3a3', lineHeight: 1.5 }}>
          Columns: company, contact_name, title, phone, email, street, city, state, zip, country (optional: US, Canada or Mexico; blank means US), machines, reference_status, notes.
          Customers that match one already on the map are merged (blank fields filled in, new machines added). Nothing is saved until you press Import.
        </div>
        <label style={{ ...btn, alignSelf: 'flex-start', display: 'inline-flex', alignItems: 'center' }}>
          {fileName ? `Change file (${fileName})` : 'Choose CSV file'}
          <input type="file" accept=".csv,text/csv" onChange={pickFile} style={{ display: 'none' }} />
        </label>
        {busy && <div style={{ color: '#9a9a9a', fontSize: '13px' }}>Working...</div>}
        <ErrBox msg={err} />
        {(preview || result) && (
          <>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', fontSize: '13px' }}>
              {Object.entries(counts).map(([k, n]) => (
                <span key={k} style={{ padding: '6px 10px', background: '#1a1a1a', border: '1px solid #2a2a2a', borderRadius: '99px', color: '#d4d4d4' }}>{ACTION_LABELS[k] || k}: <strong>{n}</strong></span>
              ))}
            </div>
            <div style={{ maxHeight: '340px', overflow: 'auto', border: '1px solid #1f1f1f', borderRadius: '8px' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                <thead>
                  <tr style={{ background: '#161616', color: '#9a9a9a', textAlign: 'left' }}>
                    {['Row', 'Company', 'Location', 'Machines', 'Action'].map(h => <th key={h} style={{ padding: '8px 10px', fontWeight: 600, position: 'sticky', top: 0, background: '#161616' }}>{h}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {(result || preview).rows.map(r => (
                    <tr key={r.row} style={{ borderTop: '1px solid #1f1f1f', color: '#d4d4d4' }}>
                      <td style={{ padding: '8px 10px', color: '#8a8a8a' }}>{r.row}</td>
                      <td style={{ padding: '8px 10px' }}>{r.company || '--'}</td>
                      <td style={{ padding: '8px 10px' }}>{[r.city, r.state, r.country && r.country !== 'US' ? COUNTRY_NAMES[r.country] : null].filter(Boolean).join(', ')}</td>
                      <td style={{ padding: '8px 10px' }}>{r.machines ?? ''}</td>
                      <td style={{ padding: '8px 10px' }}>
                        {ACTION_LABELS[r.action] || r.action}
                        {r.matchedName && <span style={{ color: '#8a8a8a' }}> ({r.matchedName})</span>}
                        {r.reason && r.action !== 'LINK' && <div style={{ color: '#8a8a8a' }}>{r.reason}</div>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        {result && <div style={{ color: '#86efac', fontSize: '13px' }}>Import finished. {result.note}</div>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
          <button type="button" onClick={onClose} style={btn}>{result ? 'Close' : 'Cancel'}</button>
          {preview && !result && <button type="button" disabled={busy} onClick={runImport} style={{ ...btnPrimary, opacity: busy ? 0.7 : 1 }}>Import {preview.rows.filter(r => r.action !== 'SKIP').length} customers</button>}
        </div>
      </div>
    </Modal>
  );
}

// ── Detail panel ────────────────────────────────────────────────────────────
function DetailPanel({ detail, isAdmin, userId, movingPin, onToggleMovePin, onEdit, onRemove, onRetryGeocode, onLogCall, onDeleteCall, busy, err }) {
  const [prospect, setProspect] = useState('');
  const [note, setNote] = useState('');
  useEffect(() => { setProspect(''); setNote(''); }, [detail?.id]);

  if (!detail) {
    return <div style={{ padding: '28px 22px', color: '#8a8a8a', fontSize: '14px', lineHeight: 1.6 }}>Pick a customer on the map or in the list to see their machines, contact info and reference notes.</div>;
  }
  const board = detail.machines.filter(m => m.source === 'BOARD');
  const manual = detail.machines.filter(m => m.source === 'MANUAL');

  return (
    <div style={{ padding: '22px', display: 'flex', flexDirection: 'column', gap: '20px' }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
          <StatusBadge status={detail.referenceStatus} />
          <span style={{ fontSize: '11px', fontWeight: 600, color: '#a3a3a3', border: '1px solid #333', borderRadius: '99px', padding: '3px 9px' }}>{SOURCE_LABELS[detail.source] || detail.source}</span>
        </div>
        <h2 style={{ margin: 0, fontSize: '20px', fontWeight: 700, color: '#f5f5f5', letterSpacing: '-0.3px' }}>{detail.companyName}</h2>
        <div style={{ color: '#9a9a9a', fontSize: '13px', lineHeight: 1.5 }}>
          {detail.street && <div>{detail.street}</div>}
          <div>{cityLine(detail)}</div>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center', fontSize: '12px' }}>
          {detail.needsLocation && detail.geocodeStatus === 'PENDING'
            ? <span style={{ color: '#9a9a9a' }}>Looking up the address...</span>
            : detail.needsLocation
            ? <span style={{ color: '#fcd34d' }}>No pin yet -- the address could not be found.</span>
            : detail.geocodeStatus === 'APPROX'
              ? <span style={{ color: '#fcd34d' }}>Pin is approximate (ZIP or city only).</span>
              : detail.geocodeStatus === 'MANUAL' ? <span style={{ color: '#9a9a9a' }}>Pin placed by hand.</span> : null}
          {(detail.needsLocation || detail.geocodeStatus === 'APPROX') && <button type="button" onClick={onRetryGeocode} disabled={busy} style={linkBtn}>Retry lookup</button>}
          {!detail.needsLocation && <button type="button" onClick={onToggleMovePin} style={linkBtn}>{movingPin ? 'Done moving pin' : 'Move pin'}</button>}
        </div>
        {movingPin && <div style={{ fontSize: '12px', color: '#d4d4d4', padding: '8px 10px', background: '#1a1a1a', border: '1px solid #333', borderRadius: '8px' }}>Drag the highlighted pin on the map to the right spot. It saves when you let go.</div>}
      </div>

      <div style={{ background: '#0a0a0a', border: '1px solid #1f1f1f', borderRadius: '10px', padding: '14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
        <div style={sectionSt}>Contact</div>
        {detail.contactName
          ? <div style={{ fontSize: '15px', fontWeight: 600, color: '#f0f0f0' }}>{detail.contactName}{detail.title && <span style={{ fontWeight: 400, color: '#9a9a9a', fontSize: '13px' }}> -- {detail.title}</span>}</div>
          : <div style={{ fontSize: '13px', color: '#8a8a8a' }}>No contact name</div>}
        {detail.phone && <a href={`tel:${detail.phone.replace(/[^\d+]/g, '')}`} style={{ color: '#f87171', fontSize: '14px', textDecoration: 'none' }}>{detail.phone}</a>}
        {detail.email && <a href={`mailto:${detail.email}`} style={{ color: '#f87171', fontSize: '14px', textDecoration: 'none', wordBreak: 'break-all' }}>{detail.email}</a>}
        {!detail.phone && !detail.email && <div style={{ fontSize: '13px', color: '#8a8a8a' }}>No phone or email on file</div>}
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
        <div style={sectionSt}>Machines</div>
        {board.map(m => (
          <div key={m.id} style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', padding: '10px 12px', background: '#161616', border: '1px solid #232323', borderRadius: '8px' }}>
            <span style={{ fontSize: '13px', fontWeight: 600, color: '#e4e4e4' }}>{m.quantity > 1 ? `${m.quantity} x ` : ''}{m.model}</span>
            <span style={{ fontSize: '12px', color: m.delivered ? '#9a9a9a' : '#fcd34d', whiteSpace: 'nowrap' }}>
              {m.delivered ? (m.deliveredAt ? `Delivered ${fmtDate(m.deliveredAt)}` : STAGE_LABELS[m.stage]) : `In progress -- ${STAGE_LABELS[m.stage] || m.stage}`}
            </span>
          </div>
        ))}
        {manual.map(m => (
          <div key={m.id} style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', padding: '10px 12px', background: '#161616', border: '1px solid #232323', borderRadius: '8px' }}>
            <span style={{ fontSize: '13px', fontWeight: 600, color: '#e4e4e4' }}>{m.quantity > 1 ? `${m.quantity} x ` : ''}{m.model}</span>
            <span style={{ fontSize: '12px', color: '#9a9a9a', whiteSpace: 'nowrap' }}>{m.yearInstalled ? `Installed ${m.yearInstalled}` : ''}</span>
          </div>
        ))}
        {detail.machines.length === 0 && <div style={{ fontSize: '13px', color: '#8a8a8a' }}>No machines listed.</div>}
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
        <div style={sectionSt}>Reference notes</div>
        <p style={{ margin: 0, padding: '12px', background: '#161616', border: '1px solid #232323', borderRadius: '8px', fontSize: '13px', lineHeight: 1.55, color: detail.notes ? '#d4d4d4' : '#8a8a8a', whiteSpace: 'pre-wrap' }}>
          {detail.notes || 'No notes yet. Use Edit to add some.'}
        </p>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
        <div style={sectionSt}>Reference calls</div>
        {(detail.calls || []).length === 0 && <div style={{ fontSize: '13px', color: '#8a8a8a' }}>No reference calls logged yet.</div>}
        {(detail.calls || []).map(c => (
          <div key={c.id} style={{ fontSize: '13px', color: '#d4d4d4', lineHeight: 1.5, display: 'flex', gap: '8px', justifyContent: 'space-between' }}>
            <div>
              <span style={{ color: '#9a9a9a' }}>{fmtDate(c.calledAt)} -- {c.loggedByName || 'Someone'}:</span>{' '}
              {c.prospect && <span>for {c.prospect}. </span>}{c.note}
            </div>
            {(isAdmin || c.loggedById === userId) && (
              <button type="button" onClick={() => onDeleteCall(c.id)} aria-label="Delete call" style={{ ...linkBtn, color: '#8a8a8a', padding: '0 4px' }}>&times;</button>
            )}
          </div>
        ))}
        <form onSubmit={e => { e.preventDefault(); onLogCall({ prospect, note }); setProspect(''); setNote(''); }} style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '4px' }}>
          <input placeholder="Prospect (who called them)" value={prospect} onChange={e => setProspect(e.target.value)} style={inputSt} aria-label="Prospect" />
          <input placeholder="How did it go?" value={note} onChange={e => setNote(e.target.value)} style={inputSt} aria-label="Call note" />
          <button type="submit" disabled={busy || (!prospect.trim() && !note.trim())} style={{ ...btn, alignSelf: 'flex-start', opacity: (!prospect.trim() && !note.trim()) ? 0.6 : 1 }}>Log a reference call</button>
        </form>
      </div>

      <ErrBox msg={err} />
      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', borderTop: '1px solid #1f1f1f', paddingTop: '16px' }}>
        <button type="button" onClick={onEdit} style={btn}>Edit details</button>
        {isAdmin && <button type="button" onClick={onRemove} style={{ ...btn, background: '#1a0808', color: '#fca5a5', border: '1px solid #5a1515' }}>Remove from map</button>}
      </div>
    </div>
  );
}

// ── Page ────────────────────────────────────────────────────────────────────
export default function ReferencesPage() {
  const { user, loading: authLoading } = useAuth();
  const allowed = !!user && ALLOWED_ROLES.includes(user.role);
  const isAdmin = !!user && ADMIN_ROLES.includes(user.role);

  const [refs, setRefs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState('');
  const [selectedId, setSelectedId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [detailErr, setDetailErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [movingPin, setMovingPin] = useState(false);
  const [focus, setFocus] = useState(null);

  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [typeFilter, setTypeFilter] = useState('');
  const [needsLocationOnly, setNeedsLocationOnly] = useState(false);
  const [zipInput, setZipInput] = useState('');
  const [zipCountry, setZipCountry] = useState('US');
  const [near, setNear] = useState(null);
  const [zipErr, setZipErr] = useState('');

  const [modal, setModal] = useState(null); // 'add' | 'edit' | 'import'
  const [formErr, setFormErr] = useState('');
  const [saving, setSaving] = useState(false);

  const loadList = useCallback(async () => {
    try {
      setLoadErr('');
      setRefs(await api(''));
    } catch (e) {
      setLoadErr(e.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { if (allowed) loadList(); }, [allowed, loadList]);

  // Pins are placed in the background after an import or a board sync.
  // While any are still waiting, refresh the list every 10 seconds.
  const pendingCount = refs.filter(r => r.geocodeStatus === 'PENDING').length;
  useEffect(() => {
    if (!allowed || pendingCount === 0) return;
    const t = setTimeout(loadList, 10000);
    return () => clearTimeout(t);
  }, [allowed, pendingCount, refs, loadList]);

  const loadDetail = useCallback(async id => {
    setDetailErr('');
    try {
      const d = await api(`/${id}`);
      setDetail(d);
      // The detail is always fresh; bring the list entry (and its pin) up to date.
      setRefs(prev => prev.map(r => (r.id === d.id ? { ...r, ...d, calls: undefined, callsThisYear: r.callsThisYear } : r)));
    }
    catch (e) { setDetailErr(e.message); }
  }, []);

  function select(id, fly = false) {
    setSelectedId(id);
    setMovingPin(false);
    setDetail(null);
    if (id) loadDetail(id);
    const r = refs.find(x => x.id === id);
    if (fly && r && r.latitude != null) setFocus({ lat: r.latitude, lng: r.longitude, zoom: 8, key: Date.now() });
  }

  // Keep the list in step after a detail change.
  function mergeDetail(d) {
    setDetail(d);
    setRefs(prev => prev.map(r => (r.id === d.id ? { ...r, ...d, calls: undefined, callsThisYear: r.callsThisYear } : r)));
  }

  async function findNear(e) {
    e?.preventDefault();
    setZipErr('');
    const z = zipInput.trim();
    if (!z) { setNear(null); return; }
    try {
      const hit = await api(`/zip/${encodeURIComponent(z)}?country=${zipCountry}`);
      setNear({ zip: z, lat: hit.lat, lng: hit.lng });
      setFocus({ lat: hit.lat, lng: hit.lng, zoom: 6, key: Date.now() });
    } catch (err) {
      setZipErr(/not found/i.test(err.message) ? 'ZIP / postal code not found' : `ZIP lookup failed: ${err.message}`);
      setNear(null);
    }
  }

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = refs.filter(r =>
      (statusFilter === 'ALL' || r.referenceStatus === statusFilter) &&
      (!typeFilter || (r.machineTypes || []).includes(typeFilter)) &&
      (!needsLocationOnly || r.needsLocation) &&
      (!q || [r.companyName, r.contactName, r.city, r.state, r.zip, COUNTRY_NAMES[r.country], r.machineSummary, r.notes].filter(Boolean).join(' ').toLowerCase().includes(q))
    );
    if (near) {
      list = list.map(r => ({ ...r, miles: r.latitude != null ? milesBetween(near, { lat: r.latitude, lng: r.longitude }) : null }))
        .sort((a, b) => (a.miles ?? 1e9) - (b.miles ?? 1e9));
    }
    return list;
  }, [refs, query, statusFilter, typeFilter, needsLocationOnly, near]);

  const counts = useMemo(() => ({
    total: refs.length,
    board: refs.filter(r => r.source === 'BOARD').length,
    needsLocation: refs.filter(r => r.needsLocation).length,
  }), [refs]);

  async function saveNew(payload) {
    setSaving(true); setFormErr('');
    try {
      const d = await api('', { method: 'POST', body: payload });
      setModal(null);
      await loadList();
      setSelectedId(d.id); setDetail(d);
      if (d.latitude != null) setFocus({ lat: d.latitude, lng: d.longitude, zoom: 8, key: Date.now() });
    } catch (e) { setFormErr(e.message); }
    finally { setSaving(false); }
  }

  async function saveEdit(payload) {
    setSaving(true); setFormErr('');
    try {
      const d = await api(`/${detail.id}`, { method: 'PUT', body: payload });
      setModal(null);
      mergeDetail(d);
      await loadList();
    } catch (e) { setFormErr(e.message); }
    finally { setSaving(false); }
  }

  async function act(fn) {
    setBusy(true); setDetailErr('');
    try { await fn(); } catch (e) { setDetailErr(e.message); } finally { setBusy(false); }
  }

  const onPinMoved = (id, lat, lng) => act(async () => {
    const d = await api(`/${id}/location`, { method: 'PUT', body: { latitude: lat, longitude: lng } });
    mergeDetail(d);
  });

  if (authLoading) return <div style={{ padding: '80px', textAlign: 'center', color: '#555' }}>Loading...</div>;
  if (!user) return null;
  if (!allowed) {
    return (
      <>
        <TopNav />
        <div style={{ padding: '80px 24px', textAlign: 'center', color: '#9a9a9a', fontFamily: 'Inter, system-ui, sans-serif' }}>You don't have access to customer references.</div>
      </>
    );
  }

  const chip = (key, label) => {
    const on = statusFilter === key;
    return (
      <button key={key} type="button" aria-pressed={on} onClick={() => setStatusFilter(key)} style={{ padding: '7px 12px', minHeight: '34px', borderRadius: '99px', fontSize: '12px', fontWeight: on ? 700 : 500, cursor: 'pointer', fontFamily: 'inherit', border: `1px solid ${on ? '#dc2626' : '#2a2a2a'}`, background: on ? 'rgba(220,38,38,0.14)' : '#0a0a0a', color: on ? '#fecaca' : '#a3a3a3' }}>{label}</button>
    );
  };

  const panelHeight = `calc(100vh - ${NAV_HEIGHT}px - 120px)`;

  return (
    <>
      <TopNav />
      <div style={{ minHeight: `calc(100vh - ${NAV_HEIGHT}px)`, background: '#0a0a0a', color: '#e4e4e4', fontFamily: 'Inter, system-ui, sans-serif', fontSize: '14px' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', justifyContent: 'space-between', gap: '16px', padding: '20px 24px 16px' }}>
          <div>
            <h1 style={{ margin: 0, fontSize: '24px', fontWeight: 700, letterSpacing: '-0.5px' }}>Customer References</h1>
            <p style={{ margin: '6px 0 0', color: '#9a9a9a', fontSize: '13px' }}>
              {loading ? 'Loading...' : `${counts.total} customers -- ${counts.board} from the board, ${counts.total - counts.board} added manually or imported${counts.needsLocation ? ` -- ${counts.needsLocation} need a location` : ''}${pendingCount ? ` (placing ${pendingCount} pin${pendingCount === 1 ? '' : 's'}...)` : ''}`}
            </p>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
            {counts.needsLocation > 0 && (
              <button type="button" aria-pressed={needsLocationOnly} onClick={() => setNeedsLocationOnly(v => !v)} style={{ ...btn, borderColor: needsLocationOnly ? '#f59e0b' : '#2a2a2a', color: needsLocationOnly ? '#fcd34d' : '#d0d0d0' }}>
                Needs location ({counts.needsLocation})
              </button>
            )}
            <button type="button" onClick={() => setModal('import')} style={btn}>Import CSV</button>
            <button type="button" onClick={() => { setFormErr(''); setModal('add'); }} style={btnPrimary}>+ Add customer</button>
          </div>
        </div>
        <ErrBox msg={loadErr} />

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '14px', padding: '0 24px 24px' }}>
          {/* List */}
          <section aria-label="Customer list" style={{ flex: '1 1 300px', maxWidth: '360px', minWidth: 0, background: '#111', border: '1px solid #1f1f1f', borderRadius: '12px', display: 'flex', flexDirection: 'column', height: panelHeight, minHeight: '520px', overflow: 'hidden' }}>
            <div style={{ padding: '14px', borderBottom: '1px solid #1f1f1f', display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <Field label="Search"><input value={query} onChange={e => setQuery(e.target.value)} placeholder="Company, contact, city, machine..." style={inputSt} /></Field>
              <form onSubmit={findNear} style={{ minWidth: 0 }}>
                <Field label="Near ZIP / postal">
                  <div style={{ display: 'flex', gap: '6px', minWidth: 0 }}>
                    <select aria-label="Country for ZIP search" value={zipCountry} onChange={e => { setZipCountry(e.target.value); setZipErr(''); }} style={{ ...inputSt, width: '64px', padding: '10px 4px', flex: '0 0 64px' }}>
                      <option value="US">US</option><option value="CA">CA</option><option value="MX">MX</option>
                    </select>
                    <input value={zipInput} onChange={e => { setZipInput(e.target.value); setZipErr(''); if (!e.target.value) setNear(null); }} placeholder={POSTAL_HINTS[zipCountry]} maxLength={10} style={{ ...inputSt, flex: '1 1 auto', width: 'auto', minWidth: 0 }} />
                    <button type="submit" style={{ ...btn, padding: '0 14px', flex: '0 0 auto' }}>Go</button>
                  </div>
                </Field>
              </form>
              <Field label="Machine">
                <select value={typeFilter} onChange={e => setTypeFilter(e.target.value)} style={inputSt}>
                  <option value="">Any</option>
                  {MACHINE_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                </select>
              </Field>
              {zipErr && <div style={{ color: '#fca5a5', fontSize: '12px' }}>{zipErr}</div>}
              {near && <div style={{ fontSize: '12px', color: '#9a9a9a' }}>Sorted by distance from {near.zip}. <button type="button" onClick={() => { setNear(null); setZipInput(''); }} style={linkBtn}>Clear</button></div>}
              <div role="group" aria-label="Reference status" style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                {chip('ALL', 'All')}{chip('GREAT', 'Great')}{chip('ASK_FIRST', 'Ask first')}{chip('DO_NOT_USE', 'Do not use')}
              </div>
            </div>
            <div style={{ flex: 1, overflowY: 'auto' }}>
              {visible.map(r => {
                const on = r.id === selectedId;
                return (
                  <button key={r.id} type="button" onClick={() => select(r.id, true)} style={{ display: 'flex', alignItems: 'center', gap: '12px', width: '100%', textAlign: 'left', padding: '12px 14px', border: 'none', borderBottom: '1px solid #1a1a1a', borderLeft: `3px solid ${on ? '#dc2626' : 'transparent'}`, background: on ? '#1a1a1a' : 'transparent', color: 'inherit', cursor: 'pointer', fontFamily: 'inherit' }}>
                    <span aria-hidden="true" style={{ width: '10px', height: '10px', borderRadius: '50%', flexShrink: 0, background: STATUS_COLORS[r.referenceStatus] }} />
                    <span style={{ display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0, flex: 1 }}>
                      <span style={{ fontSize: '14px', fontWeight: 600, color: '#f0f0f0' }}>{r.companyName}</span>
                      <span style={{ fontSize: '12px', color: '#9a9a9a', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {[cityLine(r), r.machineSummary].filter(Boolean).join(' -- ') || 'No details yet'}
                      </span>
                    </span>
                    {r.miles != null && <span style={{ fontSize: '12px', color: '#d4d4d4', whiteSpace: 'nowrap' }}>{Math.round(r.miles)} mi</span>}
                    {r.needsLocation && <span title="Needs location" style={{ fontSize: '10px', fontWeight: 700, color: '#fcd34d', border: '1px solid #78350f', borderRadius: '99px', padding: '2px 7px' }}>No pin</span>}
                  </button>
                );
              })}
              {!loading && visible.length === 0 && <p style={{ padding: '24px 16px', color: '#9a9a9a', fontSize: '13px', margin: 0 }}>No customers match.</p>}
            </div>
          </section>

          {/* Map */}
          <section aria-label="Map" style={{ flex: '999 1 480px', minWidth: 0, border: '1px solid #1f1f1f', borderRadius: '12px', overflow: 'hidden', position: 'relative', height: panelHeight, minHeight: '520px' }}>
            <ReferenceMap
              references={visible}
              selectedId={selectedId}
              onSelect={id => select(id)}
              editingPinId={movingPin ? selectedId : null}
              onPinMoved={onPinMoved}
              focus={focus}
            />
            <div style={{ position: 'absolute', left: '12px', bottom: '24px', zIndex: 500, display: 'flex', flexWrap: 'wrap', gap: '12px', padding: '8px 12px', background: 'rgba(17,17,17,0.92)', border: '1px solid #2a2a2a', borderRadius: '8px', fontSize: '12px', color: '#c4c4c4' }}>
              {Object.entries(STATUS_LABELS).map(([k, label]) => (
                <span key={k} style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  <span style={{ width: '10px', height: '10px', borderRadius: '50%', background: STATUS_COLORS[k] }} />{label}
                </span>
              ))}
            </div>
          </section>

          {/* Detail */}
          <section aria-label="Customer details" style={{ flex: '1 1 340px', maxWidth: '420px', minWidth: 0, background: '#111', border: '1px solid #1f1f1f', borderRadius: '12px', height: panelHeight, minHeight: '520px', overflowY: 'auto' }}>
            {selectedId && !detail && !detailErr
              ? <div style={{ padding: '28px 22px', color: '#8a8a8a' }}>Loading...</div>
              : (
                <DetailPanel
                  detail={detail}
                  isAdmin={isAdmin}
                  userId={user.id}
                  movingPin={movingPin}
                  busy={busy}
                  err={detailErr}
                  onToggleMovePin={() => setMovingPin(v => !v)}
                  onEdit={() => { setFormErr(''); setModal('edit'); }}
                  onRemove={() => act(async () => {
                    if (!window.confirm(`Remove ${detail.companyName} from the map? Board customers removed here are not added back automatically.`)) return;
                    await api(`/${detail.id}`, { method: 'DELETE' });
                    setSelectedId(null); setDetail(null);
                    await loadList();
                  })}
                  onRetryGeocode={() => act(async () => { const d = await api(`/${detail.id}/geocode`, { method: 'POST', body: {} }); mergeDetail(d); })}
                  onLogCall={({ prospect, note }) => act(async () => { const d = await api(`/${detail.id}/calls`, { method: 'POST', body: { prospect, note } }); mergeDetail(d); })}
                  onDeleteCall={callId => act(async () => { const d = await api(`/${detail.id}/calls/${callId}`, { method: 'DELETE' }); mergeDetail(d); })}
                />
              )}
          </section>
        </div>
      </div>

      {modal === 'add' && (
        <Modal title="Add reference customer" onClose={() => setModal(null)}>
          <ReferenceForm initial={emptyForm()} saving={saving} err={formErr} submitLabel="Save and place pin" onSubmit={saveNew} onCancel={() => setModal(null)} />
        </Modal>
      )}
      {modal === 'edit' && detail && (
        <Modal title={`Edit ${detail.companyName}`} onClose={() => setModal(null)}>
          <ReferenceForm
            initial={formFromRef(detail)}
            boardMachines={detail.machines.filter(m => m.source === 'BOARD')}
            saving={saving} err={formErr} submitLabel="Save changes"
            onSubmit={saveEdit} onCancel={() => setModal(null)}
          />
        </Modal>
      )}
      {modal === 'import' && <ImportModal onClose={() => setModal(null)} onDone={loadList} />}
    </>
  );
}
