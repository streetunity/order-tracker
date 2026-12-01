"use client";

// Leaflet map for the customer reference page.
// Leaflet touches `window`, so it is loaded inside useEffect (never on the server).

import { useEffect, useRef } from 'react';
import 'leaflet/dist/leaflet.css';
import 'leaflet.markercluster/dist/MarkerCluster.css';

export const STATUS_COLORS = {
  GREAT:      '#22c55e',
  ASK_FIRST:  '#f59e0b',
  DO_NOT_USE: '#737373',
};

// Opens on North America (US, Canada, Mexico).
const US_CENTER = [41, -100];
const US_ZOOM = 3;

function pinHtml(color, selected) {
  const size = selected ? 24 : 16;
  const border = selected ? '3px solid #ffffff' : '2px solid #0a0a0a';
  const ring = selected ? '0 0 0 6px rgba(220,38,38,0.35),' : '';
  return `<span style="display:block;width:${size}px;height:${size}px;border-radius:50%;background:${color};border:${border};box-shadow:${ring}0 2px 6px rgba(0,0,0,0.6);box-sizing:border-box"></span>`;
}

export default function ReferenceMap({ references, selectedId, onSelect, editingPinId, onPinMoved, focus }) {
  const elRef = useRef(null);
  const mapRef = useRef(null);
  const LRef = useRef(null);
  const clusterRef = useRef(null);
  const selectedLayerRef = useRef(null);
  const readyRef = useRef(false);
  const latestProps = useRef({});
  latestProps.current = { references, selectedId, onSelect, editingPinId, onPinMoved };

  // Create the map once.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const L = (await import('leaflet')).default;
      window.L = L; // leaflet.markercluster attaches to the global L
      await import('leaflet.markercluster');
      if (cancelled || !elRef.current || mapRef.current) return;

      const map = L.map(elRef.current, { zoomControl: true, worldCopyJump: true, minZoom: 3 })
        .setView(US_CENTER, US_ZOOM);
      // OpenStreetMap standard tiles (no API key), darkened with a CSS filter
      // (.smt-dark-tiles below) to match the app.
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
        maxZoom: 19,
        className: 'smt-dark-tiles',
      }).addTo(map);

      const cluster = L.markerClusterGroup({
        showCoverageOnHover: false,
        maxClusterRadius: 40,
        iconCreateFunction: c => L.divIcon({
          html: `<span style="display:flex;align-items:center;justify-content:center;width:34px;height:34px;border-radius:50%;background:#dc2626;color:#fff;font:700 13px Inter,system-ui,sans-serif;border:2px solid #0a0a0a;box-shadow:0 2px 8px rgba(0,0,0,0.6)">${c.getChildCount()}</span>`,
          className: '', iconSize: [34, 34],
        }),
      });
      map.addLayer(cluster);
      const selectedLayer = L.layerGroup().addTo(map);

      LRef.current = L;
      mapRef.current = map;
      clusterRef.current = cluster;
      selectedLayerRef.current = selectedLayer;
      readyRef.current = true;
      drawMarkers();
    })();
    return () => {
      cancelled = true;
      if (mapRef.current) { mapRef.current.remove(); mapRef.current = null; }
      readyRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function drawMarkers() {
    if (!readyRef.current) return;
    const L = LRef.current;
    const { references: refs, selectedId: selId, onSelect: select, editingPinId: editId, onPinMoved: moved } = latestProps.current;
    const cluster = clusterRef.current;
    const selectedLayer = selectedLayerRef.current;
    cluster.clearLayers();
    selectedLayer.clearLayers();

    const markers = [];
    for (const r of refs || []) {
      if (r.latitude == null || r.longitude == null) continue;
      const isSel = r.id === selId;
      const draggable = isSel && editId === r.id;
      const marker = L.marker([r.latitude, r.longitude], {
        icon: L.divIcon({ html: pinHtml(STATUS_COLORS[r.referenceStatus] || '#737373', isSel), className: '', iconSize: isSel ? [24, 24] : [16, 16] }),
        title: r.companyName,
        keyboard: true,
        draggable,
        zIndexOffset: isSel ? 1000 : 0,
      });
      marker.on('click', () => select && select(r.id));
      if (draggable) {
        marker.on('dragend', e => {
          const { lat, lng } = e.target.getLatLng();
          moved && moved(r.id, lat, lng);
        });
      }
      if (isSel) selectedLayer.addLayer(marker); // keep the selected pin out of clusters
      else markers.push(marker);
    }
    cluster.addLayers(markers);
  }

  // Redraw when data, selection or pin-edit mode changes.
  useEffect(() => { drawMarkers(); }, [references, selectedId, editingPinId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Fly to a point when asked ({ lat, lng, zoom, key }).
  useEffect(() => {
    if (!focus || !mapRef.current) return;
    mapRef.current.flyTo([focus.lat, focus.lng], focus.zoom || Math.max(mapRef.current.getZoom(), 7), { duration: 0.6 });
  }, [focus]);

  return (
    <>
      <style>{`
        .smt-dark-tiles { filter: invert(100%) hue-rotate(180deg) brightness(0.9) contrast(0.9) saturate(0.4); }
        .leaflet-container { background: #0d0d0d; font-family: Inter, system-ui, sans-serif; }
        .leaflet-control-attribution { background: rgba(17,17,17,0.85) !important; color: #8a8a8a !important; }
        .leaflet-control-attribution a { color: #c4c4c4 !important; }
      `}</style>
      <div ref={elRef} style={{ width: '100%', height: '100%', background: '#0d0d0d' }} aria-label="Map of customer locations" role="region" />
    </>
  );
}
