// api/src/services/geocodeService.js
// Address -> lat/lng for the customer reference map.
//
// 1. US Census geocoder (free, no key) for full street addresses -> status OK
// 2. OpenStreetMap Nominatim for structured address -> status OK
// 3. Nominatim by ZIP, then by city/state -> status APPROX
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

function nominatim(params) {
  const run = async () => {
    const wait = Math.max(0, lastNominatimAt + 1100 - Date.now());
    if (wait) await new Promise(r => setTimeout(r, wait));
    lastNominatimAt = Date.now();
    const qs = new URLSearchParams({ format: 'json', limit: '1', countrycodes: 'us', ...params });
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

export async function geocodeZip(zip) {
  const z = clean(zip).slice(0, 5);
  if (!/^\d{5}$/.test(z)) return null;
  if (zipCache.has(z)) return zipCache.get(z);
  const hit = await nominatim({ postalcode: z });
  if (hit) zipCache.set(z, hit);
  return hit;
}

/**
 * Geocode an address. Returns { lat, lng, status: 'OK' | 'APPROX' } or null.
 * Accepts structured fields; `street` may also be a whole free-text address.
 */
export async function geocodeAddress({ street, city, state, zip } = {}) {
  street = clean(street); city = clean(city); state = clean(state); zip = clean(zip);

  if (street) {
    const oneLine = [street, city, [state, zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    const census = await censusOneLine(oneLine);
    if (census) return { ...census, status: 'OK' };

    const params = { street };
    if (city) params.city = city;
    if (state) params.state = state;
    if (zip) params.postalcode = zip;
    const osm = (city || state || zip) ? await nominatim(params) : await nominatim({ q: street });
    if (osm) return { ...osm, status: 'OK' };
  }

  if (zip) {
    const z = await geocodeZip(zip);
    if (z) return { ...z, status: 'APPROX' };
  }

  if (city && state) {
    const c = await nominatim({ city, state });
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
