// Search for the "Search products or bundles to add" boxes on estimates and invoices.
// Words can be in any order, punctuation and spacing are ignored ("ss3015" finds "SS-3015"),
// small typos in words are forgiven (not in numbers), and it looks at name, SKU, model number, category and description.
// Bundles also match on the names and SKUs of the products inside them.
import { useEffect } from "react";

const norm    = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const compact = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");

// True when a and b differ by at most one edit (insert, delete or substitute).
function withinOneEdit(a, b) {
  if (a === b) return true;
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < la && j < lb) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (la > lb) i++;
    else if (lb > la) j++;
    else { i++; j++; }
  }
  return edits + (la - i) + (lb - j) <= 1;
}

const productFields = (p) => [p.name, p.sku, p.modelNumber, p.category, p.description];
const bundleFields  = (b) => [
  b.name, b.description,
  ...(b.items || []).flatMap(i => [i.product?.name, i.product?.sku, i.product?.modelNumber]),
];

function score(item, fieldsOf, q, tokens, nameOf, skuOf) {
  const fields = fieldsOf(item);
  const text = norm(fields.join(" "));
  const flat = compact(fields.join(" "));
  const words = text.split(" ");
  let total = 0;
  for (const t of tokens) {
    const tc = compact(t);
    if (!tc) continue;
    if (words.some(w => w.startsWith(t))) total += 3;
    else if (text.includes(t) || flat.includes(tc)) total += 2;
    else if (t.length >= 4 && !/\d/.test(t) && words.some(w => withinOneEdit(w, t) || (w.length > t.length && withinOneEdit(w.slice(0, t.length), t)))) total += 1;
    else return 0; // every word typed has to match something
  }
  const name = norm(nameOf(item)), sku = compact(skuOf(item)), qc = compact(q);
  if (sku && sku === qc) total += 100;
  if (name.startsWith(norm(q))) total += 50;
  else if (name.includes(norm(q))) total += 20;
  if (sku && qc && sku.startsWith(qc)) total += 15;
  return total;
}

function search(list, query, fieldsOf, nameOf = (i) => i.name, skuOf = (i) => i.sku) {
  const q = String(query ?? "").trim();
  if (!q) return list;
  const tokens = norm(q).split(" ").filter(Boolean);
  if (!tokens.length) return list;
  return list
    .map((item, idx) => ({ item, idx, s: score(item, fieldsOf, q, tokens, nameOf, skuOf) }))
    .filter(r => r.s > 0)
    .sort((a, b) => b.s - a.s || a.idx - b.idx)
    .map(r => r.item);
}

export const searchProducts = (list, query) => search(list, query, productFields);
export const searchBundles  = (list, query) => search(list, query, bundleFields);

// Same search for any list: fieldsOf returns the text fields to look in; the first one ranks highest.
export const searchBy = (list, query, fieldsOf) => search(list, query, fieldsOf, (i) => fieldsOf(i)[0], () => "");

// Closes a dropdown when you click outside it or press Escape.
export function useCloseOnOutside(ref, open, onClose) {
  useEffect(() => {
    if (!open) return;
    const onDown = (e) => { if (ref.current && !ref.current.contains(e.target)) onClose(); };
    const onKey  = (e) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("touchstart", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("touchstart", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [ref, open, onClose]);
}
