// api/src/mcp/files.js
//
// Getting file bytes into an MCP tool call.
//
// ChatGPT: a tool lists its file inputs in _meta["openai/fileParams"]; the
// value arrives as { download_url, file_id, mime_type?, file_name? } with a
// temporary download URL.
// Other clients (Claude, Codex): pass sourceUrl, a public https link such as
// a manufacturer spec sheet. sourceUrl is checked so it cannot reach this
// server's private network (no localhost, 10.x, 169.254.x metadata, etc.).

import dns from 'dns';
import net from 'net';
import { s as z } from './schema.js';

export const MAX_FILE_BYTES = 10 * 1024 * 1024; // matches multer limit in products/bundles routes

// Shape ChatGPT requires: all four properties declared, only the first two required.
export const fileInput = z.object({
  download_url: z.string(),
  file_id: z.string(),
  mime_type: z.string().optional(),
  file_name: z.string().optional(),
});

const EXT_TYPES = {
  pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
};

function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe8')
    || v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb');
}

async function assertPublicHttps(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { throw new Error('sourceUrl is not a valid URL'); }
  if (u.protocol !== 'https:') throw new Error('sourceUrl must be https');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.promises.lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) {
    throw new Error('sourceUrl must point to a public internet host');
  }
  return u;
}

async function readCapped(r) {
  const len = Number(r.headers.get('content-length') || 0);
  if (len > MAX_FILE_BYTES) throw new Error(`File is ${(len / 1048576).toFixed(1)} MB; the limit is 10 MB`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX_FILE_BYTES) throw new Error(`File is ${(buf.length / 1048576).toFixed(1)} MB; the limit is 10 MB`);
  if (buf.length === 0) throw new Error('Downloaded file is empty');
  return buf;
}

// Returns { buffer, name, type }.
export async function fetchToolFile({ file, sourceUrl, fileName }) {
  let r; let finalUrl;
  if (file && file.download_url) {
    r = await fetch(file.download_url, { signal: AbortSignal.timeout(60000) });
    finalUrl = file.download_url;
  } else if (sourceUrl) {
    // Follow up to 3 redirects by hand so every hop is re-checked.
    let url = sourceUrl;
    for (let hop = 0; hop < 4; hop++) {
      await assertPublicHttps(url);
      r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(60000) });
      if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
        if (hop === 3) throw new Error('Too many redirects');
        url = new URL(r.headers.get('location'), url).toString();
        continue;
      }
      break;
    }
    finalUrl = url;
  } else {
    throw new Error('Attach the file in the chat (file) or give a public https link (sourceUrl)');
  }
  if (!r.ok) throw new Error(`Could not download the file (HTTP ${r.status})`);

  const buffer = await readCapped(r);
  let name = fileName || file?.file_name;
  if (!name) {
    const cd = r.headers.get('content-disposition') || '';
    const m = cd.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
    name = m ? decodeURIComponent(m[1]) : decodeURIComponent(new URL(finalUrl).pathname.split('/').pop() || '');
  }
  name = (name || 'attachment').replace(/[\\/\r\n"]/g, '_');

  let type = (file?.mime_type || r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!type || type === 'application/octet-stream' || type === 'binary/octet-stream') {
    type = EXT_TYPES[(name.split('.').pop() || '').toLowerCase()] || type;
  }
  if (!Object.values(EXT_TYPES).includes(type)) {
    throw new Error(`File type ${type || 'unknown'} is not allowed. Allowed: PDF, JPG, PNG, WEBP`);
  }
  if (!/\.[a-z0-9]{2,5}$/i.test(name)) {
    name = `${name}.${Object.keys(EXT_TYPES).find((k) => EXT_TYPES[k] === type)}`;
  }
  return { buffer, name, type };
}
