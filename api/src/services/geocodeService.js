// api/src/services/geocodeService.js
// Address -> lat/lng for the customer reference map.
//
// Countries: US, CA (Canada), MX (Mexico).
// 1. US Census geocoder (free, no key) for full US street addresses -> status OK
// 2. OpenStreetMap Nominatim for structured address -> status OK
// 3. Nominatim by postal code, then by city/state -> status APPROX
//
// Nominatim's usage policy allows ~1 request/second with an identifying
// User-Agent, so every Nominatim call goes through a single throttled queue.

const CENSUS_URL = 'https://geocoding.geo.census.gov/geocoder/locations/onelineaddress';
const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
const USER_AGENT = 'SMT-OrderTracker/1.0 (smt-orders.com reference map)';
const TIMEOUT_MS = 10000;

const clean = v => (typeof v === 'string' ? v.trim() : '');

async function fetchJson(url, headers = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// ── Census ──────────────────────────────────────────────────────────────────
async function censusOneLine(address) {
  if (!address) return null;
  const url = `${CENSUS_URL}?address=${encodeURIComponent(address)}&benchmark=Public_AR_Current&format=json`;
  try {
    const data = await fetchJson(url);
    const m = data?.result?.addressMatches?.[0];
    if (!m?.coordinates) return null;
    return { lat: Number(m.coordinates.y), lng: Number(m.coordinates.x) };
  } catch (e) {
    console.warn('[GEOCODE] Census lookup failed:', e.message);
    return null;
  }
}

// ── Nominatim (throttled) ───────────────────────────────────────────────────
let nominatimChain = Promise.resolve();
let lastNominatimAt = 0;

export const COUNTRIES = ['US', 'CA', 'MX'];

const CA_POSTAL = /^([A-Za-z]\d[A-Za-z])\s*-?\s*(\d[A-Za-z]\d)$/;

// Normalize a postal code; returns { code, country } or null.
// Canadian codes are recognized by format; 5 digits are US unless told MX.
export function normalizePostal(raw, country) {
  const t = clean(raw);
  if (!t) return null;
  const ca = t.match(CA_POSTAL);
  if (ca) return { code: `${ca[1]} ${ca[2]}`.toUpperCase(), country: 'CA' };
  const five = t.replace(/\s+/g, '').match(/^(\d{5})(?:-?\d{4})?$/);
  if (five) return { code: five[1], country: country === 'MX' ? 'MX' : 'US' };
  return null;
}

function nominatim(params, country = 'US') {
  const run = async () => {
    const wait = Math.max(0, lastNominatimAt + 1100 - Date.now());
    if (wait) await new Promise(r => setTimeout(r, wait));
    lastNominatimAt = Date.now();
    const qs = new URLSearchParams({ format: 'json', limit: '1', countrycodes: String(country).toLowerCase(), ...params });
    try {
      const data = await fetchJson(`${NOMINATIM_URL}?${qs}`, { 'User-Agent': USER_AGENT });
      const hit = Array.isArray(data) ? data[0] : null;
      if (!hit) return null;
      return { lat: Number(hit.lat), lng: Number(hit.lon) };
    } catch (e) {
      console.warn('[GEOCODE] Nominatim lookup failed:', e.message);
      return null;
    }
  };
  const p = nominatimChain.then(run, run);
  nominatimChain = p.catch(() => null);
  return p;
}

const zipCache = new Map();

// Zippopotam.us fallback for postal-only lookups (Nominatim's postal index has gaps).
// Canada is keyed by the first 3 characters (FSA).
async function zippopotam(code, country) {
  const key = country === 'CA' ? code.slice(0, 3) : code;
  try {
    const data = await fetchJson(`https://api.zippopotam.us/${country.toLowerCase()}/${encodeURIComponent(key)}`, { 'User-Agent': USER_AGENT });
    const pl = data?.places?.[0];
    if (!pl) return null;
    const lat = Number(pl.latitude), lng = Number(pl.longitude);
    return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
  } catch (e) {
    if (!/HTTP 404/.test(e.message)) console.warn('[GEOCODE] Zippopotam lookup failed:', e.message);
    return null;
  }
}

export async function geocodeZip(zip, country) {
  const p = normalizePostal(zip, country);
  if (!p) return null;
  const key = `${p.country}:${p.code}`;
  if (zipCache.has(key)) return zipCache.get(key);
  const hit = (await nominatim({ postalcode: p.code }, p.country)) || (await zippopotam(p.code, p.country));
  if (hit) zipCache.set(key, hit);
  return hit;
}

/**
 * Geocode an address. Returns { lat, lng, status: 'OK' | 'APPROX' } or null.
 * Accepts structured fields; `street` may also be a whole free-text address.
 */
export async function geocodeAddress({ street, city, state, zip, country } = {}) {
  street = clean(street); city = clean(city); state = clean(state); zip = clean(zip);
  country = COUNTRIES.includes(country) ? country : 'US';

  if (street) {
    if (country === 'US') {
      const oneLine = [street, city, [state, zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
      const census = await censusOneLine(oneLine);
      if (census) return { ...census, status: 'OK' };
    }

    const params = { street };
    if (city) params.city = city;
    if (state) params.state = state;
    if (zip) params.postalcode = normalizePostal(zip, country)?.code || zip;
    const osm = (city || state || zip) ? await nominatim(params, country) : await nominatim({ q: street }, country);
    if (osm) return { ...osm, status: 'OK' };

    // Structured search can be strict; try the whole address as one line.
    if (city || state || zip) {
      const q = [street, city, state, zip].filter(Boolean).join(', ');
      const loose = await nominatim({ q }, country);
      if (loose) return { ...loose, status: 'OK' };
    }
  }

  if (zip) {
    const z = await geocodeZip(zip, country);
    if (z) return { ...z, status: 'APPROX' };
  }

  if (city) {
    const c = await nominatim(state ? { city, state } : { city }, country);
    if (c) return { ...c, status: 'APPROX' };
  }

  return null;
}

// Great-circle distance in miles.
export function distanceMiles(a, b) {
  const R = 3958.8;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}
