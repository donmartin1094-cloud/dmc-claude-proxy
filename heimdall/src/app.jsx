// React, ReactDOM loaded from CDN; exifr loaded from CDN
const { useState, useRef, useEffect } = React;


// ── Firestore REST helpers (read auto-captured field intel) ──────────────────
const _HD_FB_KEY  = 'AIzaSyA-km_fS86PCEXDpliAObRVJU34svg45Ds';
const _HD_FS_BASE = 'https://firestore.googleapis.com/v1/projects/dmc-estimate-assistant-bffd6/databases/(default)/documents/app_data';
async function hdFsGet(docName) {
  try {
    const res = await fetch(`${_HD_FS_BASE}/${docName}?key=${_HD_FB_KEY}`);
    if (!res.ok) return null;
    const doc = await res.json();
    const raw = doc.fields?.data?.stringValue;
    return raw ? JSON.parse(raw) : null;
  } catch(e) { return null; }
}

async function hdFsSet(docName, value) {
  try {
    const body = {
      fields: {
        data:      { stringValue: JSON.stringify(value) },
        updatedAt: { integerValue: String(Date.now()) }
      }
    };
    await fetch(
      `${_HD_FS_BASE}/${docName}?key=${_HD_FB_KEY}&updateMask.fieldPaths=data&updateMask.fieldPaths=updatedAt`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    );
  } catch(e) { console.warn('hdFsSet failed:', e.message); }
}

const TABS = ["Dashboard", "Master Schedule", "Equipment", "Dispatch Sheets", "Daily Schedule", "Field Intel", "Conflicts", "Export"];


// ─── ONESTEPGPS — proxied through Railway backend (key stays server-side) ────
const RAILWAY_BASE = (() => {
  const stored = localStorage.getItem('dmc_claude_proxy_url') || '';
  return stored ? stored.replace(/\/claude$/, '') : 'https://dmc-claude-proxy-production.up.railway.app';
})();

async function fetchGPSDevices() {
  const gpsKey = localStorage.getItem('HEIMDALL_API_KEY') || '';

  // 1st choice: direct OneStepGPS (API key in URL = simple GET = no CORS preflight)
  if (gpsKey) {
    try {
      const [devRes, grpRes] = await Promise.all([
        fetch(`https://track.onestepgps.com/v3/api/public/device?latest_point=true&api-key=${gpsKey}`),
        fetch(`https://track.onestepgps.com/v3/api/public/group?api-key=${gpsKey}`).catch(() => null)
      ]);
      if (devRes.ok) {
        const devData = await devRes.json();
        let groupNameMap = {};
        if (grpRes && grpRes.ok) {
          try {
            const grpData = await grpRes.json();
            const groups = grpData.result_list || grpData.groups || (Array.isArray(grpData) ? grpData : []);
            groups.forEach(g => {
              if (g.group_id != null) groupNameMap[String(g.group_id)] = g.group_name || g.name || String(g.group_id);
            });
          } catch(e) {}
        }
        const devices = (devData.result_list || []).map(dev => {
          let names = [];
          const g = dev.groups || dev.group_ids || dev.group_id;
          if (Array.isArray(g)) {
            names = g.map(x => {
              if (typeof x === 'string' || typeof x === 'number') return groupNameMap[String(x)] || String(x);
              return x.group_name || x.name || groupNameMap[String(x.group_id)] || null;
            }).filter(Boolean);
          } else if (g != null) {
            names = [groupNameMap[String(g)] || String(g)];
          }
          return Object.assign({}, dev, { _groupNames: names.length ? names : ['Ungrouped Devices'] });
        });
        return Object.assign({}, devData, { result_list: devices, _groupMap: groupNameMap });
      } else {
        console.warn('[GPS] Direct API returned', devRes.status);
      }
    } catch(e) { console.warn('[GPS] Direct API error:', e.message); }
  }

  // 2nd choice: Netlify function (server-side proxy)
  try {
    const r = await fetch('/.netlify/functions/gps-proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: gpsKey })
    });
    if (r.ok) {
      const d = await r.json();
      if (d && Array.isArray(d.result_list)) return d;
    } else {
      console.warn('[GPS] Netlify proxy returned', r.status);
    }
  } catch(e) { console.warn('[GPS] Netlify proxy error:', e.message); }

  // 3rd choice: Railway proxy
  try {
    const r2 = await fetch(`${RAILWAY_BASE}/gps/devices`, {
      headers: gpsKey ? { 'x-gps-key': gpsKey } : {}
    });
    if (r2.ok) {
      const d2 = await r2.json();
      if (d2 && Array.isArray(d2.result_list)) return d2;
    } else {
      console.warn('[GPS] Railway proxy returned', r2.status);
    }
  } catch(e) { console.warn('[GPS] Railway proxy error:', e.message); }

  throw new Error('GPS fetch failed — all endpoints unavailable');
}

// Caches a trimmed GPS snapshot to localStorage so the main DMC app's
// Equipment tab (_fleetGetGpsData/_fleetGpsInfoFor in index.html) can read
// live locations without its own API hookup, and so this component's own
// "live fetch came back empty, fall back to cache" path has something to
// show. Only the fields either consumer actually reads are kept (the raw
// OneStepGPS response carries a lot more per device), devices that haven't
// reported in 24h+ are dropped since neither consumer treats them as live
// anyway, and the write is skipped entirely if the trimmed payload still
// comes out over ~200KB rather than risk pushing localStorage over quota.
function cacheGpsSnapshot(list) {
  try {
    const now = Date.now();
    const trimmed = (list || [])
      .filter(d => {
        const pt = d && d.latest_device_point;
        return !!(pt && pt.dt_tracker && (now - new Date(pt.dt_tracker).getTime()) < 24 * 60 * 60 * 1000);
      })
      .map(d => ({
        device_id: d.device_id,
        display_name: d.display_name,
        latest_device_point: {
          speed: d.latest_device_point.speed,
          drive_status: d.latest_device_point.drive_status,
          formatted_address: d.latest_device_point.formatted_address,
          lat: d.latest_device_point.lat,
          lng: d.latest_device_point.lng,
          dt_tracker: d.latest_device_point.dt_tracker,
          dt_server: d.latest_device_point.dt_server
        }
      }));
    const payload = JSON.stringify({ ts: now, devices: trimmed });
    if (payload.length > 200 * 1024) {
      console.warn('[Heimdall] GPS cache payload too large (' + payload.length + ' bytes) — skipped write');
      return;
    }
    localStorage.setItem('dmc_gps_cache', payload);
  } catch(e) {}
}

// ─── CLAUDE API ───────────────────────────────────────────────────────────────
async function callClaude(messages, maxTokens = 4096) {
  const res = await fetch('/.netlify/functions/claude-proxy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-opus-4-6',
      max_tokens: maxTokens,
      messages
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || data.error || 'Claude API error');
  if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
  return data.content[0].text;
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function fileToPreviewURL(file) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(file);
  });
}

// ─── GEO HELPERS ──────────────────────────────────────────────────────────────

// Haversine distance in miles between two lat/lng points
function haversineMiles(lat1, lon1, lat2, lon2) {
  const R = 3958.8;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat/2)**2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon/2)**2;
  return R * 2 * Math.asin(Math.sqrt(a));
}

// Geocode an address → { lat, lon } using Nominatim (cached in localStorage)
async function geocodeAddress(address) {
  if (!address) return null;
  const cacheKey = 'hd_geo_' + address.trim().toLowerCase().replace(/\s+/g, '_');
  const cached = localStorage.getItem(cacheKey);
  if (cached) { try { return JSON.parse(cached); } catch(e) {} }
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(address)}&format=json&limit=1`,
      { headers: { 'Accept-Language': 'en', 'User-Agent': 'DMCApp/1.0' } }
    );
    const data = await res.json();
    if (!data.length) return null;
    const result = { lat: parseFloat(data[0].lat), lon: parseFloat(data[0].lon) };
    localStorage.setItem(cacheKey, JSON.stringify(result));
    return result;
  } catch(e) { return null; }
}

// Extract GPS coords from a photo file using exifr
async function getPhotoGPS(file) {
  try {
    if (!window.exifr) return null;
    const gps = await window.exifr.gps(file);
    if (!gps || !gps.latitude || !gps.longitude) return null;
    return { lat: gps.latitude, lon: gps.longitude };
  } catch(e) { return null; }
}

// Given a photo GPS and job address, return { distanceMiles, onSite, noGps }
async function checkPhotoLocation(file, jobAddress) {
  const photoGps = await getPhotoGPS(file);
  if (!photoGps) return { noGps: true, distanceMiles: null, onSite: null };
  if (!jobAddress) return { noGps: false, distanceMiles: null, onSite: null };
  const jobGps = await geocodeAddress(jobAddress);
  if (!jobGps) return { noGps: false, distanceMiles: null, onSite: null };
  const distanceMiles = haversineMiles(photoGps.lat, photoGps.lon, jobGps.lat, jobGps.lon);
  return { noGps: false, distanceMiles, onSite: distanceMiles <= 0.5, photoGps, jobGps };
}

// ─── MOCK DATA ────────────────────────────────────────────────────────────────
const mockEquipment = [
  { id: "EQ-101", name: "CAT 349 Excavator", gpsStatus: "At Yard", location: "Main Yard", lastMove: "2026-03-20", available: true },
  { id: "EQ-102", name: "Komatsu D65 Dozer", gpsStatus: "On Job", location: "Job #2241 - Hwy 74 Widening", lastMove: "2026-03-22", available: false },
  { id: "EQ-103", name: "CAT 140 Grader", gpsStatus: "At Yard", location: "Main Yard", lastMove: "2026-03-18", available: true },
  { id: "EQ-104", name: "Volvo EC300 Excavator", gpsStatus: "On Job", location: "Job #2238 - Runway Ext.", lastMove: "2026-03-15", available: false },
  { id: "EQ-105", name: "CAT 745 Articulated Truck", gpsStatus: "At Yard", location: "Main Yard", lastMove: "2026-03-23", available: true },
];

const mockJobs = [
  { id: "JOB-2244", name: "I-485 Loop Grading", startDate: "2026-03-27", site: "Charlotte, NC", address: "I-485 & Lawyers Rd, Charlotte, NC", equipmentNeeded: ["EQ-101", "EQ-103"], status: "Needs Move" },
  { id: "JOB-2245", name: "Union County Rd Widening", startDate: "2026-03-28", site: "Monroe, NC", address: "Hwy 74 & Rocky River Rd, Monroe, NC", equipmentNeeded: ["EQ-105"], status: "Needs Move" },
  { id: "JOB-2241", name: "Hwy 74 Widening", startDate: "2026-03-10", site: "Gastonia, NC", address: "Hwy 74 W, Gastonia, NC", equipmentNeeded: ["EQ-102"], status: "Active" },
  { id: "JOB-2246", name: "Cabarrus Grading Pkg", startDate: "2026-03-30", site: "Concord, NC", address: "George W Liles Pkwy, Concord, NC", equipmentNeeded: ["EQ-104"], status: "Conflict" },
];

const mockDrivers = [
  { id: "DRV-01", name: "Mike Harrell", truck: "Peterbilt 389 - TR-11", available: true, phone: "704-555-0181" },
  { id: "DRV-02", name: "Tony Vasquez", truck: "Kenworth W900 - TR-14", available: true, phone: "704-555-0194" },
  { id: "DRV-03", name: "Josh Bennett", truck: "Freightliner Cascadia - TR-07", available: false, phone: "704-555-0162" },
  { id: "DRV-04", name: "Dale Pruitt", truck: "Peterbilt 567 - TR-19", available: true, phone: "704-555-0177" },
];

const mockMoveHistory = [
  { date: "2026-03-22", eq: "EQ-102", driver: "Mike Harrell", from: "Main Yard", to: "Job #2241", miles: 28, duration: "1h 05m" },
  { date: "2026-03-18", eq: "EQ-103", driver: "Tony Vasquez", from: "Job #2237", to: "Main Yard", miles: 34, duration: "1h 20m" },
  { date: "2026-03-15", eq: "EQ-104", driver: "Dale Pruitt", from: "Main Yard", to: "Job #2238", miles: 12, duration: "0h 40m" },
  { date: "2026-03-10", eq: "EQ-101", driver: "Josh Bennett", from: "Job #2236", to: "Main Yard", miles: 19, duration: "0h 55m" },
];

const autoDispatches = [
  { id: "DISP-001", jobId: "JOB-2244", jobName: "I-485 Loop Grading", eqId: "EQ-101", eqName: "CAT 349 Excavator", driverId: "DRV-01", driverName: "Mike Harrell", truck: "TR-11", from: "Main Yard", to: "Charlotte, NC", address: "I-485 & Lawyers Rd, Charlotte, NC", date: "2026-03-26", time: "06:00", miles: 22, permit: "Required", status: "Pending" },
  { id: "DISP-002", jobId: "JOB-2244", jobName: "I-485 Loop Grading", eqId: "EQ-103", eqName: "CAT 140 Grader", driverId: "DRV-02", driverName: "Tony Vasquez", truck: "TR-14", from: "Main Yard", to: "Charlotte, NC", address: "I-485 & Lawyers Rd, Charlotte, NC", date: "2026-03-26", time: "07:30", miles: 22, permit: "Required", status: "Pending" },
  { id: "DISP-003", jobId: "JOB-2245", jobName: "Union County Rd Widening", eqId: "EQ-105", eqName: "CAT 745 Art. Truck", driverId: "DRV-04", driverName: "Dale Pruitt", truck: "TR-19", from: "Main Yard", to: "Monroe, NC", address: "Hwy 74 & Rocky River Rd, Monroe, NC", date: "2026-03-27", time: "06:00", miles: 31, permit: "Not Required", status: "Pending" },
];

const conflicts = [
  { id: "CON-001", severity: "High", type: "Equipment Not Returned", desc: "EQ-104 (Volvo EC300) needed at Job #2246 by 3/30 but currently committed to Job #2238 with no scheduled return.", affectedJob: "JOB-2246", resolution: "Coordinate early release from Job #2238 or source alternate excavator." },
  { id: "CON-002", severity: "Medium", type: "Driver Unavailable", desc: "Josh Bennett (TR-07) is unavailable 3/26-3/27 — no coverage for backup hauls during peak move window.", affectedJob: "General", resolution: "Assign Dale Pruitt as backup after DISP-003 completes." },
];

// ─── HELPERS ──────────────────────────────────────────────────────────────────

const statusColor = (s) => {
  if (s === "Active") return "bg-green-100 text-green-800";
  if (s === "Needs Move") return "bg-yellow-100 text-yellow-800";
  if (s === "Conflict") return "bg-red-100 text-red-800";
  if (s === "Pending") return "bg-blue-100 text-blue-800";
  if (s === "Approved") return "bg-green-100 text-green-800";
  return "bg-gray-100 text-gray-700";
};

const severityColor = (s) =>
  s === "High"
    ? "bg-red-100 text-red-800 border-red-200"
    : "bg-yellow-100 text-yellow-800 border-yellow-200";

// ─── ANALYSIS RESULT CARD ─────────────────────────────────────────────────────

function AnalysisCard({ result, headerColor = "bg-gray-800", onPushToPricing, onDelete }) {
  const [expanded, setExpanded] = useState(true);
  return (
    <div className="bg-white rounded-lg border shadow-sm overflow-hidden">
      <div className={`${headerColor} text-white px-3 py-2 flex justify-between items-center`}>
        <div>
          <div className="font-bold text-sm">{result.jobId || 'General'} · {result.fileName || (result.photoCount + ' photos')}</div>
          <div className="text-xs opacity-70">{result.date}{result.planRef ? ` · Plan: ${result.planRef}` : ''}</div>
        </div>
        <div className="flex gap-2 items-center">
          <button onClick={() => setExpanded(e => !e)} className="text-xs opacity-60 hover:opacity-100">{expanded ? '▲' : '▼'}</button>
          <button onClick={onDelete} className="text-xs opacity-40 hover:opacity-100" title="Remove">✕</button>
        </div>
      </div>
      {expanded && (
        <>
          <div className="p-3 analysis-output text-gray-700">{result.analysis}</div>
          {onPushToPricing && (
            <div className="px-3 pb-3 border-t pt-2 flex gap-2">
              <button
                onClick={() => onPushToPricing(result)}
                className="bg-yellow-400 text-black font-semibold text-xs px-3 py-1.5 rounded hover:bg-yellow-300 transition-colors"
              >
                ↗ Push Estimates to Pricing Sheet
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ─── EQUIPMENT MAP ────────────────────────────────────────────────────────────

function EquipmentMap({ devices, getDeviceName, getDeviceEquipNum, getDeviceStatus, getDeviceAddress, getDeviceUpdated, jobSites = [] }) {
  const mapRef = React.useRef(null);
  const leafletRef = React.useRef(null);
  const markersRef = React.useRef([]);
  const jobMarkersRef = React.useRef([]);
  const geocacheRef = React.useRef({});

  React.useEffect(() => {
    if (!mapRef.current || leafletRef.current) return;
    const map = L.map(mapRef.current, {
      center: [35.5, -80.8],
      zoom: 9,
      zoomControl: true,
      attributionControl: false
    });
    L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
      attribution: '© OpenStreetMap contributors © CARTO',
      subdomains: 'abcd',
      maxZoom: 19
    }).addTo(map);
    leafletRef.current = map;
    map.whenReady(() => { map.invalidateSize(); });
    const ro = new ResizeObserver(() => map.invalidateSize());
    ro.observe(mapRef.current);
    return () => { ro.disconnect(); map.remove(); leafletRef.current = null; };
  }, []);

  React.useEffect(() => {
    const map = leafletRef.current;
    if (!map) return;
    // Clear old markers
    markersRef.current.forEach(m => m.remove());
    markersRef.current = [];

    const validDevices = devices.filter(d => {
      const pt = d.latest_device_point;
      return pt && pt.lat && pt.lng;
    });

    if (!validDevices.length) return;

    const bounds = [];
    validDevices.forEach(dev => {
      const pt = dev.latest_device_point;
      const lat = parseFloat(pt.lat), lng = parseFloat(pt.lng);
      const st = getDeviceStatus(dev);
      const isMoving = st.label && st.label.startsWith('Moving');
      const name = getDeviceName(dev);
      const num  = getDeviceEquipNum(dev);
      const addr = getDeviceAddress(dev);
      const updated = getDeviceUpdated(dev);
      const spd = parseFloat(pt.speed) || 0;

      const icon = L.divIcon({
        className: '',
        html: `<div class="eq-marker-pin${isMoving ? ' moving' : ''}"></div>`,
        iconSize: [14, 14],
        iconAnchor: [7, 7],
        popupAnchor: [0, -10]
      });

      const popupHtml = `<div class="eq-popup" style="padding:10px 12px;min-width:180px;">
        <div style="font-family:'Bebas Neue',sans-serif;font-size:14px;letter-spacing:2px;color:#f5c518;margin-bottom:4px;">
          ${num ? num + ' · ' : ''}${name}
        </div>
        <div style="font-size:9px;color:${isMoving ? '#5ab4f5' : '#7ecb8f'};margin-bottom:4px;">
          ● ${st.label}${spd > 2 ? '' : ''}
        </div>
        ${addr ? `<div style="font-size:9px;color:#9b9488;margin-bottom:2px;">${addr}</div>` : ''}
        ${updated ? `<div style="font-size:8px;color:#9b9488;">Updated: ${updated}</div>` : ''}
      </div>`;

      const marker = L.marker([lat, lng], { icon })
        .addTo(map)
        .bindPopup(popupHtml, { className: 'eq-popup-wrap', maxWidth: 240 });

      markersRef.current.push(marker);
      bounds.push([lat, lng]);
    });

    if (bounds.length === 1) {
      map.setView(bounds[0], 13);
    } else if (bounds.length > 1) {
      map.fitBounds(bounds, { padding: [40, 40], maxZoom: 13 });
    }
  }, [devices]);

  // Job site markers — geocode location strings and place purple diamond pins
  React.useEffect(() => {
    const map = leafletRef.current;
    if (!map) return;
    // Clear old job markers
    jobMarkersRef.current.forEach(m => m.remove());
    jobMarkersRef.current = [];
    if (!jobSites || jobSites.length === 0) return;

    jobSites.forEach(async (site) => {
      const loc = (site.location || '').trim();
      if (!loc) return;
      // Geocode (with cache)
      let coords = geocacheRef.current[loc];
      if (!coords) {
        try {
          const r = await fetch(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(loc)}&format=json&limit=1`);
          const data = await r.json();
          if (data && data[0]) {
            coords = { lat: parseFloat(data[0].lat), lng: parseFloat(data[0].lon) };
            geocacheRef.current[loc] = coords;
          }
        } catch(e) { return; }
      }
      if (!coords) return;
      const icon = L.divIcon({
        className: '',
        html: `<div class="job-site-pin"></div>`,
        iconSize: [14, 14],
        iconAnchor: [7, 7],
        popupAnchor: [0, -12]
      });
      const eqList = (site.onSiteEquipment || []).map(e => e.name || e.type).filter(Boolean);
      const popupHtml = `<div class="eq-popup" style="padding:10px 12px;min-width:190px;">
        <div style="font-family:'Bebas Neue',sans-serif;font-size:13px;letter-spacing:2px;color:#a78bfa;margin-bottom:4px;">
          📍 ${site.jobName || site.jobNum || 'Job Site'}
        </div>
        ${site.jobNum && site.jobName ? `<div style="font-size:9px;color:#9b9488;margin-bottom:4px;">${site.jobNum}</div>` : ''}
        <div style="font-size:9px;color:#c4b5fd;margin-bottom:5px;">${loc}</div>
        ${eqList.length ? `<div style="font-size:8px;color:#9b9488;margin-bottom:3px;letter-spacing:0.5px;text-transform:uppercase;">Equipment on site:</div>
        <div style="display:flex;flex-wrap:wrap;gap:3px;">
          ${eqList.map(e => `<span style="background:rgba(167,139,250,0.15);border:1px solid rgba(167,139,250,0.3);border-radius:3px;padding:1px 5px;font-size:8px;color:#c4b5fd;">${e}</span>`).join('')}
        </div>` : ''}
      </div>`;
      const marker = L.marker([coords.lat, coords.lng], { icon })
        .addTo(map)
        .bindPopup(popupHtml, { className: 'eq-popup-wrap', maxWidth: 240 });
      jobMarkersRef.current.push(marker);
    });
  }, [jobSites]);

  return (
    <div ref={mapRef} style={{
      width: '100%', height: '578px',
      borderRadius: 'var(--radius-lg)',
      border: '1px solid var(--asphalt-light)',
      overflow: 'hidden',
      position: 'relative'
    }} />
  );
}

// ─── DAILY HAUL WIDGET ────────────────────────────────────────────────────────

function DailyHaulWidget({ driverKey }) {
  const STORAGE_KEY   = 'dmc_haul_assignment';
  const TICKETS_KEY   = 'dmc_haul_tickets';
  const TONS_PER_LOAD = 22.5;

  const readAssign  = () => { try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'); } catch(e) { return {}; } };
  const writeAssign = (obj) => { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(obj)); } catch(e) {} };
  const readTickets = () => { try { return JSON.parse(localStorage.getItem(TICKETS_KEY) || '[]'); } catch(e) { return []; } };
  const writeTickets = (arr) => { try { localStorage.setItem(TICKETS_KEY, JSON.stringify(arr)); } catch(e) {} };

  const todayStr = () => { const d = new Date(); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); };
  const nowTime  = () => { const d = new Date(); let h=d.getHours(), m=d.getMinutes(), ampm=h>=12?'PM':'AM'; h=h%12||12; return h+':'+(m<10?'0':'')+m+' '+ampm; };

  const BLANK  = { foreman:'', jobNum:'', gcName:'', projectName:'', plantName:'', plantLocation:'', loadTime:'', projectedTonnage:'' };
  const SAMPLE = { foreman:'Mike Carreiro', jobNum:'DMC-2026-047', gcName:'Gilbane Building Company', projectName:'Route 9 Corridor Repaving — Phase 2', plantName:'P.J. Keating Asphalt Plant', plantLocation:'174 Peckham St, Raynham, MA 02767', loadTime:'6:30 AM', projectedTonnage:'247.5' };
  const TICKET_BLANK = { ticketNum:'', timeLoaded:'', mixType:'', actualTonnage:'', truckNum:'', mixTemp:'', notes:'', slipPhoto:null };

  const [open,         setOpen]         = React.useState(false);
  const [editing,      setEditing]      = React.useState(false);
  const [draft,        setDraft]        = React.useState(BLANK);
  const [saved,        setSaved]        = React.useState(() => { const r = readAssign()[driverKey]; return (r && Object.values(r).some(v=>v)) ? r : SAMPLE; });
  const [tickets,      setTickets]      = React.useState(() => readTickets().filter(t => t.driverKey === driverKey && t.date === todayStr()));
  const [showForm,     setShowForm]     = React.useState(false);
  const [ticketDraft,  setTicketDraft]  = React.useState(TICKET_BLANK);
  const [viewSlip,     setViewSlip]     = React.useState(null); // base64 photo to preview
  const slipPhotoRef = React.useRef(null);

  const projLoads   = saved.projectedTonnage ? Math.round(parseFloat(saved.projectedTonnage) / TONS_PER_LOAD) : null;
  const loadsLogged = tickets.length;

  const startEdit  = () => { setDraft({ ...BLANK, ...saved }); setEditing(true); };
  const cancelEdit = () => setEditing(false);
  const saveEdit   = () => {
    const all = readAssign(); all[driverKey] = { ...draft }; writeAssign(all);
    setSaved({ ...draft }); setEditing(false);
  };

  const openTicketForm = () => {
    setTicketDraft({ ...TICKET_BLANK, timeLoaded: nowTime(), loadNum: tickets.length + 1 });
    setShowForm(true);
  };

  const submitTicket = () => {
    const newTicket = {
      id: Date.now() + '_' + Math.random().toString(36).slice(2,7),
      driverKey,
      date:     todayStr(),
      loadNum:  tickets.length + 1,
      jobNum:   saved.jobNum || '',
      jobName:  saved.projectName || '',
      ...ticketDraft,
      timestamp: Date.now(),
    };
    // Persist to all-tickets list
    const all = readTickets();
    all.push(newTicket);
    writeTickets(all);
    // Append slip photo to job records if jobNum exists
    if (newTicket.jobNum && newTicket.slipPhoto) {
      try {
        const jobSlips = JSON.parse(localStorage.getItem('dmc_mix_slips') || '{}');
        if (!jobSlips[newTicket.jobNum]) jobSlips[newTicket.jobNum] = [];
        jobSlips[newTicket.jobNum].push({ ticketId: newTicket.id, loadNum: newTicket.loadNum, photo: newTicket.slipPhoto, timestamp: newTicket.timestamp, driver: driverKey });
        localStorage.setItem('dmc_mix_slips', JSON.stringify(jobSlips));
      } catch(e) {}
    }
    const todayTickets = all.filter(t => t.driverKey === driverKey && t.date === todayStr());
    setTickets(todayTickets);
    setShowForm(false);
    setTicketDraft(TICKET_BLANK);
  };

  const FIELDS = [
    { key:'foreman',          label:'Foreman'          },
    { key:'jobNum',           label:'Job #'             },
    { key:'gcName',           label:'GC Name'           },
    { key:'projectName',      label:'Project Name'      },
    { key:'plantName',        label:'Plant Name'        },
    { key:'plantLocation',    label:'Plant Location'    },
    { key:'loadTime',         label:'Load Time'         },
    { key:'projectedTonnage', label:'Projected Tonnage' },
  ];
  const hasData = FIELDS.some(f => saved[f.key]);

  const INPUT_STYLE = { width:'100%', boxSizing:'border-box', background:'var(--asphalt)', border:'1px solid var(--asphalt-light)', borderRadius:'5px', color:'var(--white)', fontFamily:"'DM Mono',monospace", fontSize:'10px', padding:'5px 8px', outline:'none' };

  return (
    <>
    {/* ── Mix Slip photo preview overlay ── */}
    {viewSlip && (
      <div onClick={() => setViewSlip(null)} style={{position:'fixed',inset:0,zIndex:9900,background:'rgba(0,0,0,0.88)',display:'flex',alignItems:'center',justifyContent:'center'}}>
        <img src={viewSlip} style={{maxWidth:'92vw',maxHeight:'88vh',borderRadius:'8px',boxShadow:'0 0 40px rgba(0,0,0,0.8)'}} />
        <button onClick={() => setViewSlip(null)} style={{position:'absolute',top:'16px',right:'16px',background:'rgba(0,0,0,0.6)',border:'1px solid rgba(255,255,255,0.2)',borderRadius:'6px',color:'#fff',fontSize:'16px',padding:'6px 12px',cursor:'pointer'}}>✕</button>
      </div>
    )}

    {/* ── Load Ticket form modal ── */}
    {showForm && (
      <div style={{position:'fixed',inset:0,zIndex:9800,background:'rgba(0,0,0,0.78)',display:'flex',alignItems:'center',justifyContent:'center',padding:'12px'}}>
        <div style={{width:'min(480px,100%)',background:'#1e1e1e',borderRadius:'12px',border:'1px solid rgba(126,203,143,0.3)',boxShadow:'0 20px 60px rgba(0,0,0,0.8)',display:'flex',flexDirection:'column',maxHeight:'92vh',overflow:'hidden'}}>
          {/* Modal header */}
          <div style={{padding:'14px 18px',borderBottom:'1px solid rgba(126,203,143,0.15)',display:'flex',alignItems:'center',justifyContent:'space-between',flexShrink:0}}>
            <div>
              <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'18px',letterSpacing:'2px',color:'#7ecb8f'}}>🧾 Load Ticket — Load {tickets.length + 1}</div>
              {saved.jobNum && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'rgba(155,148,136,0.6)',marginTop:'2px'}}>{saved.projectName || saved.jobNum}</div>}
            </div>
            <button onClick={() => setShowForm(false)} style={{background:'none',border:'1px solid rgba(155,148,136,0.3)',borderRadius:'5px',color:'var(--concrete-dim)',fontSize:'14px',padding:'4px 8px',cursor:'pointer'}}>✕</button>
          </div>

          {/* Form body */}
          <div style={{overflowY:'auto',padding:'16px 18px',display:'flex',flexDirection:'column',gap:'10px'}}>
            {[
              { key:'ticketNum',     label:'Ticket #',        type:'text',   ph:'Plant ticket number' },
              { key:'timeLoaded',    label:'Time Loaded',     type:'text',   ph:'e.g. 7:15 AM' },
              { key:'mixType',       label:'Mix Type / Design', type:'text', ph:'e.g. 9.5mm Superpave' },
              { key:'actualTonnage', label:'Actual Tonnage',  type:'number', ph:'tons' },
              { key:'truckNum',      label:'Truck #',         type:'text',   ph:'e.g. T-14' },
              { key:'mixTemp',       label:'Mix Temp (°F)',   type:'number', ph:'°F' },
            ].map(f => (
              <div key={f.key}>
                <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.6)',letterSpacing:'1px',textTransform:'uppercase',marginBottom:'3px'}}>{f.label}</div>
                <input type={f.type} value={ticketDraft[f.key]||''} placeholder={f.ph}
                  onChange={e => setTicketDraft(d => ({...d, [f.key]: e.target.value}))}
                  style={INPUT_STYLE} />
              </div>
            ))}

            <div>
              <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.6)',letterSpacing:'1px',textTransform:'uppercase',marginBottom:'3px'}}>Notes</div>
              <textarea value={ticketDraft.notes||''} onChange={e => setTicketDraft(d => ({...d, notes: e.target.value}))}
                placeholder="Any notes about this load…" rows={2}
                style={{...INPUT_STYLE, resize:'vertical', lineHeight:'1.4'}} />
            </div>

            {/* Mix slip photo */}
            <div>
              <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.6)',letterSpacing:'1px',textTransform:'uppercase',marginBottom:'6px'}}>Mix Slip Photo</div>
              {ticketDraft.slipPhoto ? (
                <div style={{position:'relative',display:'inline-block'}}>
                  <img src={ticketDraft.slipPhoto} onClick={() => setViewSlip(ticketDraft.slipPhoto)}
                    style={{width:'100%',maxHeight:'160px',objectFit:'cover',borderRadius:'6px',border:'1px solid rgba(126,203,143,0.3)',cursor:'zoom-in',display:'block'}} />
                  <button onClick={() => setTicketDraft(d => ({...d, slipPhoto:null}))}
                    style={{position:'absolute',top:'6px',right:'6px',background:'rgba(0,0,0,0.65)',border:'1px solid rgba(217,79,61,0.5)',borderRadius:'4px',color:'var(--red)',fontSize:'11px',padding:'3px 7px',cursor:'pointer'}}>✕</button>
                  <button onClick={() => slipPhotoRef.current?.click()}
                    style={{position:'absolute',bottom:'6px',right:'6px',background:'rgba(0,0,0,0.65)',border:'1px solid rgba(90,180,245,0.5)',borderRadius:'4px',color:'#5ab4f5',fontFamily:"'DM Mono',monospace",fontSize:'9px',padding:'3px 8px',cursor:'pointer'}}>Replace</button>
                </div>
              ) : (
                <button onClick={() => slipPhotoRef.current?.click()}
                  style={{width:'100%',padding:'20px',background:'rgba(126,203,143,0.05)',border:'2px dashed rgba(126,203,143,0.3)',borderRadius:'8px',color:'#7ecb8f',fontFamily:"'DM Mono',monospace",fontSize:'10px',cursor:'pointer',display:'flex',flexDirection:'column',alignItems:'center',gap:'4px'}}>
                  <span style={{fontSize:'24px'}}>📸</span>
                  <span>Tap to capture or upload mix slip</span>
                  <span style={{fontSize:'8px',opacity:0.5}}>camera · gallery · files</span>
                </button>
              )}
              <input ref={slipPhotoRef} type="file" accept="image/*" capture="environment" style={{display:'none'}}
                onChange={e => {
                  const file = e.target.files?.[0]; if (!file) return;
                  const reader = new FileReader();
                  reader.onload = ev => setTicketDraft(d => ({...d, slipPhoto: ev.target.result}));
                  reader.readAsDataURL(file);
                  e.target.value = '';
                }} />
            </div>
          </div>

          {/* Footer buttons */}
          <div style={{padding:'12px 18px',borderTop:'1px solid rgba(126,203,143,0.15)',display:'flex',gap:'8px',flexShrink:0}}>
            <button onClick={() => setShowForm(false)}
              style={{flex:1,padding:'9px',background:'none',border:'1px solid var(--asphalt-light)',borderRadius:'6px',color:'var(--concrete-dim)',fontFamily:"'DM Mono',monospace",fontSize:'10px',cursor:'pointer'}}>
              Cancel
            </button>
            <button onClick={submitTicket}
              style={{flex:2,padding:'9px',background:'rgba(126,203,143,0.15)',border:'1px solid rgba(126,203,143,0.45)',borderRadius:'6px',color:'#7ecb8f',fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,cursor:'pointer'}}>
              ✓ Submit Load Ticket
            </button>
          </div>
        </div>
      </div>
    )}

    {/* ── Widget card ── */}
    <div style={{background:'var(--asphalt-mid)',borderRadius:'8px',border:'1px solid rgba(90,180,245,0.25)',overflow:'hidden',display:'flex',flexDirection:'column'}}>
      {/* Header — toggle */}
      <div onClick={() => setOpen(v => !v)} style={{padding:'10px 12px',borderBottom: open ? '1px solid rgba(90,180,245,0.2)' : 'none',flexShrink:0,cursor:'pointer',userSelect:'none',display:'flex',alignItems:'center',gap:'7px'}}>
        <span style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'14px',letterSpacing:'2px',color:'#5ab4f5'}}>🚛 Daily Haul Assignment</span>
        {loadsLogged > 0 && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'#7ecb8f',background:'rgba(126,203,143,0.1)',border:'1px solid rgba(126,203,143,0.25)',borderRadius:'8px',padding:'1px 6px'}}>{loadsLogged} logged</span>}
        {!hasData && loadsLogged === 0 && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.4)',background:'rgba(155,148,136,0.08)',border:'1px solid rgba(155,148,136,0.15)',borderRadius:'8px',padding:'1px 6px'}}>Not set</span>}
        <span style={{marginLeft:'auto',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'rgba(155,148,136,0.4)'}}>{open ? '▲' : '▾'}</span>
      </div>

      {open && (
        <div style={{padding:'10px 12px'}}>
          {editing ? (
            /* ── Edit assignment form ── */
            <div>
              {FIELDS.map(f => (
                <div key={f.key} style={{marginBottom:'7px'}}>
                  <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.6)',letterSpacing:'1px',textTransform:'uppercase',marginBottom:'3px'}}>{f.label}</div>
                  <input type={f.key === 'projectedTonnage' ? 'number' : 'text'} value={draft[f.key]}
                    onChange={e => setDraft(d => ({...d, [f.key]: e.target.value}))}
                    onClick={e => e.stopPropagation()}
                    placeholder={f.key === 'loadTime' ? 'e.g. 7:00 AM' : f.key === 'projectedTonnage' ? 'tons' : ''}
                    style={INPUT_STYLE} />
                </div>
              ))}
              {draft.projectedTonnage && (
                <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'rgba(155,148,136,0.6)',marginBottom:'10px',background:'rgba(90,180,245,0.05)',border:'1px solid rgba(90,180,245,0.15)',borderRadius:'5px',padding:'5px 8px'}}>
                  Projected loads: <strong style={{color:'#5ab4f5'}}>{Math.round(parseFloat(draft.projectedTonnage) / TONS_PER_LOAD)}</strong> <span style={{opacity:0.5}}>@ {TONS_PER_LOAD}t avg</span>
                </div>
              )}
              <div style={{display:'flex',gap:'6px'}}>
                <button onClick={e => { e.stopPropagation(); cancelEdit(); }}
                  style={{flex:1,padding:'5px',background:'none',border:'1px solid var(--asphalt-light)',borderRadius:'5px',color:'var(--concrete-dim)',fontFamily:"'DM Mono',monospace",fontSize:'9px',cursor:'pointer'}}>Cancel</button>
                <button onClick={e => { e.stopPropagation(); saveEdit(); }}
                  style={{flex:2,padding:'5px',background:'rgba(90,180,245,0.12)',border:'1px solid rgba(90,180,245,0.4)',borderRadius:'5px',color:'#5ab4f5',fontFamily:"'DM Mono',monospace",fontSize:'9px',fontWeight:700,cursor:'pointer'}}>💾 Save Assignment</button>
              </div>
            </div>
          ) : (
            /* ── View ── */
            <div>
              {hasData && (
                <div style={{display:'flex',flexDirection:'column',gap:'5px',marginBottom:'10px'}}>
                  {FIELDS.map(f => saved[f.key] ? (
                    <div key={f.key} style={{display:'flex',alignItems:'baseline',gap:'6px'}}>
                      <span style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.5)',letterSpacing:'1px',textTransform:'uppercase',minWidth:'90px',flexShrink:0}}>{f.label}</span>
                      <span style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'var(--white)',flex:1}}>{saved[f.key]}{f.key==='projectedTonnage'?' t':''}</span>
                    </div>
                  ) : null)}

                  {/* Projected loads + add button */}
                  {projLoads !== null && (
                    <div style={{marginTop:'6px',background:'rgba(90,180,245,0.08)',border:'1px solid rgba(90,180,245,0.22)',borderRadius:'6px',padding:'7px 10px',display:'flex',alignItems:'center',justifyContent:'space-between',gap:'8px'}}>
                      <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'rgba(155,148,136,0.6)',textTransform:'uppercase',letterSpacing:'1px'}}>Projected Loads</span>
                      <div style={{display:'flex',alignItems:'center',gap:'6px'}}>
                        <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.4)'}}>{loadsLogged}/{projLoads}</span>
                        <span style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'22px',letterSpacing:'2px',color:'#5ab4f5'}}>{projLoads}</span>
                      </div>
                      <button onClick={e => { e.stopPropagation(); openTicketForm(); }}
                        title="Log a load ticket"
                        style={{width:'30px',height:'30px',borderRadius:'50%',background:'rgba(126,203,143,0.18)',border:'2px solid rgba(126,203,143,0.55)',color:'#7ecb8f',fontSize:'18px',lineHeight:1,cursor:'pointer',display:'flex',alignItems:'center',justifyContent:'center',flexShrink:0,fontWeight:700}}>
                        +
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Logged tickets */}
              {tickets.length > 0 && (
                <div style={{marginBottom:'10px'}}>
                  <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.5)',letterSpacing:'1px',textTransform:'uppercase',marginBottom:'5px'}}>Today's Load Log</div>
                  <div style={{display:'flex',flexDirection:'column',gap:'5px'}}>
                    {tickets.map((t, i) => (
                      <div key={t.id} style={{background:'rgba(126,203,143,0.05)',border:'1px solid rgba(126,203,143,0.18)',borderRadius:'6px',padding:'7px 9px',display:'flex',alignItems:'center',gap:'8px'}}>
                        <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'16px',color:'#7ecb8f',lineHeight:1,flexShrink:0}}>#{t.loadNum}</div>
                        <div style={{flex:1,minWidth:0}}>
                          <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--white)',display:'flex',gap:'8px',flexWrap:'wrap'}}>
                            {t.timeLoaded && <span>⏱ {t.timeLoaded}</span>}
                            {t.actualTonnage && <span>⚖ {t.actualTonnage}t</span>}
                            {t.mixType && <span style={{color:'rgba(155,148,136,0.7)',overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap',maxWidth:'120px'}}>{t.mixType}</span>}
                          </div>
                          {t.ticketNum && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.5)',marginTop:'2px'}}>Ticket #{t.ticketNum}{t.truckNum ? ' · Truck '+t.truckNum : ''}</div>}
                        </div>
                        {t.slipPhoto && (
                          <img src={t.slipPhoto} onClick={() => setViewSlip(t.slipPhoto)}
                            style={{width:'38px',height:'38px',objectFit:'cover',borderRadius:'4px',border:'1px solid rgba(126,203,143,0.25)',cursor:'zoom-in',flexShrink:0}} />
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {!hasData && (
                <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'rgba(155,148,136,0.4)',textAlign:'center',padding:'12px 0'}}>No haul assignment set for today.</div>
              )}

              <button onClick={e => { e.stopPropagation(); startEdit(); }}
                style={{width:'100%',padding:'5px 0',background:'rgba(245,197,24,0.08)',border:'1px solid rgba(245,197,24,0.3)',borderRadius:'5px',color:'var(--stripe)',fontFamily:"'DM Mono',monospace",fontSize:'9px',fontWeight:700,cursor:'pointer'}}>
                ✏️ {hasData ? 'Edit Assignment' : 'Set Assignment'}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
    </>
  );
}

// ─── FLEET WIDGET (dashboard sidebar — status + notes editing) ───────────────

function FleetWidget({ onFleetChange, defaultOpen = false }) {
  const [items,        setItems]        = React.useState(() => { try { return JSON.parse(localStorage.getItem('dmc_fleet')||'[]').filter(e=>e.active!==false); } catch(e){return [];} });
  const [search,       setSearch]       = React.useState('');
  const [expanded,     setExpanded]     = React.useState(null);
  const [noteVal,      setNoteVal]      = React.useState('');
  const [saving,       setSaving]       = React.useState(null);
  const [open,         setOpen]         = React.useState(defaultOpen);
  const [statusFilter, setStatusFilter] = React.useState('all');  // all | operational | limping | maintenance | down
  const [groupBy,      setGroupBy]      = React.useState('none'); // none | location | category | status
  const [sortBy,       setSortBy]       = React.useState('name'); // name | status | location

  const TYPE_ICONS = { paver:'🛣️', roller:'🛞', milling:'⛏️', excavator:'🦾', loader:'🔄',
    skid_steer:'🟡', compactor:'⚙️', dump_truck:'🚚', lowbed:'🚛', tack_truck:'🛢️', tack_wagon:'🛢️',
    rubber_machine:'🟠', water_truck:'💧', mtv:'🔁', grader:'🏗️', generator:'⚡', trailer:'🔗', other:'📦' };

  const statusInfo = (s) => {
    if (s === 'down')        return { label:'DOWN',        color:'#d94f3d', bg:'rgba(217,79,61,0.14)'   };
    if (s === 'limping')     return { label:'LIMPING',     color:'#e8813a', bg:'rgba(232,129,58,0.14)'  };
    if (s === 'maintenance') return { label:'MAINT.',      color:'#a05af0', bg:'rgba(160,90,240,0.14)'  };
    return                          { label:'OPERATIONAL', color:'#7ecb8f', bg:'rgba(61,158,106,0.12)'  };
  };

  const saveItem = (id, patch) => {
    setSaving(id);
    try {
      const all = JSON.parse(localStorage.getItem('dmc_fleet')||'[]');
      const idx = all.findIndex(e => e.id === id);
      if (idx !== -1) {
        all[idx] = { ...all[idx], ...patch };
        localStorage.setItem('dmc_fleet', JSON.stringify(all));
        const active = all.filter(e => e.active !== false);
        setItems(active);
        if (onFleetChange) onFleetChange(active);
      }
    } catch(e) {}
    setTimeout(() => setSaving(null), 600);
  };

  const STATUS_OPTS = [
    { value: 'operational', label: 'Operational', color: '#7ecb8f' },
    { value: 'limping',     label: 'Limping',     color: '#e8813a' },
    { value: 'maintenance', label: 'Maintenance', color: '#a05af0' },
    { value: 'down',        label: 'Down',        color: '#d94f3d' },
  ];

  const downCount  = items.filter(e => e.status === 'down').length;
  const limpCount  = items.filter(e => e.status === 'limping').length;
  const maintCount = items.filter(e => e.status === 'maintenance').length;

  const STATUS_ORDER = { down:0, limping:1, maintenance:2, operational:3 };
  const q = search.trim().toLowerCase();
  let filtered = items;
  if (statusFilter !== 'all') {
    filtered = statusFilter === 'operational'
      ? filtered.filter(e => !['down','limping','maintenance'].includes(e.status))
      : filtered.filter(e => e.status === statusFilter);
  }
  if (q) filtered = filtered.filter(e =>
    (e.name||'').toLowerCase().includes(q) ||
    (e.id||'').toLowerCase().includes(q) ||
    (e.assignedJobName||'').toLowerCase().includes(q) ||
    (e.category||'').toLowerCase().includes(q)
  );
  filtered = [...filtered].sort((a,b) => {
    if (sortBy === 'status')   return (STATUS_ORDER[a.status||'operational']||3) - (STATUS_ORDER[b.status||'operational']||3);
    if (sortBy === 'location') return (a.assignedJobName||'zzz').localeCompare(b.assignedJobName||'zzz');
    return (a.name||a.id||'').localeCompare(b.name||b.id||'');
  });

  // Group the sorted list
  let groupedEntries = null;
  if (groupBy !== 'none') {
    const map = {};
    filtered.forEach(eq => {
      let g;
      if (groupBy === 'location') g = eq.assignedJobName ? '📍 '+eq.assignedJobName : '🏭 At Shop / Yard';
      else if (groupBy === 'category') g = eq.category ? eq.category.toUpperCase() : 'UNCATEGORIZED';
      else g = statusInfo(eq.status).label;
      if (!map[g]) map[g] = [];
      map[g].push(eq);
    });
    groupedEntries = Object.entries(map);
  }

  return (
    <div style={{background:'var(--asphalt-mid)',borderRadius:'8px',border:'1px solid var(--asphalt-light)',overflow:'hidden',display:'flex',flexDirection:'column',maxHeight: open ? 'calc(100vh - 180px)' : 'auto'}}>
      {/* Header — always visible, click to toggle */}
      <div onClick={() => setOpen(v => !v)} style={{padding:'10px 12px',borderBottom: open ? '1px solid var(--asphalt-light)' : 'none',flexShrink:0,cursor:'pointer',userSelect:'none'}}>
        <div style={{display:'flex',alignItems:'center',gap:'7px',flexWrap:'wrap'}}>
          <span style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'14px',letterSpacing:'2px',color:'var(--stripe)'}}>🔧 Fleet Status</span>
          <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'#7ecb8f',background:'rgba(126,203,143,0.1)',border:'1px solid rgba(126,203,143,0.25)',borderRadius:'8px',padding:'1px 6px'}}>{items.length} units</span>
          {downCount > 0  && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'#d94f3d',background:'rgba(217,79,61,0.1)',border:'1px solid rgba(217,79,61,0.25)',borderRadius:'8px',padding:'1px 6px'}}>{downCount} DOWN</span>}
          {limpCount > 0  && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'#e8813a',background:'rgba(232,129,58,0.1)',border:'1px solid rgba(232,129,58,0.25)',borderRadius:'8px',padding:'1px 6px'}}>{limpCount} LIMPING</span>}
          {maintCount > 0 && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'#a05af0',background:'rgba(160,90,240,0.1)',border:'1px solid rgba(160,90,240,0.25)',borderRadius:'8px',padding:'1px 6px'}}>{maintCount} MAINT.</span>}
          <span style={{marginLeft:'auto',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'rgba(155,148,136,0.4)'}}>{open ? '▲' : '▾'}</span>
        </div>
      </div>

      {open && <>
        {/* Toolbar */}
        <div style={{padding:'7px 12px',borderBottom:'1px solid var(--asphalt-light)',flexShrink:0,display:'flex',flexDirection:'column',gap:'6px'}} onClick={e=>e.stopPropagation()}>
          {/* Search */}
          <input type="text" placeholder="Search equipment…"
            value={search} onChange={e => setSearch(e.target.value)}
            style={{width:'100%',boxSizing:'border-box',background:'var(--asphalt)',border:'1px solid var(--asphalt-light)',borderRadius:'5px',
              color:'var(--white)',fontFamily:"'DM Mono',monospace",fontSize:'10px',padding:'5px 8px',outline:'none'}} />

          {/* Status filter pills */}
          <div style={{display:'flex',gap:'3px',flexWrap:'wrap'}}>
            {[
              { k:'all',          label:'All',     color:'var(--concrete-dim)', active:'var(--stripe)',    bg:'rgba(245,197,24,0.1)',    border:'rgba(245,197,24,0.4)'    },
              { k:'operational',  label:'OK',      color:'var(--concrete-dim)', active:'#7ecb8f',          bg:'rgba(126,203,143,0.1)',   border:'rgba(126,203,143,0.4)'   },
              { k:'limping',      label:'Limping', color:'var(--concrete-dim)', active:'#e8813a',          bg:'rgba(232,129,58,0.1)',    border:'rgba(232,129,58,0.4)'    },
              { k:'maintenance',  label:'Maint.',  color:'var(--concrete-dim)', active:'#a05af0',          bg:'rgba(160,90,240,0.1)',    border:'rgba(160,90,240,0.4)'    },
              { k:'down',         label:'Down',    color:'var(--concrete-dim)', active:'#d94f3d',          bg:'rgba(217,79,61,0.1)',     border:'rgba(217,79,61,0.4)'     },
            ].map(p => (
              <button key={p.k} onClick={() => setStatusFilter(p.k)}
                style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',fontWeight:700,padding:'2px 8px',borderRadius:'10px',cursor:'pointer',whiteSpace:'nowrap',
                  background: statusFilter===p.k ? p.bg : 'var(--asphalt)',
                  border: '1px solid '+(statusFilter===p.k ? p.border : 'var(--asphalt-light)'),
                  color: statusFilter===p.k ? p.active : p.color}}>
                {p.label}
              </button>
            ))}
          </div>

          {/* Sort + Group row */}
          <div style={{display:'flex',gap:'6px',alignItems:'center'}}>
            <span style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.4)',letterSpacing:'1px',textTransform:'uppercase',flexShrink:0}}>Sort</span>
            {[{k:'name',label:'Name'},{k:'status',label:'Status'},{k:'location',label:'Location'}].map(s => (
              <button key={s.k} onClick={() => setSortBy(s.k)}
                style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'2px 7px',borderRadius:'4px',cursor:'pointer',
                  background: sortBy===s.k ? 'var(--asphalt-light)' : 'var(--asphalt)',
                  border: '1px solid '+(sortBy===s.k ? 'var(--stripe)' : 'var(--asphalt-light)'),
                  color: sortBy===s.k ? 'var(--stripe)' : 'var(--concrete-dim)',fontWeight: sortBy===s.k ? 700 : 400}}>
                {s.label}
              </button>
            ))}
            <span style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.4)',letterSpacing:'1px',textTransform:'uppercase',flexShrink:0,marginLeft:'4px'}}>Group</span>
            {[{k:'none',label:'None'},{k:'location',label:'Job'},{k:'category',label:'Type'},{k:'status',label:'Status'}].map(g => (
              <button key={g.k} onClick={() => setGroupBy(g.k)}
                style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'2px 7px',borderRadius:'4px',cursor:'pointer',
                  background: groupBy===g.k ? 'var(--asphalt-light)' : 'var(--asphalt)',
                  border: '1px solid '+(groupBy===g.k ? 'rgba(90,180,245,0.5)' : 'var(--asphalt-light)'),
                  color: groupBy===g.k ? '#5ab4f5' : 'var(--concrete-dim)',fontWeight: groupBy===g.k ? 700 : 400}}>
                {g.label}
              </button>
            ))}
          </div>
        </div>

        {/* List */}
        {(() => {
          const EqRow = ({ eq }) => {
            const st = statusInfo(eq.status);
            const isOpen = expanded === eq.id;
            return (
              <div style={{borderBottom:'1px solid var(--asphalt-light)'}}>
                <div onClick={() => { if (isOpen) setExpanded(null); else { setExpanded(eq.id); setNoteVal(eq.notes||''); } }}
                  style={{display:'flex',alignItems:'center',gap:'8px',padding:'8px 12px',cursor:'pointer',
                    background: isOpen ? 'rgba(245,197,24,0.04)' : 'transparent',transition:'background 0.12s'}}>
                  <span style={{fontSize:'14px',flexShrink:0}}>{TYPE_ICONS[eq.type]||'📦'}</span>
                  <div style={{flex:1,minWidth:0}}>
                    <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,color:'var(--white)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{eq.name||eq.id}</div>
                    {eq.assignedJobName && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'#7ecb8f',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>📍 {eq.assignedJobName}</div>}
                    {eq.notes && !isOpen && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.5)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{eq.notes}</div>}
                  </div>
                  <span style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',fontWeight:700,padding:'2px 6px',borderRadius:'8px',
                    background:st.bg,color:st.color,border:'1px solid '+st.color+'44',flexShrink:0,whiteSpace:'nowrap'}}>{st.label}</span>
                  <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'rgba(155,148,136,0.4)',flexShrink:0}}>{isOpen?'▲':'▾'}</span>
                </div>
                {isOpen && (
                  <div style={{padding:'8px 12px 12px',background:'rgba(245,197,24,0.03)',borderTop:'1px solid rgba(245,197,24,0.08)'}}>
                    <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.6)',letterSpacing:'1px',textTransform:'uppercase',marginBottom:'5px'}}>Status</div>
                    <div style={{display:'flex',gap:'4px',flexWrap:'wrap',marginBottom:'10px'}}>
                      {STATUS_OPTS.map(opt => {
                        const active = (eq.status||'operational') === opt.value;
                        return (
                          <button key={opt.value} onClick={e => { e.stopPropagation(); saveItem(eq.id, {status:opt.value}); }}
                            style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',fontWeight:700,padding:'3px 9px',borderRadius:'10px',cursor:'pointer',
                              background:active?opt.color+'22':'var(--asphalt)',border:'1px solid '+(active?opt.color:'var(--asphalt-light)'),
                              color:active?opt.color:'var(--concrete-dim)',transition:'all 0.12s'}}>
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                    <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.6)',letterSpacing:'1px',textTransform:'uppercase',marginBottom:'5px'}}>Notes</div>
                    <textarea value={noteVal} onChange={e => setNoteVal(e.target.value)} onClick={e=>e.stopPropagation()}
                      placeholder="Add a note about this unit…" rows={2}
                      style={{width:'100%',boxSizing:'border-box',background:'var(--asphalt)',border:'1px solid var(--asphalt-light)',borderRadius:'5px',
                        color:'var(--white)',fontFamily:"'DM Mono',monospace",fontSize:'10px',padding:'6px 8px',resize:'vertical',outline:'none',lineHeight:'1.4'}} />
                    <button onClick={e => { e.stopPropagation(); saveItem(eq.id, {notes:noteVal}); }}
                      style={{marginTop:'6px',width:'100%',padding:'5px 0',background:'rgba(245,197,24,0.1)',border:'1px solid rgba(245,197,24,0.35)',
                        borderRadius:'5px',color:'var(--stripe)',fontFamily:"'DM Mono',monospace",fontSize:'9px',fontWeight:700,cursor:'pointer',opacity:saving===eq.id?0.6:1}}>
                      {saving===eq.id ? '✓ Saved' : '💾 Save Note'}
                    </button>
                  </div>
                )}
              </div>
            );
          };

          if (filtered.length === 0) return (
            <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'rgba(155,148,136,0.4)',textAlign:'center',padding:'24px 0'}}>
              {items.length === 0 ? 'No fleet data — add equipment in the main app.' : 'No matches.'}
            </div>
          );

          if (groupedEntries) return (
            <div style={{overflowY:'auto',flex:1}}>
              {groupedEntries.map(([label, eqs]) => (
                <div key={label}>
                  <div style={{padding:'5px 12px 3px',background:'rgba(255,255,255,0.03)',borderBottom:'1px solid var(--asphalt-light)',
                    fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.5)',letterSpacing:'1px',textTransform:'uppercase',display:'flex',justifyContent:'space-between'}}>
                    <span>{label}</span><span style={{color:'rgba(155,148,136,0.3)'}}>{eqs.length}</span>
                  </div>
                  {eqs.map(eq => <EqRow key={eq.id} eq={eq} />)}
                </div>
              ))}
            </div>
          );

          return <div style={{overflowY:'auto',flex:1}}>{filtered.map(eq => <EqRow key={eq.id} eq={eq} />)}</div>;
        })()}
      </>}
    </div>
  );
}

// ─── FLEET TAB ────────────────────────────────────────────────────────────────

function FleetTab({ gpsDevices, getDeviceName, getDeviceAddress, getDeviceStatus }) {
  const [statusFilter, setStatusFilter] = React.useState('all');
  const [groupBy,      setGroupBy]      = React.useState('location');
  const [search,       setSearch]       = React.useState('');

  const fleet = React.useMemo(() => {
    try { return JSON.parse(localStorage.getItem('dmc_fleet') || '[]').filter(e => e.active !== false); }
    catch(e) { return []; }
  }, []);

  const TYPE_ICONS = { paver:'🛣️', roller:'🛞', milling:'⛏️', excavator:'🦾', loader:'🔄',
    skid_steer:'🟡', compactor:'⚙️', dump_truck:'🚚', lowbed:'🚛', tack_truck:'🛢️', tack_wagon:'🛢️', rubber_machine:'🟠',
    water_truck:'💧', mtv:'🔁', grader:'🏗️', generator:'⚡', trailer:'🔗', other:'📦' };

  const statusInfo = (s) => {
    if (s === 'down')        return { label:'DOWN',        color:'#d94f3d', bg:'rgba(217,79,61,0.12)'   };
    if (s === 'limping')     return { label:'LIMPING',     color:'#e8813a', bg:'rgba(232,129,58,0.12)'  };
    if (s === 'maintenance') return { label:'MAINT.',      color:'#a05af0', bg:'rgba(160,90,240,0.12)'  };
    return                          { label:'OPERATIONAL', color:'#7ecb8f', bg:'rgba(61,158,106,0.10)'  };
  };

  const downCount  = fleet.filter(e => e.status === 'down').length;
  const limpCount  = fleet.filter(e => e.status === 'limping').length;
  const maintCount = fleet.filter(e => e.status === 'maintenance').length;
  const okCount    = fleet.filter(e => !e.status || !['down','limping','maintenance'].includes(e.status)).length;

  let filtered = statusFilter === 'all' ? fleet
    : statusFilter === 'operational' ? fleet.filter(e => !e.status || !['down','limping','maintenance'].includes(e.status))
    : fleet.filter(e => e.status === statusFilter);
  if (search.trim()) {
    const q = search.toLowerCase();
    filtered = filtered.filter(e =>
      (e.name||'').toLowerCase().includes(q) || (e.id||'').toLowerCase().includes(q) ||
      (e.assignedJobName||'').toLowerCase().includes(q) || (e.category||'').toLowerCase().includes(q));
  }

  const grouped = {};
  filtered.forEach(eq => {
    let g;
    if (groupBy === 'location')  g = eq.assignedJobName ? '📍 ' + eq.assignedJobName : '🏭 AT SHOP / YARD';
    else if (groupBy === 'category') g = eq.category ? eq.category.toUpperCase() : 'UNCATEGORIZED';
    else g = statusInfo(eq.status).label;
    if (!grouped[g]) grouped[g] = [];
    grouped[g].push(eq);
  });

  // Match a fleet unit to a GPS device by name
  const getGpsMatch = (eq) => {
    if (!gpsDevices || !gpsDevices.length) return null;
    const n = (eq.name || '').toLowerCase();
    return gpsDevices.find(d => {
      const dn = getDeviceName(d).toLowerCase();
      return dn === n || dn.includes(n) || n.includes(dn.split(' ')[0]);
    }) || null;
  };

  const Pill = ({ k, label, count, dot, activeColor, activeBg }) => (
    <button onClick={() => setStatusFilter(k)} style={{display:'inline-flex',alignItems:'center',gap:'5px',
      padding:'4px 11px',borderRadius:'20px',
      border:'1px solid '+(statusFilter===k ? activeColor : 'var(--asphalt-light)'),
      background:statusFilter===k ? activeBg : 'var(--asphalt)',
      color:statusFilter===k ? activeColor : 'var(--concrete-dim)',
      fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,cursor:'pointer',whiteSpace:'nowrap'}}>
      {dot && <span style={{width:'7px',height:'7px',borderRadius:'50%',background:dot,flexShrink:0}}></span>}
      {label}{count != null ? ` (${count})` : ''}
    </button>
  );

  const GbBtn = ({ k, label }) => (
    <button onClick={() => setGroupBy(k)} style={{flex:1,background:groupBy===k?'var(--asphalt-light)':'none',
      border:'none',borderRadius:'var(--radius)',padding:'4px 10px',cursor:'pointer',fontWeight:groupBy===k?700:400,
      color:groupBy===k?'var(--concrete)':'var(--concrete-dim)',fontFamily:"'DM Mono',monospace",fontSize:'9px'}}>
      {label}
    </button>
  );

  const EquipCard = ({ eq }) => {
    const st  = statusInfo(eq.status);
    const gps = getGpsMatch(eq);
    const addr = gps ? getDeviceAddress(gps) : null;
    const gpsSt = gps ? getDeviceStatus(gps) : null;
    const [hovered, setHovered] = React.useState(false);

    const handleClick = () => {
      try {
        if (window.parent && window.parent.openEquipmentDetail) {
          window.parent.openEquipmentDetail(eq.id);
        }
      } catch(e) {}
    };

    return (
      <div
        onClick={handleClick}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        style={{background: hovered ? 'var(--asphalt-light)' : 'var(--asphalt)',
          border:'1px solid '+(hovered ? 'var(--stripe)' : 'var(--asphalt-light)'),
          borderRadius:'var(--radius)',padding:'10px 12px',display:'flex',alignItems:'flex-start',gap:'10px',
          cursor:'pointer',transition:'background 0.15s,border-color 0.15s',
          boxShadow: hovered ? '0 0 0 1px rgba(245,197,24,0.25)' : 'none'}}>
        <div style={{fontSize:'20px',flexShrink:0,marginTop:'2px'}}>{TYPE_ICONS[eq.type] || '📦'}</div>
        <div style={{flex:1,minWidth:0}}>
          <div style={{display:'flex',alignItems:'center',gap:'6px',marginBottom:'4px',flexWrap:'wrap'}}>
            <span style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'14px',letterSpacing:'1px',color:'var(--white)'}}>{eq.name || eq.id}</span>
            {eq.id && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'var(--stripe)',background:'rgba(245,197,24,0.08)',border:'1px solid rgba(245,197,24,0.2)',borderRadius:'4px',padding:'1px 6px'}}>{eq.id}</span>}
            <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',fontWeight:700,padding:'2px 7px',borderRadius:'10px',background:st.bg,color:st.color,border:'1px solid '+st.color+'44'}}>{st.label}</span>
          </div>
          {eq.assignedJobName && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#7ecb8f',marginBottom:'2px'}}>📍 {eq.assignedJobName}</div>}
          {addr && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'var(--concrete-dim)',marginBottom:'2px',overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>
            {gpsSt && gpsSt.label.startsWith('Moving') ? '🔵' : '🅿️'} {addr}
          </div>}
          {eq.notes && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.5)',overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{eq.notes}</div>}
          <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'var(--stripe)',marginTop:'4px',opacity: hovered ? 1 : 0,transition:'opacity 0.15s'}}>
            TAP TO OPEN DETAIL →
          </div>
        </div>
      </div>
    );
  };

  return (
    <div style={{display:'flex',flexDirection:'column',height:'calc(100vh - 120px)',background:'var(--asphalt-mid)'}}>
      {/* Header */}
      <div style={{flexShrink:0,padding:'14px 22px',borderBottom:'2px solid var(--asphalt-light)',background:'var(--asphalt-mid)'}}>
        <div style={{display:'flex',alignItems:'center',gap:'12px',marginBottom:'10px',flexWrap:'wrap'}}>
          <span style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'22px',letterSpacing:'2px',color:'var(--stripe)'}}>🔧 Equipment Fleet</span>
          <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#7ecb8f',background:'rgba(126,203,143,0.1)',border:'1px solid rgba(126,203,143,0.3)',borderRadius:'10px',padding:'2px 8px'}}>{fleet.length} units</span>
          <div style={{flex:1}}></div>
          <input type="text" placeholder="Search..." value={search} onChange={e => setSearch(e.target.value)}
            style={{fontSize:'11px',padding:'5px 10px',width:'140px',background:'var(--asphalt)',border:'1px solid var(--asphalt-light)',borderRadius:'var(--radius)',color:'var(--white)',fontFamily:"'DM Mono',monospace",outline:'none'}} />
          <div style={{display:'flex',gap:'2px',background:'var(--asphalt)',border:'1px solid var(--asphalt-light)',borderRadius:'var(--radius)',padding:'2px'}}>
            <GbBtn k="location" label="By Location" />
            <GbBtn k="category" label="By Category" />
            <GbBtn k="status"   label="By Status"   />
          </div>
        </div>
        <div style={{display:'flex',flexWrap:'wrap',gap:'6px'}}>
          <Pill k="all"         label="All"         count={fleet.length} dot=""       activeColor="var(--concrete)"  activeBg="var(--asphalt-light)"        />
          <Pill k="down"        label="Down"        count={downCount}    dot="#d94f3d" activeColor="var(--red)"       activeBg="rgba(217,79,61,0.15)"        />
          <Pill k="limping"     label="Limping"     count={limpCount}    dot="#e8813a" activeColor="var(--orange)"    activeBg="rgba(232,129,58,0.12)"       />
          <Pill k="maintenance" label="Maint."      count={maintCount}   dot="#a05af0" activeColor="#a05af0"          activeBg="rgba(160,90,240,0.12)"       />
          <Pill k="operational" label="Operational" count={okCount}      dot="#3d9e6a" activeColor="#3d9e6a"          activeBg="rgba(61,158,106,0.10)"       />
        </div>
      </div>
      {/* Body */}
      <div style={{flex:1,overflowY:'auto',padding:'18px 22px'}}>
        {fleet.length === 0
          ? <div style={{textAlign:'center',padding:'60px',fontFamily:"'DM Mono',monospace",fontSize:'11px',color:'var(--concrete-dim)'}}>No equipment in fleet yet.</div>
          : Object.entries(grouped).length === 0
            ? <div style={{textAlign:'center',padding:'40px',fontFamily:"'DM Mono',monospace",fontSize:'11px',color:'var(--concrete-dim)'}}>No equipment matches your filter.</div>
            : Object.entries(grouped).map(([groupLabel, items]) => (
              <div key={groupLabel} style={{marginBottom:'24px'}}>
                <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'13px',letterSpacing:'2px',color:'var(--stripe)',marginBottom:'10px',paddingBottom:'6px',borderBottom:'1px solid var(--asphalt-light)'}}>
                  {groupLabel} <span style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'var(--concrete-dim)',letterSpacing:0,fontWeight:400}}>({items.length})</span>
                </div>
                <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(280px,1fr))',gap:'8px'}}>
                  {items.map(eq => <EquipCard key={eq.id || eq.name} eq={eq} />)}
                </div>
              </div>
            ))
        }
      </div>
    </div>
  );
}

// ─── MAIN APP ─────────────────────────────────────────────────────────────────

function App() {
  const [tab, setTab] = useState("Dashboard");

  // ── Connections ──
  const [apiKey, setApiKey] = useState(() => localStorage.getItem('HEIMDALL_API_KEY') || "");
  const [gpsConnected, setGpsConnected] = useState(true);
  const [syncing, setSyncing] = useState(false);
  // Drivers cannot use AI features
  const isDriverUser = (() => {
    try {
      const u = (localStorage.getItem('dmc_u') || '').toLowerCase();
      // Hardcoded list is authoritative — checked first so account data can't override
      const driverList = ['nightmare57','ericsylvia57@gmail.com','blydon','billydon@donmartincorp.com','igiron','igiron@donmartincorp.com','atowing','atowing@andystowing.com','yonton','hyonton@donmartincorp.com','ttengburg','ttengburg@donmartincorp.com','field2','field3','field4','field5'];
      if (driverList.includes(u)) return true;
      // For custom accounts not in the hardcoded list, fall back to account role
      const accounts = JSON.parse(localStorage.getItem('pavescope_accounts') || '[]');
      const acct = accounts.find(a => (a.username||'').toLowerCase()===u||(a.email||'').toLowerCase()===u);
      return acct ? acct.role === 'driver' : false;
    } catch(e) { return false; }
  })();
  // Detect driver type: lowbed vs mix truck
  const _driverTypeInfo = (() => {
    try {
      const u = (localStorage.getItem('dmc_u') || '').toLowerCase();
      // Hardcoded values are authoritative for known usernames — always applied first
      if (['nightmare57','ericsylvia57@gmail.com'].includes(u)) return ['lowbed','mixtruck'];
      if (['blydon','billydon@donmartincorp.com'].includes(u)) return ['lowbed'];
      if (['igiron','igiron@donmartincorp.com'].includes(u)) return ['lowbed','mixtruck'];
      if (['atowing','atowing@andystowing.com'].includes(u)) return ['lowbed','towing'];
      if (['yonton','hyonton@donmartincorp.com','ttengburg','ttengburg@donmartincorp.com','field2','field3','field4','field5'].includes(u)) return ['mixtruck'];
      // For custom/unknown accounts, use account driverTypes if set
      const accounts = JSON.parse(localStorage.getItem('pavescope_accounts') || '[]');
      const acct = accounts.find(a => (a.username||'').toLowerCase()===u||(a.email||'').toLowerCase()===u);
      if (acct && Array.isArray(acct.driverTypes) && acct.driverTypes.length > 0) return acct.driverTypes;
      return [];
    } catch(e) { return []; }
  })();
  const isLowbedDriver   = _driverTypeInfo.includes('lowbed');
  const isMixTruckDriver = _driverTypeInfo.includes('mixtruck');
  const isTowingDriver   = _driverTypeInfo.includes('towing');
  // Desktop users: drivers who get the full admin dashboard view instead of the simplified driver view
  const isDesktopUser = (() => {
    try {
      const u = (localStorage.getItem('dmc_u') || '').toLowerCase();
      return ['nightmare57','ericsylvia57@gmail.com','igiron','igiron@donmartincorp.com','dj','dj@donmartincorp.com','donmartin','donmartin@donmartincorp.com','atow'].includes(u);
    } catch(e) { return false; }
  })();
  const isIgiron = (() => {
    try {
      const u = (localStorage.getItem('dmc_u') || '').toLowerCase();
      return ['igiron','igiron@donmartincorp.com'].includes(u);
    } catch(e) { return false; }
  })();
  // Only dj and don can delete GPS units or take destructive actions
  const isAdminUser = (() => {
    try {
      const u = (localStorage.getItem('dmc_u') || '').toLowerCase();
      return ['dj','dj@donmartincorp.com','donmartin','donmartin@donmartincorp.com'].includes(u);
    } catch(e) { return false; }
  })();
  // Foreman role check for lowbed dispatch listener
  const isForeman = (() => {
    try {
      const u = (localStorage.getItem('dmc_u') || '').toLowerCase();
      const accounts = JSON.parse(localStorage.getItem('pavescope_accounts') || '[]');
      const acct = accounts.find(a => (a.username||'').toLowerCase()===u||(a.email||'').toLowerCase()===u);
      return acct ? acct.role === 'foreman' : false;
    } catch(e) { return false; }
  })();
  const isMechanic = (() => {
    try {
      const u = (localStorage.getItem('dmc_u') || '').toLowerCase();
      const accounts = JSON.parse(localStorage.getItem('pavescope_accounts') || '[]');
      const acct = accounts.find(a => (a.username||'').toLowerCase()===u||(a.email||'').toLowerCase()===u);
      return acct ? acct.role === 'mechanic' : false;
    } catch(e) { return false; }
  })();
  // Core in-house lowbed drivers available for move assignment and claiming
  // Rental accounts are excluded — they are assigned manually when needed
  const CORE_LOWBED_DRIVERS = [
    { label: 'Ingrid Giron', value: 'Ingrid Giron' },
    { label: 'Bill Lydon',   value: 'Bill Lydon'   },
    { label: 'Eric Sylvia',  value: 'Eric Sylvia'  },
  ];
  const isNightmare57 = (() => {
    try {
      const u = (localStorage.getItem('dmc_u') || '').toLowerCase();
      return ['nightmare57','ericsylvia57@gmail.com'].includes(u);
    } catch(e) { return false; }
  })();
  const isATow = (() => {
    try { return (localStorage.getItem('dmc_u') || '').toLowerCase() === 'atow'; } catch(e) { return false; }
  })();
  const [hdMobile, setHdMobile] = useState(() => window.innerWidth < 768);
  useEffect(() => {
    const h = () => setHdMobile(window.innerWidth < 768);
    window.addEventListener('resize', h);
    return () => window.removeEventListener('resize', h);
  }, []);
  const [hdDevicesOpen, setHdDevicesOpen] = useState(false);
  const [hdHaulOpen, setHdHaulOpen] = useState(false);
  const [gpsDevices, setGpsDevices]   = useState([]);
  const [gpsLoading, setGpsLoading]   = useState(true);
  const [gpsHibernated, setGpsHibernated] = useState(false);
  const [hiddenDeviceIds, setHiddenDeviceIds] = useState(() => {
    try { return new Set(JSON.parse(localStorage.getItem('hd_hidden_devices') || '[]')); } catch(e) { return new Set(); }
  });
  const [showHiddenMgr, setShowHiddenMgr] = useState(false);
  const [deviceJobMap, setDeviceJobMap] = useState({}); // device_id → { jobId, jobName, distMiles }
  const [lastRefresh, setLastRefresh] = useState(null);
  const [equipNameMap, setEquipNameMap] = useState(() => {
    try { return JSON.parse(localStorage.getItem('hd_equip_names') || '{}'); } catch(e) { return {}; }
  });
  const [showNameEditor, setShowNameEditor] = useState(false);

  // ── Dispatch (live lowbed plan from main app) ──
  // FIX: always start empty — Firestore is the only source of truth
  localStorage.removeItem('dmc_lowbed_plan');
  const [lowbedPlan, setLowbedPlan] = useState({ status: 'empty', jobs: [] });
  const [selectedJob, setSelectedJob] = useState(null);
  const [dispatches, setDispatches] = useState(autoDispatches);

  // ── Conflict Resolution ────────────────────────────────────────────────────
  const [conflictModal, setConflictModal] = useState(null);
  const [showOverridden, setShowOverridden] = useState(false);
  // conflictModal: { type:'reassignEquip'|'reassignDriver', conflict, options }

  const detectPlanConflicts = (plan) => {
    const base = [...conflicts];
    if (!plan || !plan.jobs) return base;
    const detected = [];
    const allMoves = [];
    plan.jobs.forEach((job, ji) => {
      (job.moves || []).forEach((move, mi) => {
        if (move.overridden) return;
        allMoves.push({ jobName: job.jobName, jobNum: job.jobNum, jobIdx: ji, moveIdx: mi, move, date: job.date });
      });
    });
    // Equipment double-booking
    const eqMap = {};
    allMoves.forEach(entry => {
      (entry.move.equipment || []).forEach(eq => {
        const key = eq.name + '|' + entry.date;
        if (!eqMap[key]) eqMap[key] = [];
        eqMap[key].push(entry);
      });
    });
    Object.entries(eqMap).forEach(([key, entries]) => {
      if (entries.length > 1) {
        const parts = key.split('|');
        const eqName = parts[0]; const date = parts[1];
        detected.push({
          id: 'EQ-' + eqName.replace(/\s/g,'-') + '-' + date,
          severity: 'High', type: 'Equipment Double-Booked',
          desc: eqName + ' is assigned to multiple moves on ' + date + ': ' + entries.map(e => e.jobName + ' (move ' + (e.moveIdx+1) + ')').join(' and ') + '.',
          affectedJob: entries[0].jobName,
          resolution: 'Reassign equipment to a different unit for one of the moves.',
          _planConflict: true,
          _primaryMove: { jobIdx: entries[0].jobIdx, moveIdx: entries[0].moveIdx, date, eqName },
        });
      }
    });
    // Driver double-booking
    const drvMap = {};
    allMoves.forEach(entry => {
      if (!entry.move.assignedDriver) return;
      const key = entry.move.assignedDriver + '|' + entry.date;
      if (!drvMap[key]) drvMap[key] = [];
      drvMap[key].push(entry);
    });
    Object.entries(drvMap).forEach(([key, entries]) => {
      if (entries.length > 1) {
        const parts = key.split('|');
        const driverName = parts[0]; const date = parts[1];
        detected.push({
          id: 'DRV-' + driverName.replace(/\s/g,'-') + '-' + date,
          severity: 'High', type: 'Driver Double-Booked',
          desc: driverName + ' is assigned to multiple moves on ' + date + ': ' + entries.map(e => e.jobName + ' (move ' + (e.moveIdx+1) + ')').join(' and ') + '.',
          affectedJob: entries[0].jobName,
          resolution: 'Reassign one of the moves to a different driver.',
          _planConflict: true,
          _primaryMove: { jobIdx: entries[0].jobIdx, moveIdx: entries[0].moveIdx, date, driverName },
        });
      }
    });
    return [...detected, ...base];
  };

  const [planConflicts, setPlanConflicts] = useState(() => {
    try { return detectPlanConflicts(JSON.parse(localStorage.getItem('dmc_lowbed_plan')||'null')); } catch(e) { return [...conflicts]; }
  });

  const savePlanAndRefresh = (newPlan) => {
    localStorage.setItem('dmc_lowbed_plan', JSON.stringify(newPlan));
    setLowbedPlan(newPlan);
    setPlanConflicts(detectPlanConflicts(newPlan));
    hdFsSet('lowbed_plan', newPlan);
  };

  const deferMove = (conflict) => {
    if (!conflict._planConflict || !lowbedPlan) return;
    const pm = conflict._primaryMove;
    const plan = JSON.parse(JSON.stringify(lowbedPlan));
    const job = plan.jobs[pm.jobIdx];
    if (!job) return;
    const d = new Date(job.date + 'T12:00:00');
    d.setDate(d.getDate() + 1);
    const nextDate = d.toISOString().split('T')[0];
    if (!window.confirm('Move "' + job.jobName + '" to ' + nextDate + '?')) return;
    job.date = nextDate;
    savePlanAndRefresh(plan);
  };

  const overrideConflict = (conflict) => {
    const note = window.prompt('Enter a short override note (required):', '');
    if (note === null) return;
    if (conflict._planConflict && conflict._primaryMove && lowbedPlan) {
      const plan = JSON.parse(JSON.stringify(lowbedPlan));
      const pm = conflict._primaryMove;
      const job = plan.jobs[pm.jobIdx];
      if (job && job.moves[pm.moveIdx]) {
        job.moves[pm.moveIdx].overridden = true;
        job.moves[pm.moveIdx].overrideNote = note || '(no note)';
        savePlanAndRefresh(plan);
      }
    } else {
      localStorage.setItem('conflict_override_' + conflict.id, 'true');
      localStorage.setItem('conflict_override_note_' + conflict.id, note || '(no note)');
      setPlanConflicts(detectPlanConflicts(lowbedPlan));
    }
  };

  const getAvailableEquipment = (conflict) => {
    if (!lowbedPlan || !conflict._primaryMove) return [];
    const pm = conflict._primaryMove;
    const eqType = (() => {
      const job = lowbedPlan.jobs[pm.jobIdx];
      if (!job) return null;
      const move = job.moves[pm.moveIdx];
      const eq = (move.equipment || []).find(e => e.name === pm.eqName);
      return eq ? eq.type : null;
    })();
    if (!eqType) return [];
    const assignedNames = new Set();
    lowbedPlan.jobs.forEach((job, ji) => {
      if (job.date !== pm.date) return;
      (job.moves || []).forEach((move, mi) => {
        if (ji === pm.jobIdx && mi === pm.moveIdx) return;
        (move.equipment || []).forEach(e => assignedNames.add(e.name));
      });
    });
    const candidates = [];
    lowbedPlan.jobs.forEach(job => {
      (job.allEquipment || []).forEach(eq => {
        if (eq.type === eqType && !assignedNames.has(eq.name) && !candidates.find(c => c.name === eq.name))
          candidates.push(eq);
      });
    });
    fleetItems.forEach(item => {
      const t = (item.type || item.category || '').toLowerCase().replace(/\s/g,'_');
      if (t === eqType && !assignedNames.has(item.name) && !candidates.find(c => c.name === item.name))
        candidates.push({ type: eqType, name: item.name });
    });
    return candidates;
  };

  const getAvailableDrivers = (conflict) => {
    if (!lowbedPlan || !conflict._primaryMove) return [];
    const pm = conflict._primaryMove;
    const assignedDrivers = new Set();
    lowbedPlan.jobs.forEach((job, ji) => {
      if (job.date !== pm.date) return;
      (job.moves || []).forEach((move, mi) => {
        if (ji === pm.jobIdx && mi === pm.moveIdx) return;
        if (move.assignedDriver) assignedDrivers.add(move.assignedDriver);
      });
    });
    const allDrivers = new Set(['Mike Harrell','Tony Vasquez','Dale Pruitt','Josh Bennett','Eric Sylvia','Bill Lydon','Ingrid Giron']);
    (lowbedPlan.jobs || []).forEach(job => {
      (job.moves || []).forEach(move => { if (move.assignedDriver) allDrivers.add(move.assignedDriver); });
    });
    return [...allDrivers].filter(d => !assignedDrivers.has(d));
  };

  const reassignEquipment = (conflict, newEq) => {
    if (!lowbedPlan || !conflict._primaryMove) return;
    const pm = conflict._primaryMove;
    const plan = JSON.parse(JSON.stringify(lowbedPlan));
    const move = plan.jobs[pm.jobIdx] && plan.jobs[pm.jobIdx].moves[pm.moveIdx];
    if (!move) return;
    move.equipment = (move.equipment || []).map(e => e.name === pm.eqName ? { ...e, name: newEq.name, type: newEq.type } : e);
    setConflictModal(null);
    savePlanAndRefresh(plan);
  };

  const reassignDriver = (conflict, newDriver) => {
    if (!lowbedPlan || !conflict._primaryMove) return;
    const pm = conflict._primaryMove;
    const plan = JSON.parse(JSON.stringify(lowbedPlan));
    const move = plan.jobs[pm.jobIdx] && plan.jobs[pm.jobIdx].moves[pm.moveIdx];
    if (!move) return;
    move.assignedDriver = newDriver;
    setConflictModal(null);
    savePlanAndRefresh(plan);
  };
  // ── End Conflict Resolution ─────────────────────────────────────────────────

  // ── Real jobs from main app localStorage ──
  const [realJobs] = useState(() => {
    try { return JSON.parse(localStorage.getItem('pavescope_backlog') || '[]'); } catch(e) { return []; }
  });
  const jobList = realJobs.length > 0 ? realJobs : mockJobs.map(j => ({ id: j.id, num: j.id, name: j.name }));

  // ── Schedule data (read from main app localStorage for mix truck drivers) ──
  const [schedData] = useState(() => {
    try { return JSON.parse(localStorage.getItem('pavescope_sched_v2') || '{}'); } catch(e) { return {}; }
  });
  const [schedMonthOffset, setSchedMonthOffset] = useState(0);
  const [cleanoutSet, setCleanoutSet] = useState(() => {
    try { return new Set(JSON.parse(localStorage.getItem('dmc_cleanout_sent') || '[]')); } catch(e) { return new Set(); }
  });
  const sendCleanOut = (jobKey, jobLabel) => {
    const newSet = new Set([...cleanoutSet, jobKey]);
    setCleanoutSet(newSet);
    localStorage.setItem('dmc_cleanout_sent', JSON.stringify([...newSet]));
    const existing = (() => { try { return JSON.parse(localStorage.getItem('dmc_cleanout_jobs')||'[]'); } catch(e){ return []; } })();
    existing.push({ jobKey, jobLabel, timestamp: Date.now(), dismissed: false });
    localStorage.setItem('dmc_cleanout_jobs', JSON.stringify(existing));
  };
  const foremanRoster = (() => {
    try {
      const s = JSON.parse(localStorage.getItem('pavescope_settings') || '{}');
      return Array.isArray(s.foremanRoster) ? s.foremanRoster : (s.foremanRoster ? [s.foremanRoster] : ['Foreman']);
    } catch(e) { return []; }
  })();

  // ── Mix slip state ──
  const [mixSlips, setMixSlips] = useState(() => {
    try { return JSON.parse(localStorage.getItem('hd_mix_slips') || '[]'); } catch(e) { return []; }
  });
  const saveMixSlip = (slip) => {
    const updated = [slip, ...mixSlips];
    setMixSlips(updated);
    localStorage.setItem('hd_mix_slips', JSON.stringify(updated));
    hdFsSet('mix_slips', updated);
  };
  const [mixSlipForm, setMixSlipForm] = useState(null); // { dateKey, slotIdx, job:{name,num,plant,material,contact,operators}, prefill }
  const [mixSlipDraft, setMixSlipDraft] = useState({
    loadTime:'', slipNumber:'', mixType:'', quantity:'', truckNumber:'', notes:''
  });

  // ── Plans tab ──
  const [planFile, setPlanFile] = useState(null);
  const [planJob, setPlanJob] = useState('');
  const [planAnalyzing, setPlanAnalyzing] = useState(false);
  const planFileRef = useRef();
  const [planResults, setPlanResults] = useState(() => {
    try { return JSON.parse(localStorage.getItem('hd_plans') || '[]'); } catch(e) { return []; }
  });

  // ── Field Intel tab ──
  const [intelPhotos, setIntelPhotos] = useState([]);       // in-memory only during session
  const [intelFiMedia, setIntelFiMedia] = useState(() => {  // persisted metadata log
    try { return JSON.parse(localStorage.getItem('hd_fi_media') || '[]'); } catch(e) { return []; }
  });
  const [intelFolderJob, setIntelFolderJob] = useState(null); // which folder is open
  const [geoEnabled, setGeoEnabled] = useState(() => {
    try { return JSON.parse(localStorage.getItem('hd_geo_enabled') ?? 'true'); } catch(e) { return true; }
  });
  const toggleGeo = () => {
    const next = !geoEnabled;
    setGeoEnabled(next);
    localStorage.setItem('hd_geo_enabled', JSON.stringify(next));
    setIntelPhotos([]); // clear queued photos when toggling — avoids mixed-state badges
    if (intelFileRef.current) intelFileRef.current.value = '';
  };
  const [intelJob, setIntelJob] = useState('');
  const [intelPlanIdx, setIntelPlanIdx] = useState('');
  const [intelAnalyzing, setIntelAnalyzing] = useState(false);
  const intelFileRef = useRef();
  const workPhotoFileRef = useRef();
  const [intelResults, setIntelResults] = useState(() => {
    try { return JSON.parse(localStorage.getItem('hd_intel') || '[]'); } catch(e) { return []; }
  });
  // ── Work Photos tab ──
  const [workPhotos, setWorkPhotos] = useState(() => {
    try { return JSON.parse(localStorage.getItem('hd_work_photos') || '[]'); } catch(e) { return []; }
  });
  const [workPhotoFolders, setWorkPhotoFolders] = useState(() => {
    try { return JSON.parse(localStorage.getItem('hd_work_photo_folders') || '[]'); } catch(e) { return []; }
  });
  const [showWorkPhotos, setShowWorkPhotos] = useState(false);
  const [wpNamingQueue, setWpNamingQueue]   = useState([]); // [{id,file,preview,dataUrl}] awaiting name
  const [wpNamingIdx,   setWpNamingIdx]     = useState(0);
  const [wpActiveSub,   setWpActiveSub]     = useState('All');
  const [wpNewFolder,   setWpNewFolder]     = useState('');
  const [wpShowNewFolder, setWpShowNewFolder] = useState(false);
  const [autoReports, setAutoReports] = useState([]);
  const [quickSending, setQuickSending] = useState(false);
  const quickSendRef = useRef();

  // ── Equipment Fleet & Lowbed Move Groups ──────────────────────────────────
  const [fleetItems, setFleetItems] = useState(() => {
    try { return JSON.parse(localStorage.getItem('dmc_fleet') || '[]').filter(e => e.active !== false); } catch(e) { return []; }
  });
  const [lowbedGroups, setLowbedGroups] = useState(() => {
    try { return JSON.parse(localStorage.getItem('dmc_lowbed_groups') || '[]'); } catch(e) { return []; }
  });
  const saveLowbedGroups = (groups) => {
    setLowbedGroups(groups);
    localStorage.setItem('dmc_lowbed_groups', JSON.stringify(groups));
    hdFsSet('lowbed_groups', groups);
  };
  const [pickerDeviceId, setPickerDeviceId] = useState(null);
  const [pickerSearch,   setPickerSearch]   = useState('');
  const [expandedMoves,  setExpandedMoves]  = useState(new Set());
  const [showManualMove, setShowManualMove] = useState(false);
  const [manualMoveMode, setManualMoveMode] = useState(null);
  const [eqPhotos, setEqPhotos] = useState(() => {
    try { return JSON.parse(localStorage.getItem('hd_eq_photos') || '{}'); } catch(e) { return {}; }
  });
  const [chipModal, setChipModal] = useState(null); // { deviceId, chip, editName }
  const chipPhotoRef = useRef();
  const [manualDate,     setManualDate]     = useState(() => new Date().toISOString().split('T')[0]);
  const [manualDriver,   setManualDriver]   = useState('');
  const [manualFrom,     setManualFrom]     = useState('');
  const [manualTo,       setManualTo]       = useState('');
  const [manualToLocked, setManualToLocked] = useState(false);
  const [manualDeadline, setManualDeadline] = useState('');
  const [manualItems,    setManualItems]    = useState([]);
  const [manualEqOpen,   setManualEqOpen]   = useState({});
  const [manualNotes,    setManualNotes]    = useState('');

  // Icons & rules (mirrors main app)
  const EQ_ICONS = {
    paver:'🟧', roller:'🔵', milling:'⚙️', excavator:'🏗️',
    loader:'🚜', skid_steer:'🔧', compactor:'🟤', dump_truck:'🚛',
    lowbed:'🚚', tack_truck:'🛢️', water_truck:'💧', generator:'⚡',
    tow_truck:'🪝', wrecker:'🔩', rollback:'🛻', mecalac:'🦯',
    trailer:'🔗', other:'📦'
  };
  const LOWBED_RULES = {
    paver:      { loadClass:'heavy',   maxPerLoad:1, canPairWith:['roller','skid_steer','mecalac','compactor','generator'] },
    milling:    { loadClass:'monster' },
    excavator:  { loadClass:'monster' },
    mecalac:    { loadClass:'medium',  maxPerLoad:2, canPairWith:['mecalac','roller','skid_steer','paver','compactor','generator','trailer','other'] },
    roller:     { loadClass:'medium',  canPairWith:['roller','skid_steer','compactor','generator','trailer'] },
    loader:     { loadClass:'medium',  canPairWith:['skid_steer','trailer'] },
    skid_steer: { loadClass:'light',   canPairWith:['skid_steer','roller','loader','compactor','generator','trailer'] },
    compactor:  { loadClass:'light',   canPairWith:['compactor','roller','skid_steer','generator','trailer'] },
    generator:  { loadClass:'light',   canPairWith:['generator','skid_steer','compactor','trailer'] },
    trailer:    { loadClass:'light',   canPairWith:['trailer','skid_steer','generator','compactor','roller'] },
    other:      { loadClass:'light',   canPairWith:['other','trailer','generator','skid_steer','roller'] },
    dump_truck: { loadClass:'skip' }, lowbed:{ loadClass:'skip' }, tack_truck:{ loadClass:'skip' }, water_truck:{ loadClass:'skip' },
  };

  const ATOW_RATES = {
    high_flat_trailer:        { label: 'High Flat Trailer',              rate: 160, unit: 'hr',   minHours: 2 },
    tractor_only:             { label: 'Tractor Only',                   rate: 135, unit: 'hr',   minHours: 2 },
    step_deck:                { label: 'Step Deck Trailer',              rate: 160, unit: 'hr',   minHours: 2 },
    landoll_40ton:            { label: '40-Ton Landoll',                 rate: 185, unit: 'hr',   minHours: 2 },
    lowbed_55ton:             { label: '55-Ton Lowbed',                  rate: 185, unit: 'hr',   minHours: 2 },
    stretch_trailer:          { label: 'Stretch Trailer',                rate: 185, unit: 'hr',   minHours: 2 },
    ramp_heavy:               { label: 'Heavy-Duty Ramp Truck (30k)',    rate: 150, unit: 'hr',   minHours: 2 },
    ramp_medium:              { label: 'Medium-Duty Ramp Truck (10k)',   rate: 130, unit: 'hr',   minHours: 2 },
    pilot_car:                { label: 'Pilot Car',                      rate: 100, unit: 'hr',   minHours: 4 },
    rotator_50ton:            { label: '50-Ton Rotator',                 rate: 500, unit: 'hr',   minHours: 2 },
    towing_heavy:             { label: 'Heavy-Duty Towing',              rate: 225, unit: 'hr',   minHours: 2 },
    towing_heavy_driveline:   { label: 'Heavy-Duty Towing + Driveline',  rate: 250, unit: 'hr',   minHours: 2 },
    towing_medium:            { label: 'Medium-Duty Towing',             rate: 175, unit: 'hr',   minHours: 2 },
    towing_medium_driveline:  { label: 'Medium-Duty Towing + Driveline', rate: 200, unit: 'hr',   minHours: 2 },
    light_duty_ramp:          { label: 'Light-Duty Ramp Truck',          rate: 100, unit: 'flat', minHours: 0, mileageRate: 4 },
    roadside:                 { label: 'Roadside Assistance',            rate: 75,  unit: 'flat', minHours: 0 },
  };

  const calcRentalCost = (serviceKey, hours, mileage = 0) => {
    const svc = ATOW_RATES[serviceKey];
    if (!svc) return 0;
    if (svc.unit === 'flat') return svc.rate + (mileage * (svc.mileageRate || 0));
    return Math.max(hours, svc.minHours) * svc.rate;
  };

  const getEquipmentStatus = (eqId, groups) => {
    const activeMoves = groups.filter(m =>
      m.manual &&
      m.status !== 'cancelled' &&
      m.status !== 'cleared' &&
      m.items &&
      m.items.find(i => i.id === eqId)
    );
    if (!activeMoves.length) return { status: 'available', label: 'At Garage', color: '#4a7a4a' };
    const inTransit = activeMoves.find(m => m.status === 'in_progress');
    if (inTransit) return { status: 'in_transit', label: 'In Transit → ' + (inTransit.to || 'Unknown'), color: '#c9a800', moveId: inTransit.id, jobGroupId: inTransit.jobGroupId };
    const pending = activeMoves.find(m => m.status === 'pending' || !m.status);
    if (pending) return { status: 'assigned', label: 'Assigned — pending move', color: '#7ab3f0', moveId: pending.id, jobGroupId: pending.jobGroupId };
    const complete = activeMoves.find(m => m.status === 'complete');
    if (complete) return { status: 'on_site', label: 'On Site at job', color: '#9b6fd6', moveId: complete.id, jobGroupId: complete.jobGroupId };
    return { status: 'available', label: 'At Garage', color: '#4a7a4a' };
  };

  const checkCompat = (newType, existingItems) => {
    if (!existingItems.length) return { ok: true };
    const nr = LOWBED_RULES[newType] || { loadClass:'light', canPairWith:[] };
    // Monster is always solo — blocks everything
    if (nr.loadClass === 'monster') return { ok: false, reason: 'This equipment requires the full lowbed alone — remove existing items first.' };
    if (nr.loadClass === 'skip')    return { ok: false, reason: 'Self-propelled equipment does not go on a lowbed.' };
    for (const item of existingItems) {
      const er = LOWBED_RULES[item.type] || { loadClass:'light', canPairWith:[] };
      // Existing item is monster — nothing can join it
      if (er.loadClass === 'monster') return { ok: false, reason: item.name + ' requires the full lowbed alone — cannot add more.' };
      // Existing item is heavy (paver)
      if (er.loadClass === 'heavy') {
        const paverFriendly = ['roller','skid_steer','mecalac','compactor','generator'];
        if (!paverFriendly.includes(newType)) return { ok: false, reason: 'Cannot add ' + newType + ' to a load with a paver.' };
        continue;
      }
    }
    // New item is heavy (paver)
    if (nr.loadClass === 'heavy') {
      const hasHeavy   = existingItems.some(i => (LOWBED_RULES[i.type]||{}).loadClass === 'heavy');
      const hasMonster = existingItems.some(i => (LOWBED_RULES[i.type]||{}).loadClass === 'monster');
      if (hasHeavy)   return { ok: false, reason: 'Two pavers cannot share a load — start a separate move.' };
      if (hasMonster) return { ok: false, reason: 'Cannot add a paver to this load.' };
      return { ok: true };
    }
    // Standard canPairWith check for non-heavy new items
    for (const item of existingItems) {
      const er = LOWBED_RULES[item.type] || {};
      // Skip canPairWith check if existing item is heavy (paver) — already approved by the paver-friendly path above
      if (er.loadClass === 'heavy') continue;
      if ((nr.canPairWith||[]).length > 0 && !(nr.canPairWith||[]).includes(item.type))
        return { ok: false, reason: nr.loadClass + ' equipment is not compatible with ' + item.type + ' on the same load.' };
    }
    return { ok: true };
  };

  const addToGroup = (deviceId, eqItem) => {
    const groups = JSON.parse(localStorage.getItem('dmc_lowbed_groups') || '[]');
    let grp = groups.find(g => g.deviceId === deviceId);
    if (!grp) { grp = { deviceId, items: [], createdAt: Date.now() }; groups.push(grp); }
    if (grp.items.find(i => i.id === eqItem.id)) return;
    const compat = checkCompat(eqItem.type, grp.items);
    if (!compat.ok) { alert('⚠️ Compatibility: '+compat.reason); return; }
    grp.items.push({ id: eqItem.id, name: eqItem.name, type: eqItem.type });
    saveLowbedGroups(groups);
  };

  const removeFromGroup = (deviceId, eqId) => {
    const groups = JSON.parse(localStorage.getItem('dmc_lowbed_groups') || '[]');
    const grp = groups.find(g => g.deviceId === deviceId);
    if (!grp) return;
    grp.items = grp.items.filter(i => i.id !== eqId);
    saveLowbedGroups(groups);
  };

  const clearGroup = (deviceId) => {
    const groups = JSON.parse(localStorage.getItem('dmc_lowbed_groups') || '[]');
    saveLowbedGroups(groups.filter(g => g.deviceId !== deviceId));
  };

  const saveManualMove = () => {
    if (!manualDriver.trim() || !manualItems.length) { alert('Add a driver name and at least one piece of equipment.'); return; }
    const groups = JSON.parse(localStorage.getItem('dmc_lowbed_groups') || '[]');
    const ts = Date.now();
    const newId = 'mm_' + ts;
    const existingGroupMove = manualMoveMode === 'job'
      ? groups.find(g => g.manual && g.to === manualTo && g.jobGroupId)
      : null;
    const resolvedJobGroupId = existingGroupMove
      ? existingGroupMove.jobGroupId
      : (manualMoveMode === 'job' ? 'job_' + ts : 'single_' + newId);
    const _isRentalSave = /atow|andy/i.test(manualDriver);
    groups.push({ id: newId, jobGroupId: resolvedJobGroupId, manual: true, date: manualDate, driverName: manualDriver, from: manualFrom, to: manualTo, deadline: manualDeadline, notes: manualNotes, items: manualItems, status: 'pending', createdAt: ts, isRental: _isRentalSave, rentalService: null, rentalHours: 2, rentalMileage: 0, estimatedCost: 0, actualHours: null, actualCost: null });
    saveLowbedGroups(groups);
    setManualItems([]); setManualDriver(''); setManualFrom(''); setManualTo(''); setManualDeadline(''); setManualNotes(''); setManualEqOpen({}); setManualToLocked(false); setShowManualMove(false);
  };

  // ── Equipment photo helpers ──
  const saveEqPhoto = (chipId, dataUrl) => {
    const updated = { ...eqPhotos, [chipId]: dataUrl };
    setEqPhotos(updated);
    localStorage.setItem('hd_eq_photos', JSON.stringify(updated));
  };
  const removeEqPhoto = (chipId) => {
    const updated = { ...eqPhotos };
    delete updated[chipId];
    setEqPhotos(updated);
    localStorage.setItem('hd_eq_photos', JSON.stringify(updated));
  };
  const renameChip = (deviceId, chipId, newName) => {
    const groups = JSON.parse(localStorage.getItem('dmc_lowbed_groups') || '[]');
    const grp = groups.find(g => g.deviceId === deviceId);
    if (!grp) return;
    const item = grp.items.find(i => i.id === chipId);
    if (item) item.name = newName;
    saveLowbedGroups(groups);
    setChipModal(m => m ? { ...m, chip: { ...m.chip, name: newName }, editName: newName } : null);
  };

  // ── QR code scan: auto-open equipment window if ?eq=ID in URL ──
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const eqId = params.get('eq');
    if (!eqId) return;
    const fleet = (() => { try { return JSON.parse(localStorage.getItem('dmc_fleet') || '[]'); } catch(e) { return []; } })();
    const rec = fleet.find(e => e.id === eqId);
    if (rec) {
      setChipModal({ deviceId: null, chip: { id: rec.id, name: rec.name, type: rec.type }, editName: rec.name });
    }
  }, []);

  // ── Load auto-captured reports from Firestore on mount ──
  useEffect(() => {
    hdFsGet('fieldIntelAuto').then(data => {
      if (Array.isArray(data)) setAutoReports(data);
    });
  }, []);

  // ── Real-time sync: lowbed chip assignments + equip name map ──────────────
  useEffect(() => {
    // Only enable the listener for admin, lowbed_driver, rental_lowbed_driver, or foreman
    const accounts = (() => { try { return JSON.parse(localStorage.getItem('pavescope_accounts') || '[]'); } catch(e) { return []; } })();
    const u = (localStorage.getItem('dmc_u') || '').toLowerCase();
    const acct = accounts.find(a => (a.username||'').toLowerCase()===u||(a.email||'').toLowerCase()===u);
    const role = acct ? acct.role : null;
    const driverTypes = acct && Array.isArray(acct.driverTypes) ? acct.driverTypes : [];
    const isLowbedDriverRole = role === 'lowbed_driver' || (driverTypes && driverTypes.includes('lowbed'));
    const isRentalLowbedDriverRole = role === 'rental_lowbed_driver' || (driverTypes && driverTypes.includes('rental_lowbed'));
    const isForemanRole = role === 'foreman';
    const isMechanicRole = role === 'mechanic';
    const isAdmin = ['dj','dj@donmartincorp.com','donmartin','donmartin@donmartincorp.com'].includes(u);
    if (!(isAdmin || isLowbedDriverRole || isRentalLowbedDriverRole || isForemanRole || isMechanicRole)) return;

    // Backfill jobGroupId for moves created before the field existed.
    // Groups manual moves by destination (to field); non-manual moves get a solo ID.
    // In-memory only — does not write back to Firestore.
    const backfillJobGroupIds = (moves) => {
      const toGroupMap = {};
      return moves.map(move => {
        if (move.jobGroupId) return move;
        const key = move.to || move.id;
        if (!toGroupMap[key]) {
          toGroupMap[key] = move.manual ? 'job_' + key : 'single_' + move.id;
        }
        return { ...move, jobGroupId: toGroupMap[key] };
      });
    };

    // Load lowbed_groups: merge local + remote, keeping whichever has more total items,
    // then push the winner back to Firestore so all users converge on the same data
    hdFsGet('lowbed_groups').then(remote => {
      const localRaw = (() => { try { return JSON.parse(localStorage.getItem('dmc_lowbed_groups') || '[]'); } catch(e) { return []; }})();
      const remoteArr = Array.isArray(remote) ? remote : [];
      const countItems = arr => arr.reduce((n, g) => n + (g.items ? g.items.length : 0), 0);
      const winner = countItems(remoteArr) >= countItems(localRaw) ? remoteArr : localRaw;
      setLowbedGroups(backfillJobGroupIds(winner));
      localStorage.setItem('dmc_lowbed_groups', JSON.stringify(winner));
      // If local had more data, push it up so other devices get it too
      if (countItems(localRaw) > countItems(remoteArr)) hdFsSet('lowbed_groups', winner);
    });
    hdFsGet('hd_equip_names').then(remote => {
      if (remote && typeof remote === 'object' && !Array.isArray(remote)) {
        setEquipNameMap(remote);
        localStorage.setItem('hd_equip_names', JSON.stringify(remote));
      }
    });
    hdFsGet('hd_hidden_devices').then(remote => {
      if (Array.isArray(remote)) {
        setHiddenDeviceIds(new Set(remote));
        localStorage.setItem('hd_hidden_devices', JSON.stringify(remote));
      }
    });
    // Poll every 3 seconds — track updatedAt to skip no-op re-renders
    let lastLowbedAt = 0;
    let lastNamesAt  = 0;
    let lastHiddenAt = 0;
    const poll = setInterval(async () => {
      try {
        const [lgRes, nmRes, hdRes] = await Promise.all([
          fetch(`${_HD_FS_BASE}/lowbed_groups?key=${_HD_FB_KEY}`),
          fetch(`${_HD_FS_BASE}/hd_equip_names?key=${_HD_FB_KEY}`),
          fetch(`${_HD_FS_BASE}/hd_hidden_devices?key=${_HD_FB_KEY}`)
        ]);
        if (lgRes.ok) {
          const doc = await lgRes.json();
          const at = parseInt(doc.fields?.updatedAt?.integerValue || '0');
          if (at > lastLowbedAt) {
            lastLowbedAt = at;
            const raw = doc.fields?.data?.stringValue;
            if (raw) {
              const groups = JSON.parse(raw);
              setLowbedGroups(backfillJobGroupIds(groups));
              localStorage.setItem('dmc_lowbed_groups', JSON.stringify(groups));
            }
          }
        }
        if (nmRes.ok) {
          const doc = await nmRes.json();
          const at = parseInt(doc.fields?.updatedAt?.integerValue || '0');
          if (at > lastNamesAt) {
            lastNamesAt = at;
            const raw = doc.fields?.data?.stringValue;
            if (raw) {
              const map = JSON.parse(raw);
              setEquipNameMap(map);
              localStorage.setItem('hd_equip_names', JSON.stringify(map));
            }
          }
        }
        if (hdRes.ok) {
          const doc = await hdRes.json();
          const at = parseInt(doc.fields?.updatedAt?.integerValue || '0');
          if (at > lastHiddenAt) {
            lastHiddenAt = at;
            const raw = doc.fields?.data?.stringValue;
            if (raw) {
              const arr = JSON.parse(raw);
              setHiddenDeviceIds(new Set(arr));
              localStorage.setItem('hd_hidden_devices', JSON.stringify(arr));
            }
          }
        }
      } catch(e) { /* network hiccup — next tick will retry */ }
    }, 3000);
    return () => clearInterval(poll);
  }, []);

  // ── Sync fleetItems from dmc_fleet (cross-tab storage events + picker open) ──
  useEffect(() => {
    const readFleet = () => {
      try {
        const items = JSON.parse(localStorage.getItem('dmc_fleet') || '[]').filter(e => e.active !== false);
        setFleetItems(items);
      } catch(e) {}
    };
    // Pick up changes made in the main app tab
    const onStorage = (e) => { if (e.key === 'dmc_fleet') readFleet(); };
    window.addEventListener('storage', onStorage);
    // Also re-read on focus in case storage events were missed
    window.addEventListener('focus', readFleet);
    return () => { window.removeEventListener('storage', onStorage); window.removeEventListener('focus', readFleet); };
  }, []);

  // ── Fetch live GPS devices — poll every 5 minutes ──
  useEffect(() => {
    const loadGPS = () => {
      setGpsLoading(true);
      fetchGPSDevices()
        .then(data => {
          const list = data.result_list || [];
          setGpsDevices(list);
          setGpsConnected(true);
          setGpsHibernated(list.length === 0);
          setLastRefresh(new Date());
          matchDevicesToJobs(list);
          // Cache GPS snapshot so main Equipment tab can read live locations
          cacheGpsSnapshot(list);
        })
        .catch(() => { if (!isDriverUser) setGpsConnected(false); setGpsHibernated(false); })
        .finally(() => setGpsLoading(false));
    };
    loadGPS();
    const interval = setInterval(loadGPS, 5 * 60 * 1000);
    return () => clearInterval(interval);
  }, []);

  // ── Stale detection: true if unit hasn't reported in 24+ hours ──
  const isDeviceStale = (device) => {
    const pt = device.latest_device_point;
    if (!pt || !pt.dt_tracker) return false;
    try { return (Date.now() - new Date(pt.dt_tracker).getTime()) > 86400000; }
    catch(e) { return false; }
  };

  // ── Match live GPS positions to job site coordinates ──
  const matchDevicesToJobs = async (devices) => {
    const jobs = realJobs.length > 0 ? realJobs : [];
    if (!jobs.length || !devices.length) return;
    // Geocode each job address (results cached in localStorage by geocodeAddress)
    const geoCache = [];
    for (const job of jobs) {
      const addr = job.location || job.address || (job.gc && job.name ? `${job.name}` : null);
      if (!addr) continue;
      const coords = await geocodeAddress(addr);
      if (coords) geoCache.push({ coords, job });
    }
    const map = {};
    devices.forEach(dev => {
      const pt = dev.latest_device_point;
      if (!pt || !pt.lat || !pt.lng) return;
      const dLat = parseFloat(pt.lat), dLon = parseFloat(pt.lng);
      let bestJob = null, bestDist = Infinity;
      geoCache.forEach(({ coords, job }) => {
        const dist = haversineMiles(dLat, dLon, coords.lat, coords.lon);
        if (dist < bestDist) { bestDist = dist; bestJob = job; }
      });
      if (bestDist <= 0.5 && bestJob) {
        map[dev.device_id] = {
          jobId: bestJob.id,
          jobNum: bestJob.num || '',
          jobName: bestJob.name || '',
          distMiles: bestDist.toFixed(2)
        };
      }
    });
    setDeviceJobMap(map);
  };

  // ── Extract group label for a device ──
  // Priority: 1) category derived from assigned equipNameMap name
  //           2) OneStepGPS group (if not the default 'Ungrouped Devices')
  //           3) 'Unassigned Devices'
  const getDeviceGroupLabels = (device) => {
    const entry = equipNameMap[device.device_id];
    if (entry && entry.customName) {
      const n = entry.customName.toLowerCase();
      if (n.includes('paver'))                                     return ['Pavers'];
      if (n.includes('roller') || n.includes('compacto'))         return ['Rollers & Compactors'];
      if (n.includes('grader'))                                    return ['Motor Graders'];
      if (n.includes('excavator'))                                 return ['Excavators'];
      if (n.includes('loader') && !n.includes('low'))             return ['Loaders'];
      if (n.includes('skid') || n.includes('steer'))              return ['Skid Steers'];
      if (n.includes('mill') || n.includes('planer') || n.includes('cold')) return ['Milling Machines'];
      if (n.includes('lowbed') || n.includes('trailer') || n.includes('float')) return ['Lowbeds & Trailers'];
      if (n.includes('dump'))                                      return ['Dump Trucks'];
      if (n.includes('water'))                                     return ['Water Trucks'];
      if (n.includes('tack'))                                      return ['Tack Trucks'];
      if (n.includes('generator'))                                 return ['Generators'];
      if (n.includes('truck') || n.includes('pickup'))            return ['Trucks & Vehicles'];
      return ['Assigned Equipment'];
    }
    if (device._groupNames && device._groupNames.length &&
        !device._groupNames.every(g => g === 'Ungrouped Devices')) {
      return device._groupNames;
    }
    return ['Unassigned Devices'];
  };

  const [collapsedGroups, setCollapsedGroups] = React.useState({});
  const toggleGroup = (label) => setCollapsedGroups(prev => ({ ...prev, [label]: !prev[label] }));

  const saveEquipNameMap = (map) => {
    setEquipNameMap(map);
    localStorage.setItem('hd_equip_names', JSON.stringify(map));
    hdFsSet('hd_equip_names', map);
  };

  // Friendly name for a GPS device
  // Hide a GPS unit from the Heimdall view (stored locally)
  const hideDevice = (deviceId, deviceName) => {
    if (!confirm(`Remove "${deviceName}" from Heimdall?\n\nThis unit will be hidden from the portal. You can restore it from the hidden devices list in the Dashboard header.`)) return;
    const updated = new Set([...hiddenDeviceIds, deviceId]);
    setHiddenDeviceIds(updated);
    const arr = [...updated];
    localStorage.setItem('hd_hidden_devices', JSON.stringify(arr));
    hdFsSet('hd_hidden_devices', arr);
  };

  const restoreDevice = (deviceId) => {
    const updated = new Set([...hiddenDeviceIds]);
    updated.delete(deviceId);
    setHiddenDeviceIds(updated);
    const arr = [...updated];
    localStorage.setItem('hd_hidden_devices', JSON.stringify(arr));
    hdFsSet('hd_hidden_devices', arr);
  };

  const getDeviceName = (device) => {
    const m = equipNameMap[device.device_id];
    return m && m.customName ? m.customName : (device.display_name || device.device_id);
  };
  const getDeviceEquipNum = (device) => {
    const m = equipNameMap[device.device_id];
    return m && m.equipNum ? m.equipNum : '';
  };
  const getDeviceStatus = (device) => {
    const pt = device.latest_device_point;
    if (!pt) return { label: 'Unknown', color: 'bg-gray-100 text-gray-500' };
    const spd = parseFloat(pt.speed) || 0;
    if (spd > 2) return { label: `Moving ${Math.round(spd)} mph`, color: 'bg-blue-100 text-blue-700' };
    if (pt.drive_status === 'stop') return { label: 'Stopped', color: 'bg-green-100 text-green-700' };
    return { label: 'Idle', color: 'bg-yellow-100 text-yellow-700' };
  };
  const getDeviceAddress = (device) => {
    const pt = device.latest_device_point;
    if (!pt) return '';
    return pt.formatted_address || (pt.lat && pt.lng ? pt.lat.toFixed(5)+', '+pt.lng.toFixed(5) : '');
  };
  const getDeviceUpdated = (device) => {
    const pt = device.latest_device_point;
    if (!pt || !pt.dt_tracker) return '';
    try {
      const d = new Date(pt.dt_tracker);
      return d.toLocaleString('en-US', {month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
    } catch(e) { return ''; }
  };

  // ── Quick Send: grab photo, read GPS, POST to auto-field-intel ──
  const handleQuickSend = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    setQuickSending(true);
    try {
      let lat = null, lon = null;
      if (geoEnabled) {
        const gps = await getPhotoGPS(file);
        if (gps) { lat = gps.lat; lon = gps.lon; }
      }
      const b64 = await fileToBase64(file);
      const res = await fetch('/.netlify/functions/auto-field-intel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ photo: b64, mimeType: file.type || 'image/jpeg', lat, lon })
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || 'Upload failed');
      const fresh = await hdFsGet('fieldIntelAuto');
      if (Array.isArray(fresh)) setAutoReports(fresh);
      alert(`✅ ${result.jobName || 'Miscellaneous'} · ${result.summary?.slice(0, 120) || 'Analysis complete'}`);
    } catch(err) {
      alert('Error: ' + err.message);
    } finally {
      setQuickSending(false);
      if (quickSendRef.current) quickSendRef.current.value = '';
    }
  };

  // ── Handlers ──

  const handleGPSConnect = () => {
    const key = apiKey.trim();
    if (!key) return;
    localStorage.setItem('HEIMDALL_API_KEY', key);
    setSyncing(true);
    setGpsLoading(true);
    fetchGPSDevices()
      .then(data => {
        const list = data.result_list || [];
        setGpsDevices(list);
        setGpsConnected(true);
        setGpsHibernated(list.length === 0);
        setLastRefresh(new Date());
        matchDevicesToJobs(list);
        cacheGpsSnapshot(list);
      })
      .catch(() => { setGpsConnected(false); setGpsHibernated(false); })
      .finally(() => { setSyncing(false); setGpsLoading(false); });
  };

  const approveDispatch = (id) =>
    setDispatches((d) => d.map((x) => (x.id === id ? { ...x, status: "Approved" } : x)));

  // ── Plan upload + analysis ──

  const handlePlanUpload = (e) => {
    const f = e.target.files[0];
    if (f && f.type === 'application/pdf') setPlanFile(f);
  };

  const analyzePlan = async () => {
    if (!planFile) return;
    setPlanAnalyzing(true);
    try {
      const b64 = await fileToBase64(planFile);
      const job = jobList.find(j => j.id === planJob);
      const jobLabel = job ? `${job.num||job.id} — ${job.name}${job.location?' ('+job.location+')':job.address?' ('+job.address+')':''}` : (planJob || 'Unspecified job');

      const analysis = await callClaude([{
        role: 'user',
        content: [
          {
            type: 'document',
            source: { type: 'base64', media_type: 'application/pdf', data: b64 }
          },
          {
            type: 'text',
            text: `You are analyzing a civil construction plan for a paving and grading contractor. Job: ${jobLabel}.

Extract ALL of the following from this plan. Be precise with every number — these drive material ordering.

TOTAL PAVING AREA
— Total square footage and square yardage of all paving/surface treatment areas

SECTIONS / PHASES
— List each named section, phase, or area with its individual square footage

PAVEMENT DEPTH SPECIFICATION
— Depth per layer in inches (surface course, binder course, base course)
— Call out if multiple depths exist for different sections

MIX TYPES SPECIFIED
— Surface mix designation (e.g. S9.5B, I19B, B25)
— Any RAP or special mix notes

ESTIMATED TONNAGE
— Calculate tons per section using: (sq ft × depth in inches × 110 lbs) ÷ (12 × 2000)
— Show the math for each section
— Provide total estimated tons

QUANTITY TABLES
— Reproduce any existing quantity/takeoff tables from the plan exactly

PROJECT INFO
— Project name, location, owner, engineer if shown on the plan

FLAGS
— Note any areas where measurements are unclear or assumptions were made`
          }
        ]
      }]);

      const result = {
        jobId: planJob || null,
        jobNum: job ? (job.num || job.id) : null,
        jobName: job ? job.name : (planJob || null),
        fileName: planFile.name,
        date: new Date().toLocaleDateString(),
        analysis
      };

      const updated = [result, ...planResults];
      setPlanResults(updated);
      localStorage.setItem('hd_plans', JSON.stringify(updated.slice(0, 30)));
      setPlanFile(null);
      if (planFileRef.current) planFileRef.current.value = '';
    } catch(e) {
      alert('Analysis failed: ' + e.message);
    }
    setPlanAnalyzing(false);
  };

  const deletePlanResult = (i) => {
    const updated = planResults.filter((_, idx) => idx !== i);
    setPlanResults(updated);
    localStorage.setItem('hd_plans', JSON.stringify(updated));
  };

  // ── Field Intel upload + analysis ──

  const handlePhotoUpload = async (e, jobAddress) => {
    const files = Array.from(e.target.files);
    const processed = await Promise.all(files.map(async (f) => {
      const isVideo = f.type.startsWith('video/');
      const preview = await fileToPreviewURL(f);
      const data = isVideo ? null : await fileToBase64(f);
      // Run geo check for images only (skipped when geoEnabled is false)
      const geo = (isVideo || !geoEnabled) ? { noGps: !geoEnabled, onSite: geoEnabled ? null : true } : await checkPhotoLocation(f, jobAddress || null);
      return { name: f.name, type: f.type || 'image/jpeg', data, preview, isVideo, geo };
    }));
    setIntelPhotos(prev => [...prev, ...processed]);
  };

  const saveMediaMetadata = (photos, job) => {
    const newEntries = photos.map(p => ({
      id: 'fimed_' + Date.now().toString(36) + Math.random().toString(36).slice(2,5),
      jobId:   job ? job.id  : null,
      jobNum:  job ? (job.num || job.id) : null,
      jobName: job ? job.name : null,
      fileName: p.name,
      fileType: p.isVideo ? 'video' : 'image',
      date: new Date().toLocaleDateString(),
      thumbUrl: p.isVideo ? null : p.preview  // store preview for images only
    }));
    const updated = [...intelFiMedia, ...newEntries];
    setIntelFiMedia(updated);
    // Store without thumbUrl to avoid LS size limits (keep thumb only in memory)
    const forLS = updated.map(m => ({ ...m, thumbUrl: null }));
    localStorage.setItem('hd_fi_media', JSON.stringify(forLS.slice(-200)));
  };

  const removePhoto = (i) => setIntelPhotos(prev => prev.filter((_, idx) => idx !== i));

  // ── Work Photos helpers ──
  const saveWorkPhotoList = (photos) => {
    setWorkPhotos(photos);
    const forLS = photos.map(p => ({ ...p, dataUrl: null }));
    localStorage.setItem('hd_work_photos', JSON.stringify(forLS.slice(-500)));
  };
  const saveWorkPhotoFolderList = (folders) => {
    setWorkPhotoFolders(folders);
    localStorage.setItem('hd_work_photo_folders', JSON.stringify(folders));
  };
  const handleWorkPhotoSelect = async (e) => {
    const files = Array.from(e.target.files);
    if (!files.length) return;
    const queued = await Promise.all(files.map(async (f) => {
      const preview = await fileToPreviewURL(f);
      const dataUrl = await new Promise(res => {
        const r = new FileReader();
        r.onload = ev => res(ev.target.result);
        r.readAsDataURL(f);
      });
      return { id: 'wp_' + Date.now().toString(36) + Math.random().toString(36).slice(2,4), fileName: f.name, displayName: f.name.replace(/\.[^.]+$/, ''), preview, dataUrl, subFolder: '' };
    }));
    setWpNamingQueue(queued);
    setWpNamingIdx(0);
    if (workPhotoFileRef.current) workPhotoFileRef.current.value = '';
  };
  const commitWpPhoto = (photo) => {
    const updated = [photo, ...workPhotos];
    saveWorkPhotoList(updated);
    const nextIdx = wpNamingIdx + 1;
    if (nextIdx < wpNamingQueue.length) {
      setWpNamingIdx(nextIdx);
    } else {
      setWpNamingQueue([]);
      setWpNamingIdx(0);
    }
  };
  const deleteWorkPhoto = (id) => {
    saveWorkPhotoList(workPhotos.filter(p => p.id !== id));
  };
  const createWorkSubFolder = () => {
    const name = wpNewFolder.trim();
    if (!name || workPhotoFolders.includes(name)) return;
    saveWorkPhotoFolderList([...workPhotoFolders, name]);
    setWpNewFolder('');
    setWpShowNewFolder(false);
  };

  const analyzeIntel = async () => {
    if (!intelPhotos.length) return;
    setIntelAnalyzing(true);
    try {
      const job = jobList.find(j => j.id === intelJob);
      const jobLabel = job ? `${job.num||job.id} — ${job.name}${job.location?' ('+job.location+')':job.address?' ('+job.address+')':''}` : (intelJob || 'Unspecified job');
      // Exclude off-site photos from analysis — only on-site, no-GPS, or unknown
      const analyzablePhotos = intelPhotos.filter(p => !p.isVideo && p.geo?.onSite !== false);
      const offSiteCount = intelPhotos.filter(p => !p.isVideo && p.geo?.onSite === false).length;
      saveMediaMetadata(analyzablePhotos, job);
      const planRef = intelPlanIdx !== '' ? planResults[parseInt(intelPlanIdx)] : null;

      const imageContent = analyzablePhotos.map(p => ({
        type: 'image',
        source: { type: 'base64', media_type: p.type, data: p.data }
      }));

      const textPrompt = `You are analyzing field photos from a paving and grading construction site. These photos were captured using Meta Ray-Ban smart glasses or a jobsite phone camera. Job: ${jobLabel}.
${offSiteCount > 0 ? `Note: ${offSiteCount} photo(s) were excluded because GPS data placed them more than 0.5 miles from this job site.\n` : ''}${planRef ? `\nCivil plan analysis to cross-reference:\n---\n${planRef.analysis}\n---\n` : ''}
From these ${analyzablePhotos.length} photo(s), provide a detailed field intelligence report covering:

SITE CONDITION ASSESSMENT
— Current state of the surface (subbase, existing pavement, graded base, etc.)
— Visible defects, soft spots, or conditions affecting paving sequence

VISIBLE AREA ESTIMATE
— Approximate square footage visible across all photos
— Confidence level in estimate
${planRef ? `— Comparison to plan: do visible conditions match the plan scope? Note any additions or reductions.\n` : ''}
SURFACE AREA REFINEMENT
— Best estimate of total paving area based on site conditions and visible cues
— Any scope changes implied by what you see vs what was designed

MATERIAL QUANTITY ESTIMATE
— Estimated total tonnage needed at standard depths (call out depth assumed)
— Flag any areas that may require additional base material or remediation before paving
${planRef ? `— Adjusted tonnage vs plan estimate: explain any difference\n` : ''}
EQUIPMENT STAGING & ACCESS
— Paver approach direction and mat width recommendations
— Truck queuing space and any pinch points
— Roller pattern considerations based on site layout

PHASING RECOMMENDATION
— Suggested paving sequence (e.g. mainline before turn lanes, high areas first, etc.)
— Any sections that should be paved separately due to logistics or mix spec differences

MIX RECOMMENDATION
— Appropriate surface course mix type based on visible conditions and apparent traffic loading
— Any notes on tack coat, joint treatment, or special areas

Be specific, practical, and flag any uncertainties clearly.`;

      const analysis = await callClaude([{
        role: 'user',
        content: [...imageContent, { type: 'text', text: textPrompt }]
      }]);

      const result = {
        jobId:   intelJob || null,
        jobNum:  job ? (job.num || job.id) : null,
        jobName: job ? job.name : (intelJob || null),
        date: new Date().toLocaleDateString(),
        photoCount: analyzablePhotos.length,
        planRef: planRef ? `${planRef.fileName}` : null,
        analysis
      };

      const updated = [result, ...intelResults];
      setIntelResults(updated);
      localStorage.setItem('hd_intel', JSON.stringify(updated.slice(0, 30)));
      setIntelPhotos([]);
      if (intelFileRef.current) intelFileRef.current.value = '';
    } catch(e) {
      alert('Analysis failed: ' + e.message);
    }
    setIntelAnalyzing(false);
  };

  const deleteIntelResult = (i) => {
    const updated = intelResults.filter((_, idx) => idx !== i);
    setIntelResults(updated);
    localStorage.setItem('hd_intel', JSON.stringify(updated));
  };

  // ── Push to Pricing (postMessage to parent app) ──
  const pushToPricing = (result) => {
    window.parent.postMessage({
      type: 'heimdall_push_pricing',
      analysis: result.analysis,
      jobId: result.jobId,
      jobName: result.jobName
    }, '*');
    // Also switch parent to pricing tab
    window.parent.postMessage({ type: 'heimdall_switch_tab', tab: 'projectPricing' }, '*');
    alert('Estimates sent to Pricing Sheet. Switch to the Project Pricing tab to review.');
  };

  // ── Export helpers ──
  const exportCSV = (rows, filename) => {
    const csv = rows.map((r) => r.join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
  };

  const exportDispatches = () => exportCSV(
    [["Dispatch ID","Job","Equipment","Driver","Truck","From","To","Address","Date","Time","Miles","Permit","Status"],
     ...dispatches.map(d => [d.id,d.jobName,d.eqName,d.driverName,d.truck,d.from,d.to,d.address,d.date,d.time,d.miles,d.permit,d.status])],
    "dispatch_schedule.csv"
  );

  const exportHistory = () => exportCSV(
    [["Date","Equipment","Driver","From","To","Miles","Duration"],
     ...mockMoveHistory.map(m => [m.date,m.eq,m.driver,m.from,m.to,m.miles,m.duration])],
    "move_history.csv"
  );

  const exportConflicts = () => exportCSV(
    [["ID","Severity","Type","Description","Affected Job","Resolution"],
     ...conflicts.map(c => [c.id,c.severity,c.type,`"${c.desc}"`,c.affectedJob,`"${c.resolution}"`])],
    "conflict_report.csv"
  );

  // ── Equipment Name Editor modal ──
  const NameEditorModal = () => {
    if (!showNameEditor) return null;
    const [localMap, setLocalMap] = React.useState(() => JSON.parse(JSON.stringify(equipNameMap)));
    const isMob = window.innerWidth < 600;
    return (
      <div
        onClick={e => { if (e.target === e.currentTarget) setShowNameEditor(false); }}
        style={{position:'fixed',inset:0,zIndex:9000,background:'rgba(0,0,0,0.75)',display:'flex',
          alignItems: isMob ? 'flex-end' : 'center',
          justifyContent:'center',
          padding: isMob ? '0' : '16px'}}>
        <div style={{background:'var(--asphalt-mid)',border:'2px solid var(--stripe)',
          borderRadius: isMob ? '16px 16px 0 0' : 'var(--radius-lg)',
          width: isMob ? '100%' : 'min(520px,100%)',
          maxHeight: isMob ? '90vh' : '80vh',
          display:'flex',flexDirection:'column',boxShadow:'0 20px 60px rgba(0,0,0,0.8)'}}>
          {/* Header */}
          <div style={{padding: isMob ? '14px 16px' : '16px 20px',borderBottom:'1px solid var(--asphalt-light)',display:'flex',alignItems:'center',justifyContent:'space-between',flexShrink:0}}>
            <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize: isMob ? '17px' : '20px',letterSpacing:'3px',color:'var(--stripe)'}}>✏️ Name Equipment</div>
            <button onClick={() => setShowNameEditor(false)}
              style={{background:'none',border:'1px solid var(--asphalt-light)',borderRadius:'var(--radius)',color:'var(--concrete-dim)',fontFamily:"'DM Mono',monospace",
                fontSize:'13px',padding: isMob ? '8px 18px' : '5px 12px',cursor:'pointer',minHeight: isMob ? '44px' : 'auto',touchAction:'manipulation'}}>
              ✕ Close
            </button>
          </div>
          {/* Subtitle */}
          <div style={{padding:'8px 14px',background:'rgba(90,180,245,0.06)',borderBottom:'1px solid var(--asphalt-light)',flexShrink:0}}>
            <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'var(--concrete-dim)'}}>
              Map each GPS device to your equipment name &amp; number. Saves across all Heimdall views.
            </div>
          </div>
          {/* Scrollable device list */}
          <div style={{overflowY:'auto',flex:1,WebkitOverflowScrolling:'touch'}}>
            {gpsDevices.length === 0 && (
              <div style={{padding:'24px',textAlign:'center',fontFamily:"'DM Mono',monospace",fontSize:'11px',color:'var(--concrete-dim)'}}>No GPS devices loaded yet.</div>
            )}
            {gpsDevices.map(dev => {
              const entry = localMap[dev.device_id] || {};
              const addr = getDeviceAddress(dev);
              const st = getDeviceStatus(dev);
              return (
                <div key={dev.device_id} style={{padding: isMob ? '12px 14px' : '10px 16px',borderBottom:'1px solid var(--asphalt-light)'}}>
                  {/* Device info line */}
                  <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)',marginBottom:'2px',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>
                    <span style={{color:'var(--white)'}}>{dev.display_name || dev.device_id}</span>
                    &nbsp;·&nbsp;<span style={{color: st.label.startsWith('Moving') ? '#5ab4f5' : '#7ecb8f'}}>{st.label}</span>
                    {addr && <span> · {addr}</span>}
                  </div>
                  {/* Inputs — stack vertically on mobile to prevent cramping and iOS zoom */}
                  <div style={{display:'flex',flexDirection: isMob ? 'column' : 'row',gap:'6px',marginTop:'6px'}}>
                    <input
                      type="text"
                      placeholder="Equipment name (e.g. CAT 140 Grader)"
                      value={entry.customName || ''}
                      onChange={e => setLocalMap(m => ({...m, [dev.device_id]: {...(m[dev.device_id]||{}), customName: e.target.value}}))}
                      style={{flex:2,background:'var(--asphalt)',border:'1px solid var(--asphalt-light)',borderRadius:'var(--radius)',color:'var(--white)',
                        fontFamily:"'DM Mono',monospace",
                        fontSize:'16px',  /* 16px prevents iOS auto-zoom on focus */
                        padding: isMob ? '10px 12px' : '6px 8px'}}
                    />
                    <input
                      type="text"
                      placeholder="Equip # (e.g. EQ-14)"
                      value={entry.equipNum || ''}
                      onChange={e => setLocalMap(m => ({...m, [dev.device_id]: {...(m[dev.device_id]||{}), equipNum: e.target.value}}))}
                      style={{flex:1,background:'var(--asphalt)',border:'1px solid var(--asphalt-light)',borderRadius:'var(--radius)',color:'var(--white)',
                        fontFamily:"'DM Mono',monospace",
                        fontSize:'16px',  /* 16px prevents iOS auto-zoom on focus */
                        padding: isMob ? '10px 12px' : '6px 8px'}}
                    />
                  </div>
                </div>
              );
            })}
          </div>
          {/* Footer buttons */}
          <div style={{padding: isMob ? '12px 14px 20px' : '12px 16px',borderTop:'1px solid var(--asphalt-light)',display:'flex',gap:'8px',flexShrink:0}}>
            <button onClick={() => setShowNameEditor(false)}
              style={{flex:1,background:'none',border:'1px solid var(--asphalt-light)',borderRadius:'var(--radius)',color:'var(--concrete-dim)',fontFamily:"'DM Mono',monospace",
                fontSize:'13px',padding: isMob ? '12px' : '7px 16px',cursor:'pointer',minHeight: isMob ? '48px' : 'auto',touchAction:'manipulation'}}>
              Cancel
            </button>
            <button onClick={() => { saveEquipNameMap(localMap); setShowNameEditor(false); }}
              style={{flex:2,background:'rgba(245,197,24,0.15)',border:'1px solid rgba(245,197,24,0.5)',borderRadius:'var(--radius)',color:'var(--stripe)',fontFamily:"'DM Mono',monospace",
                fontSize:'13px',fontWeight:700,padding: isMob ? '12px' : '7px 20px',cursor:'pointer',minHeight: isMob ? '48px' : 'auto',touchAction:'manipulation'}}>
              💾 Save Names
            </button>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="min-h-screen bg-gray-50 font-sans">
      <NameEditorModal />



      {/* ── Header — DMC branded, dark theme ── */}
      <div style={{background:'var(--asphalt-mid)',borderBottom:'2px solid var(--stripe)',position:'sticky',top:0,zIndex:1500,boxShadow:'0 4px 20px rgba(0,0,0,0.5)'}}>

        {/* Single brand row — title left · GPS status center · connect right */}
        <div style={{display:'flex',alignItems:'center',gap:'16px',padding:hdMobile?'8px 14px 0':'14px 24px 0'}}>

          {/* Left: title + subtitle */}
          <div style={{flex:'1 1 0',minWidth:0}}>
            <div className="hd-brand-title" style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'52px',letterSpacing:'6px',color:'var(--white)',lineHeight:1,userSelect:'none',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>
              Don Martin Corporation
            </div>
            <div className="hd-brand-sub" style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',letterSpacing:'2px',textTransform:'uppercase',color:'var(--stripe)',marginTop:'3px',whiteSpace:'nowrap'}}>
              ⚙ Heimdall &nbsp;·&nbsp; Lowbed Dispatch &nbsp;·&nbsp; Field Intelligence
            </div>
          </div>

          {/* Center: live status badge */}
          {!hdMobile && <div style={{display:'flex',flexDirection:'column',alignItems:'center',gap:'3px',flexShrink:0}}>
            <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'11px',letterSpacing:'3px',color:'var(--concrete-dim)'}}>LIVE STATUS</div>
            <span style={{background:gpsConnected?'rgba(61,158,106,0.15)':'rgba(155,148,136,0.1)',color:gpsConnected?'#7ecb8f':'var(--concrete-dim)',fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'2px 8px',borderRadius:'10px',border:`1px solid ${gpsConnected?'rgba(61,158,106,0.3)':'rgba(155,148,136,0.2)'}`,whiteSpace:'nowrap'}}>
              ● {gpsConnected ? (gpsHibernated ? 'Fleet Hibernated' : `GPS Live · ${gpsLoading ? '…' : gpsDevices.length} units`) : 'GPS Offline'}
            </span>
          </div>}

          {/* Right: KPI chips (desktop/driver users) or connect buttons (admins) */}
          <div style={{flex:'1 1 0',display:hdMobile?'none':'flex',flexDirection:'column',alignItems:'flex-end',gap:'5px',minWidth:0}}>
            {!gpsConnected && !isDriverUser && (
              <div style={{display:'flex',gap:'6px',alignItems:'center'}}>
                <input
                  style={{background:'var(--asphalt)',border:'1px solid var(--asphalt-light)',borderRadius:'var(--radius)',color:'var(--white)',fontFamily:"'DM Mono',monospace",fontSize:'10px',padding:'5px 10px',width:'150px'}}
                  placeholder="OneStepGPS API key…"
                  value={apiKey}
                  onChange={e => setApiKey(e.target.value)}
                  onKeyDown={e => e.key === "Enter" && handleGPSConnect()}
                />
                <button onClick={handleGPSConnect}
                  style={{background:'rgba(245,197,24,0.12)',border:'1px solid rgba(245,197,24,0.4)',borderRadius:'var(--radius)',color:'var(--stripe)',fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,padding:'5px 12px',cursor:'pointer',whiteSpace:'nowrap',flexShrink:0}}>
                  {syncing ? "⏳" : "🛰 Connect"}
                </button>
              </div>
            )}
            {isDesktopUser && (() => {
              const _fleet = (() => { try { return JSON.parse(localStorage.getItem('dmc_fleet')||'[]').filter(e=>e.active!==false); } catch(e){return [];} })();
              const assignedGpsCount = gpsDevices.filter(dev => {
                const dn = getDeviceName(dev).toLowerCase();
                return _fleet.some(eq => { const n=(eq.name||'').toLowerCase(); if(!n) return false; return dn===n||dn.includes(n)||n.includes(dn.split(' ')[0]); });
              }).length;
              const kpis = [
                { label:'Equipment',  val: assignedGpsCount,     color:'#5ab4f5', bg:'rgba(90,180,245,0.10)',  border:'rgba(90,180,245,0.28)'  },
                { label:'Jobs',       val: mockJobs.length,      color:'#f5c518', bg:'rgba(245,197,24,0.08)',  border:'rgba(245,197,24,0.28)'  },
                { label:'Dispatches', val: dispatches.length,    color:'#7ecb8f', bg:'rgba(126,203,143,0.10)', border:'rgba(126,203,143,0.28)' },
                { label:'Conflicts',  val: planConflicts.length, color:'#d94f3d', bg:'rgba(217,79,61,0.10)',   border:'rgba(217,79,61,0.28)'   },
              ];
              return (
                <div style={{display:'flex',flexDirection:'column',gap:'4px'}}>
                  {kpis.map(k => (
                    <div key={k.label} style={{background:k.bg,border:'1px solid '+k.border,borderRadius:'6px',padding:'3px 10px',display:'inline-flex',alignItems:'center',gap:'7px',flexShrink:0}}>
                      <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'20px',color:k.color,lineHeight:1}}>{k.val}</div>
                      <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'var(--concrete-dim)',letterSpacing:'0.5px',textTransform:'uppercase',whiteSpace:'nowrap'}}>{k.label}</div>
                    </div>
                  ))}
                </div>
              );
            })()}
          </div>

        </div>

        {/* Mobile KPI strip for nightmare57 */}
        {hdMobile && isDesktopUser && (() => {
          const _fleet = (() => { try { return JSON.parse(localStorage.getItem('dmc_fleet')||'[]').filter(e=>e.active!==false); } catch(e){return [];} })();
          const assignedGpsCount = gpsDevices.filter(dev => {
            const dn = getDeviceName(dev).toLowerCase();
            return _fleet.some(eq => { const n=(eq.name||'').toLowerCase(); if(!n) return false; return dn===n||dn.includes(n)||n.includes(dn.split(' ')[0]); });
          }).length;
          const kpis = [
            { label:'Equipment',  val: assignedGpsCount,     color:'#5ab4f5', bg:'rgba(90,180,245,0.10)',  border:'rgba(90,180,245,0.28)'  },
            { label:'Jobs',       val: mockJobs.length,      color:'#f5c518', bg:'rgba(245,197,24,0.08)',  border:'rgba(245,197,24,0.28)'  },
            { label:'Dispatches', val: dispatches.length,    color:'#7ecb8f', bg:'rgba(126,203,143,0.10)', border:'rgba(126,203,143,0.28)' },
            { label:'Conflicts',  val: planConflicts.length, color:'#d94f3d', bg:'rgba(217,79,61,0.10)',   border:'rgba(217,79,61,0.28)'   },
          ];
          return (
            <div style={{display:'flex',gap:'6px',padding:'6px 14px 0',justifyContent:'space-between'}}>
              {kpis.map(k => (
                <div key={k.label} style={{background:k.bg,border:'1px solid '+k.border,borderRadius:'6px',padding:'4px 8px',display:'flex',alignItems:'center',gap:'5px',flex:'1 1 0'}}>
                  <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'18px',color:k.color,lineHeight:1}}>{k.val}</div>
                  <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'var(--concrete-dim)',letterSpacing:'0.5px',textTransform:'uppercase',whiteSpace:'nowrap'}}>{k.label}</div>
                </div>
              ))}
            </div>
          );
        })()}

        {/* ── Tab Bar — flush directly below brand row ── */}
        <div className="scrollbar-hide" style={{display:'flex',overflowX:'auto',background:'var(--asphalt-mid)',padding:'0 4px',marginTop:'6px'}}>
          {TABS.filter(t => !(isATow && t === 'Master Schedule')).map(t => {
            const _activeCount = t === 'Conflicts' ? planConflicts.filter(c => {
              if (c._planConflict) {
                if (!lowbedPlan || !c._primaryMove) return true;
                const _j = lowbedPlan.jobs[c._primaryMove.jobIdx];
                const _m = _j && _j.moves[c._primaryMove.moveIdx];
                return !(_m && _m.overridden);
              }
              try { return !JSON.parse(localStorage.getItem('conflict_override_' + c.id) || 'false'); } catch(e) { return true; }
            }).length : 0;
            return (
              <button key={t} onClick={() => setTab(t)}
                style={{padding:'8px 12px',fontSize:'11px',fontFamily:"'DM Mono',monospace",fontWeight:700,whiteSpace:'nowrap',background:'transparent',border:'none',borderBottom:tab===t?'2px solid var(--stripe)':'2px solid transparent',color:tab===t?'var(--stripe)':'var(--concrete-dim)',cursor:'pointer',transition:'all 0.15s',letterSpacing:'0.5px',outline:'none',position:'relative'}}>
                {t}
                {t === 'Conflicts' && _activeCount > 0 && (
                  <span style={{position:'absolute',top:'3px',right:'1px',background:'var(--red)',color:'#fff',borderRadius:'999px',fontSize:'9px',fontWeight:800,minWidth:'14px',height:'14px',display:'inline-flex',alignItems:'center',justifyContent:'center',padding:'0 3px',lineHeight:1}}>
                    {_activeCount}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      <div className={tab === "Dashboard" ? "" : "p-4 space-y-4 max-w-2xl mx-auto"}>

        {/* ════ LOWBED DRIVER DASHBOARD ════ */}
        {tab === "Dashboard" && isDriverUser && !isDesktopUser && isLowbedDriver && (() => {
          const driverUsername = (localStorage.getItem('dmc_u') || '').toLowerCase();
          // Map username → display name for matching against assignedDriver
          const DRIVER_NAMES = { 'nightmare57': 'Eric', 'eric': 'Eric', 'blydon': 'Bill Lydon', 'bill lydon': 'Bill Lydon', 'igiron': 'Ingrid', 'ingrid': 'Ingrid', 'atowing': "Andy's Towing", "andy's towing": "Andy's Towing", 'yonton': 'Henry', 'henry': 'Henry', 'ttengburg': 'Tommy', 'tommy': 'Tommy', 'field2': 'Field 2', 'field3': 'Field 3', 'field4': 'Field 4', 'field5': 'Field 5' };
          const driverDisplay = DRIVER_NAMES[driverUsername] || driverUsername;

          // ── Clean Out alerts ───────────────────────────────────────────
          const cleanoutAlerts = (() => {
            try { return JSON.parse(localStorage.getItem('dmc_cleanout_jobs')||'[]').filter(a => !a.dismissed); } catch(e) { return []; }
          })();
          const dismissCleanout = (idx) => {
            try {
              const all = JSON.parse(localStorage.getItem('dmc_cleanout_jobs')||'[]');
              all[idx] = { ...all[idx], dismissed: true };
              localStorage.setItem('dmc_cleanout_jobs', JSON.stringify(all));
            } catch(e) {}
          };

          // Collect all moves from lowbedPlan, tagged with job context
          const allMoves = [];
          ((lowbedPlan && lowbedPlan.jobs) || []).forEach((job, ji) => {
            (job.moves || []).forEach((mv, mi) => {
              allMoves.push({ job, move: mv, moveIdx: mi + 1, jobIdx: ji });
            });
          });
          const myMoves         = allMoves.filter(m => (m.move.assignedDriver||'').toLowerCase() === driverDisplay.toLowerCase());
          const unassignedMoves = allMoves.filter(m => !m.move.assignedDriver && m.move.status !== 'complete');
          const otherMoves      = allMoves.filter(m => m.move.assignedDriver && (m.move.assignedDriver||'').toLowerCase() !== driverDisplay.toLowerCase() && m.move.status !== 'complete');

          const moveCard = (item, showClaim) => (
            <div key={item.jobIdx + '_' + item.moveIdx} style={{background:'rgba(90,180,245,0.06)',borderRadius:'8px',border:'1px solid rgba(90,180,245,0.2)',padding:'10px 12px',marginBottom:'8px'}}>
              <div style={{display:'flex',justifyContent:'space-between',alignItems:'flex-start',marginBottom:'6px'}}>
                <div>
                  <div style={{fontFamily:"'DM Mono',monospace",fontSize:'11px',fontWeight:700,color:'#5ab4f5'}}>
                    Move {item.moveIdx} — {item.job.jobName || item.job.jobNum || 'Job'}
                  </div>
                  {item.job.date && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'rgba(155,148,136,0.7)',marginTop:'2px'}}>{item.job.date}{item.job.location ? ' · ' + item.job.location : ''}</div>}
                </div>
                <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',fontWeight:700,
                  color: item.move.status==='complete' ? '#7ecb8f' : item.move.assignedDriver ? '#e8a94c' : 'rgba(155,148,136,0.5)',
                  background: item.move.status==='complete' ? 'rgba(126,203,143,0.1)' : item.move.assignedDriver ? 'rgba(232,169,76,0.1)' : 'rgba(155,148,136,0.08)',
                  border: '1px solid ' + (item.move.status==='complete' ? 'rgba(126,203,143,0.3)' : item.move.assignedDriver ? 'rgba(232,169,76,0.3)' : 'rgba(155,148,136,0.2)'),
                  borderRadius:'10px',padding:'2px 8px',whiteSpace:'nowrap'}}>
                  {item.move.status==='complete' ? '✓ Complete' : item.move.assignedDriver ? '⏳ ' + item.move.assignedDriver : 'Open'}
                </div>
              </div>
              <div style={{display:'flex',flexWrap:'wrap',gap:'4px',marginBottom: item.move.deadline ? '7px' : '0'}}>
                {(item.move.equipment || []).map((eq, ei) => (
                  <span key={ei} style={{background:'rgba(245,197,24,0.1)',border:'1px solid rgba(245,197,24,0.25)',borderRadius:'4px',padding:'2px 7px',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--stripe)'}}>
                    {EQ_ICONS[eq.type] || '📦'} {eq.name || eq.type}
                  </span>
                ))}
                {(item.move.towingEquipment || []).map((eq, ei) => (
                  <span key={'t'+ei} style={{background:'rgba(232,169,76,0.1)',border:'1px solid rgba(232,169,76,0.35)',borderRadius:'4px',padding:'2px 7px',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#e8a94c'}}>
                    {EQ_ICONS[eq.type] || '🪝'} {eq.name || eq.type}
                  </span>
                ))}
              </div>
              {item.move.deadline && (
                <span style={{display:'inline-flex',alignItems:'center',gap:'5px',background:'#fff',border:'2px solid #c0392b',borderRadius:'6px',padding:'4px 10px',fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,color:'#c0392b'}}>
                  ⚠ DEADLINE: By {new Date(item.move.deadline).toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric',year:'numeric'})} @ {new Date(item.move.deadline).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'})}
                </span>
              )}
              {showClaim && !isTowingDriver && (
                <button
                  onClick={() => {
                    const plan2 = JSON.parse(JSON.stringify(lowbedPlan));
                    if (!plan2) return;
                    plan2.jobs[item.jobIdx].moves[item.moveIdx - 1].assignedDriver = driverDisplay;
                    plan2.jobs[item.jobIdx].moves[item.moveIdx - 1].status = 'assigned';
                    plan2.jobs[item.jobIdx].moves[item.moveIdx - 1].claimedAt = Date.now();
                    savePlanAndRefresh(plan2);
                  }}
                  style={{marginTop:'8px',width:'100%',padding:'6px',background:'rgba(126,203,143,0.1)',border:'1px solid rgba(126,203,143,0.35)',borderRadius:'5px',color:'#7ecb8f',fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,cursor:'pointer'}}>
                  ✋ Claim This Move
                </button>
              )}
              {showClaim && isTowingDriver && (
                <button
                  onClick={() => {
                    // For Andy's Towing: open the towing dialog to specify trucks
                    document.getElementById('_andysDlg')?.remove();
                    let trucks = [{ type: 'tow_truck', name: '' }];
                    const render2 = () => {
                      const d2 = document.getElementById('_andysDlg');
                      if (!d2) return;
                      d2.querySelector('#_andysTruckRows').innerHTML = trucks.map((t, ti) => `
                        <div style="display:flex;gap:6px;margin-bottom:8px;align-items:center;">
                          <select onchange="window._andysUpdateTruck(${ti},'type',this.value)"
                            style="flex:1;background:#1a1a1a;border:1px solid #555;border-radius:4px;color:#f9f7f3;font-family:'DM Mono',monospace;font-size:11px;padding:6px;">
                            <option value="tow_truck"${t.type==='tow_truck'?' selected':''}>🪝 Flatbed Tow</option>
                            <option value="wrecker"${t.type==='wrecker'?' selected':''}>🔩 Wrecker</option>
                            <option value="rollback"${t.type==='rollback'?' selected':''}>🛻 Rollback</option>
                          </select>
                          <input onchange="window._andysUpdateTruck(${ti},'name',this.value)" type="text" placeholder="Truck name / plate..." value="${t.name}"
                            style="flex:2;background:#1a1a1a;border:1px solid #555;border-radius:4px;color:#f9f7f3;font-family:'DM Mono',monospace;font-size:11px;padding:6px;">
                          ${trucks.length > 1 ? `<button onclick="window._andysRemoveTruck(${ti})" style="background:none;border:1px solid #555;border-radius:4px;color:#9b9488;padding:4px 8px;cursor:pointer;font-size:11px;">✕</button>` : ''}
                        </div>`).join('');
                    };
                    window._andysUpdateTruck = (ti, field, val) => { trucks[ti][field] = val; };
                    window._andysRemoveTruck = (ti) => { trucks.splice(ti, 1); render2(); };
                    window._andysAddTruck = () => { trucks.push({ type: 'tow_truck', name: '' }); render2(); };
                    window._andysConfirm = () => {
                      const plan2 = (() => { try { return JSON.parse(localStorage.getItem('dmc_lowbed_plan')||'null'); } catch(e){ return null; }})();
                      if (!plan2) return;
                      const mv2 = plan2.jobs[item.jobIdx].moves[item.moveIdx - 1];
                      mv2.assignedDriver = "Andy's Towing";
                      mv2.status = 'assigned';
                      mv2.claimedAt = Date.now();
                      mv2.isExternalVendor = true;
                      mv2.towingEquipment = trucks.filter(t => t.name.trim()).map(t => ({ type: t.type, name: t.name.trim() }));
                      localStorage.setItem('dmc_lowbed_plan', JSON.stringify(plan2));
                      setLowbedPlan({ ...plan2 });
                      document.getElementById('_andysDlg')?.remove();
                    };
                    const dlg = document.createElement('div');
                    dlg.id = '_andysDlg';
                    dlg.style.cssText = 'position:fixed;inset:0;z-index:9600;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.72);';
                    dlg.innerHTML = `<div style="background:#252525;border:2px solid #e8a94c;border-radius:10px;padding:24px 28px;min-width:min(400px,92vw);max-width:min(480px,95vw);box-shadow:0 20px 60px rgba(0,0,0,0.8);">
                      <div style="font-family:'Bebas Neue',sans-serif;font-size:20px;letter-spacing:2px;color:#e8a94c;margin-bottom:4px;">🪝 Claim Move — Andy's Towing</div>
                      <div style="font-family:'DM Mono',monospace;font-size:10px;color:#9b9488;margin-bottom:16px;">Add which trucks you're bringing for this move</div>
                      <div style="font-family:'DM Mono',monospace;font-size:9px;color:#9b9488;letter-spacing:1px;text-transform:uppercase;margin-bottom:8px;">Towing Fleet for This Move</div>
                      <div id="_andysTruckRows"></div>
                      <button onclick="window._andysAddTruck()" style="width:100%;padding:7px;background:rgba(232,169,76,0.08);border:1px dashed rgba(232,169,76,0.4);border-radius:5px;color:#e8a94c;font-family:'DM Mono',monospace;font-size:10px;cursor:pointer;margin-bottom:16px;">+ Add Truck</button>
                      <div style="display:flex;gap:10px;">
                        <button onclick="document.getElementById('_andysDlg').remove()" style="flex:1;padding:9px;background:none;border:1px solid #555;border-radius:5px;color:#9b9488;font-family:'DM Mono',monospace;font-size:11px;cursor:pointer;">Cancel</button>
                        <button onclick="window._andysConfirm()" style="flex:2;padding:9px;background:rgba(232,169,76,0.15);border:1px solid rgba(232,169,76,0.5);border-radius:5px;color:#e8a94c;font-family:'DM Mono',monospace;font-size:11px;cursor:pointer;font-weight:700;">✓ Confirm &amp; Claim Move</button>
                      </div>
                    </div>`;
                    document.body.appendChild(dlg);
                    render2();
                  }}
                  style={{marginTop:'8px',width:'100%',padding:'6px',background:'rgba(232,169,76,0.1)',border:'1px solid rgba(232,169,76,0.4)',borderRadius:'5px',color:'#e8a94c',fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,cursor:'pointer'}}>
                  🪝 Claim Move + Add Trucks
                </button>
              )}
            </div>
          );

          return (
            <div style={{padding:'16px',maxWidth:'680px',margin:'0 auto'}}>
              {/* Driver header */}
              <div style={{background: isTowingDriver ? 'rgba(232,169,76,0.06)' : 'rgba(90,180,245,0.06)',border:'1px solid '+(isTowingDriver ? 'rgba(232,169,76,0.25)' : 'rgba(90,180,245,0.2)'),borderRadius:'10px',padding:'14px 18px',marginBottom:'16px',display:'flex',alignItems:'center',justifyContent:'space-between'}}>
                <div>
                  <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'20px',letterSpacing:'2px',color: isTowingDriver ? '#e8a94c' : '#5ab4f5'}}>{isTowingDriver ? '🪝 ANDY\'S TOWING' : '🚛 DRIVER DASHBOARD'}</div>
                  <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'rgba(155,148,136,0.7)',marginTop:'2px'}}>
                    {isTowingDriver
                      ? <span>External Vendor · <span style={{color:'var(--white)'}}>Equipment Hauling &amp; Towing</span></span>
                      : <span>Logged in as <span style={{color:'var(--white)'}}>{driverDisplay}</span> · Lowbed Driver</span>
                    }
                  </div>
                </div>
                {lowbedPlan && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#7ecb8f',background:'rgba(126,203,143,0.1)',border:'1px solid rgba(126,203,143,0.25)',borderRadius:'8px',padding:'4px 10px'}}>● Plan Active</div>}
              </div>

              {/* ── Live Fleet GPS ── */}
              {(() => {
                const livDevs = gpsDevices;
                const cached = livDevs.length === 0 ? (() => {
                  try { const c = JSON.parse(localStorage.getItem('dmc_gps_cache') || '{}'); return Array.isArray(c.devices) ? c.devices : []; } catch(e) { return []; }
                })() : [];
                const devs = livDevs.length > 0 ? livDevs : cached;
                const fromCache = livDevs.length === 0 && devs.length > 0;
                if (devs.length === 0) return (
                  <div style={{marginBottom:'16px',fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'rgba(155,148,136,0.5)',display:'flex',alignItems:'center',gap:'8px'}}>
                    {gpsLoading ? '📡 Loading live GPS…' : '📡 GPS unavailable — tap to retry'}
                    {!gpsLoading && (
                      <button onClick={() => { setGpsLoading(true); fetchGPSDevices().then(d => { const l=d.result_list||[]; setGpsDevices(l); cacheGpsSnapshot(l); }).catch(()=>{}).finally(()=>setGpsLoading(false)); }}
                        style={{background:'rgba(90,180,245,0.1)',border:'1px solid rgba(90,180,245,0.3)',borderRadius:'4px',color:'#5ab4f5',fontFamily:"'DM Mono',monospace",fontSize:'9px',padding:'2px 8px',cursor:'pointer'}}>↺</button>
                    )}
                  </div>
                );
                return (
                  <div style={{marginBottom:'16px'}}>
                    <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'#5ab4f5',letterSpacing:'1px',textTransform:'uppercase',marginBottom:'10px',display:'flex',alignItems:'center',gap:'8px',flexWrap:'wrap'}}>
                      📡 Live Equipment GPS
                      <span style={{background:'rgba(90,180,245,0.1)',border:'1px solid rgba(90,180,245,0.25)',borderRadius:'10px',padding:'1px 7px',fontSize:'9px'}}>{devs.length} units</span>
                      {fromCache && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.4)'}}>· cached</span>}
                      {gpsLoading && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.4)'}}>· refreshing…</span>}
                    </div>
                    <div style={{display:'flex',flexDirection:'column',gap:'5px'}}>
                      {devs.slice(0,15).map(dev => {
                        const nm = getDeviceName(dev);
                        const addr = getDeviceAddress(dev);
                        const st = getDeviceStatus(dev);
                        const isMoving = st && st.label && st.label.startsWith('Moving');
                        const isStopped = st && (st.label === 'Stopped' || st.label === 'Idle');
                        return (
                          <div key={dev.device_id} style={{background:'rgba(90,180,245,0.04)',border:'1px solid rgba(90,180,245,0.14)',borderRadius:'6px',padding:'7px 12px',display:'flex',alignItems:'center',gap:'10px'}}>
                            <span style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,color:'#5ab4f5',minWidth:'130px',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{nm}</span>
                            <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)',flex:1,whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{addr || 'Location unknown'}</span>
                            <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'2px 8px',borderRadius:'10px',whiteSpace:'nowrap',flexShrink:0,
                              background: isMoving ? 'rgba(90,180,245,0.15)' : isStopped ? 'rgba(126,203,143,0.12)' : 'rgba(155,148,136,0.1)',
                              color: isMoving ? '#5ab4f5' : isStopped ? '#7ecb8f' : 'var(--concrete-dim)',
                              border: '1px solid '+(isMoving ? 'rgba(90,180,245,0.3)' : isStopped ? 'rgba(126,203,143,0.3)' : 'rgba(155,148,136,0.2)')}}>
                              {isMoving ? '● '+st.label : isStopped ? '◎ '+st.label : '— '+(st && st.label ? st.label : 'Unknown')}
                            </span>
                          </div>
                        );
                      })}
                      {devs.length > 15 && (
                        <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'rgba(155,148,136,0.4)',textAlign:'center',paddingTop:'4px'}}>+{devs.length - 15} more units</div>
                      )}
                    </div>
                  </div>
                );
              })()}

              {/* ── 7-Day Schedule Strip ── */}
              {(() => {
                const schedRaw = (() => { try { return JSON.parse(localStorage.getItem('pavescope_sched_v2') || '{}'); } catch(e) { return {}; } })();
                const TYPE_COLOR = { day:'#0d4f7c', night:'#1a0a4a', pending:'#5c4000', blank:'transparent' };
                const TYPE_BADGE = { day:'DAY', night:'NIGHT', pending:'PENDING', blank:'' };
                const days7 = [];
                const today = new Date(); today.setHours(0,0,0,0);
                for (let i = 0; i < 7; i++) {
                  const d = new Date(today); d.setDate(today.getDate() + i);
                  const key = d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
                  const dayLabel = d.toLocaleDateString('en-US', { weekday:'short' });
                  const dateLabel = d.toLocaleDateString('en-US', { month:'short', day:'numeric' });
                  const data = schedRaw[key] || {};
                  const blocks = [];
                  if (data.top && data.top.type && data.top.type !== 'blank') blocks.push(data.top);
                  if (data.bot && data.bot.type && data.bot.type !== 'blank') blocks.push(data.bot);
                  (data.extras || []).forEach(ex => { if (ex.data && ex.data.type !== 'blank') blocks.push(ex.data); });
                  days7.push({ key, dayLabel, dateLabel, blocks, isToday: i === 0 });
                }
                return (
                  <div style={{marginBottom:'16px'}}>
                    <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'#7ecb8f',letterSpacing:'1px',textTransform:'uppercase',marginBottom:'8px',display:'flex',alignItems:'center',gap:'8px'}}>
                      📅 7-Day Schedule
                    </div>
                    <div style={{display:'flex',gap:'8px',overflowX:'auto',paddingBottom:'6px',WebkitOverflowScrolling:'touch'}}>
                      {days7.map(day => (
                        <div key={day.key} style={{flex:'0 0 130px',background: day.isToday ? 'rgba(90,180,245,0.08)' : 'rgba(255,255,255,0.03)',border:'1px solid '+(day.isToday ? 'rgba(90,180,245,0.35)' : 'rgba(255,255,255,0.08)'),borderRadius:'8px',overflow:'hidden',minHeight:'100px'}}>
                          {/* Day header */}
                          <div style={{background: day.isToday ? 'rgba(90,180,245,0.18)' : 'rgba(255,255,255,0.05)',padding:'6px 8px',borderBottom:'1px solid rgba(255,255,255,0.07)',display:'flex',justifyContent:'space-between',alignItems:'center'}}>
                            <span style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'13px',letterSpacing:'1px',color: day.isToday ? '#5ab4f5' : 'var(--concrete-dim)'}}>{day.dayLabel}</span>
                            <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'rgba(155,148,136,0.7)'}}>{day.dateLabel}</span>
                          </div>
                          {/* Job entries */}
                          <div style={{padding:'6px 8px',display:'flex',flexDirection:'column',gap:'4px'}}>
                            {day.blocks.length === 0
                              ? <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'rgba(155,148,136,0.3)',textAlign:'center',padding:'10px 0'}}>No work</div>
                              : day.blocks.map((bl, bi) => (
                                  <div key={bi} style={{background: TYPE_COLOR[bl.type] || 'rgba(255,255,255,0.04)',borderRadius:'4px',padding:'4px 6px',border:'1px solid rgba(255,255,255,0.1)'}}>
                                    {TYPE_BADGE[bl.type] && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(255,255,255,0.5)',letterSpacing:'1px',textTransform:'uppercase',marginBottom:'2px'}}>{TYPE_BADGE[bl.type]}</div>}
                                    <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',fontWeight:700,color:'#f9f7f3',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{bl.fields?.jobName || bl.fields?.jobNum || '—'}</div>
                                    {bl.fields?.jobNum && bl.fields?.jobName && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.6)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{bl.fields.jobNum}</div>}
                                    {bl.fields?.location && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.5)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>📍 {bl.fields.location}</div>}
                                  </div>
                                ))
                            }
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })()}

              {/* ── Clean Out Alerts ── */}
              {cleanoutAlerts.length > 0 && (
                <div style={{marginBottom:'16px',display:'flex',flexDirection:'column',gap:'8px'}}>
                  {cleanoutAlerts.map((alert, ai) => (
                    <div key={ai} style={{background:'rgba(245,197,24,0.12)',border:'2px solid rgba(245,197,24,0.5)',borderRadius:'10px',padding:'12px 14px',display:'flex',alignItems:'center',justifyContent:'space-between',gap:'10px'}}>
                      <div>
                        <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'14px',letterSpacing:'2px',color:'var(--stripe)',marginBottom:'3px'}}>🔔 CLEAN OUT AUTHORIZED</div>
                        <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'rgba(245,197,24,0.8)'}}>
                          <strong>{alert.jobLabel}</strong> — equipment can be pulled from this job to other sites or back to shop.
                        </div>
                      </div>
                      <button onClick={() => { dismissCleanout(ai); setCleanoutSet(new Set(cleanoutSet)); }}
                        style={{flexShrink:0,background:'rgba(245,197,24,0.15)',border:'1px solid rgba(245,197,24,0.4)',borderRadius:'5px',color:'var(--stripe)',fontFamily:"'DM Mono',monospace",fontSize:'8px',fontWeight:700,padding:'4px 10px',cursor:'pointer'}}>
                        ✓ Got It
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {!lowbedPlan || !lowbedPlan.jobs || lowbedPlan.jobs.length === 0 ? (
                <div style={{textAlign:'center',padding:'40px 20px',fontFamily:"'DM Mono',monospace",fontSize:'11px',color:'rgba(155,148,136,0.5)'}}>
                  No active lowbed plan. Check back after dispatch generates the weekly moves.
                </div>
              ) : (
                <>
                  {/* My assigned moves */}
                  <div style={{marginBottom:'20px'}}>
                    <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'#7ecb8f',letterSpacing:'1px',textTransform:'uppercase',marginBottom:'10px',display:'flex',alignItems:'center',gap:'8px'}}>
                      My Assigned Moves
                      <span style={{background:'rgba(126,203,143,0.12)',border:'1px solid rgba(126,203,143,0.3)',borderRadius:'10px',padding:'1px 7px',fontSize:'9px'}}>{myMoves.length}</span>
                    </div>
                    {myMoves.length === 0
                      ? <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'rgba(155,148,136,0.4)',padding:'12px 0'}}>No moves assigned to you yet.</div>
                      : myMoves.map(item => moveCard(item, false))}
                  </div>

                  {/* Open moves to claim */}
                  {unassignedMoves.length > 0 && (
                    <div style={{marginBottom:'20px'}}>
                      <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'#e8a94c',letterSpacing:'1px',textTransform:'uppercase',marginBottom:'10px',display:'flex',alignItems:'center',gap:'8px'}}>
                        Open Moves — Available to Claim
                        <span style={{background:'rgba(232,169,76,0.12)',border:'1px solid rgba(232,169,76,0.3)',borderRadius:'10px',padding:'1px 7px',fontSize:'9px'}}>{unassignedMoves.length}</span>
                      </div>
                      {unassignedMoves.map(item => moveCard(item, true))}
                    </div>
                  )}

                  {/* Other active moves (context) */}
                  {otherMoves.length > 0 && (
                    <details>
                      <summary style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'rgba(155,148,136,0.6)',letterSpacing:'1px',textTransform:'uppercase',cursor:'pointer',marginBottom:'8px',listStyle:'none',display:'flex',alignItems:'center',gap:'8px'}}>
                        Other Active Moves
                        <span style={{background:'rgba(155,148,136,0.08)',border:'1px solid rgba(155,148,136,0.2)',borderRadius:'10px',padding:'1px 7px',fontSize:'9px'}}>{otherMoves.length}</span>
                      </summary>
                      <div style={{marginTop:'8px'}}>
                        {otherMoves.map(item => moveCard(item, false))}
                      </div>
                    </details>
                  )}
                </>
              )}

              {/* ── Lowbed Moves — stubby square grid ── */}
              {lowbedPlan && lowbedPlan.jobs && lowbedPlan.jobs.length > 0 && (() => {
                return (
                  <div style={{marginTop:'14px'}}>
                    <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'14px',letterSpacing:'2px',color:'#a78bfa',marginBottom:'10px'}}>🚚 LOWBED MOVES</div>
                    <div style={{display:'flex',flexDirection:'column',gap:'14px'}}>
                      {lowbedPlan.jobs.map((job, ji) => {
                        const moves = job.moves || [];
                        const onSiteNames = new Set();
                        moves.forEach(mv => { if (mv.status==='complete') (mv.equipment||[]).forEach(eq => eq.name && onSiteNames.add(eq.name)); });
                        const allEq = job.allEquipment || [];
                        const jobKey = String(job.jobNum || job.jobName || ji);
                        const cleanoutSent = cleanoutSet.has(jobKey);
                        return (
                          <div key={ji} style={{display:'flex',alignItems:'stretch',gap:'6px'}}>
                            {/* LEFT: Job card — purple */}
                            <div style={{flex:'0 0 34%',minWidth:0,background:'rgba(167,139,250,0.07)',border:'1px solid rgba(167,139,250,0.28)',borderRadius:'8px',padding:'8px 10px',boxSizing:'border-box',display:'flex',flexDirection:'column',justifyContent:'space-between'}}>
                              <div>
                                <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',fontWeight:700,color:'#a78bfa',marginBottom:'5px',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{job.jobName||job.jobNum||('Job '+(ji+1))}</div>
                                {allEq.length === 0
                                  ? <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.4)'}}>No equipment assigned</div>
                                  : <div style={{display:'flex',flexDirection:'column',gap:'2px'}}>
                                      {allEq.map((eq,ei) => {
                                        const arrived = onSiteNames.has(eq.name);
                                        return (
                                          <span key={ei} style={{background: arrived?'rgba(126,203,143,0.13)':'rgba(167,139,250,0.09)',border: arrived?'1px solid rgba(126,203,143,0.35)':'1px solid rgba(167,139,250,0.22)',borderRadius:'3px',padding:'1px 5px',fontFamily:"'DM Mono',monospace",fontSize:'7px',color: arrived?'#7ecb8f':'rgba(167,139,250,0.8)'}}>
                                            {arrived ? '✓' : '⏳'} {eq.name||eq.type}
                                          </span>
                                        );
                                      })}
                                    </div>
                                }
                              </div>
                              {cleanoutSent && (
                                <div style={{marginTop:'7px',padding:'4px 6px',background:'rgba(126,203,143,0.12)',border:'1px solid rgba(126,203,143,0.3)',borderRadius:'5px',fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'#7ecb8f',textAlign:'center'}}>✅ Clean Out Authorized</div>
                              )}
                            </div>
                            {/* CONNECTOR: simple dashed line */}
                            <div style={{flexShrink:0,width:'12px',display:'flex',alignItems:'center'}}>
                              <div style={{width:'12px',borderTop:'1.5px dashed rgba(167,139,250,0.4)'}}/>
                            </div>
                            {/* RIGHT: Moves — wrapping square grid */}
                            <div style={{flex:1,minWidth:0,display:'flex',flexWrap:'wrap',gap:'5px',alignContent:'flex-start'}}>
                              {moves.length === 0
                                ? <div style={{padding:'12px',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'rgba(155,148,136,0.4)'}}>No moves planned</div>
                                : moves.map((mv, mi) => {
                                    const done = mv.status === 'complete';
                                    return (
                                      <div key={mi} style={{flex:'1 1 95px',maxWidth:'140px',boxSizing:'border-box',background: done?'rgba(126,203,143,0.05)':'rgba(90,180,245,0.06)',border:'1px solid '+(done?'rgba(126,203,143,0.2)':'rgba(90,180,245,0.16)'),borderRadius:'6px',padding:'6px 7px',opacity: done ? 0.7 : 1}}>
                                        <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',fontWeight:700,color: done?'rgba(126,203,143,0.8)':'#5ab4f5',textDecoration: done?'line-through':'none',marginBottom:'2px'}}>Move {mi+1}</div>
                                        <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color: mv.assignedDriver?(done?'rgba(126,203,143,0.7)':'#7ecb8f'):'rgba(155,148,136,0.5)',textDecoration: done?'line-through':'none',marginBottom:'4px',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{mv.assignedDriver||'⚠ Unassigned'}</div>
                                        <div style={{display:'flex',flexDirection:'column',gap:'2px'}}>
                                          {(mv.equipment||[]).map((eq,ei) => (
                                            <span key={ei} style={{display:'block',background: done?'rgba(126,203,143,0.1)':'rgba(90,180,245,0.11)',border:'1px solid '+(done?'rgba(126,203,143,0.25)':'rgba(90,180,245,0.2)'),borderRadius:'3px',padding:'1px 4px',fontFamily:"'DM Mono',monospace",fontSize:'7px',color: done?'rgba(126,203,143,0.8)':'#c0d8f0',textDecoration: done?'line-through':'none',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>
                                              {EQ_ICONS[eq.type]||'📦'} {eq.name||eq.type}
                                            </span>
                                          ))}
                                        </div>
                                        {mv.deadline && !done && (
                                          <div style={{marginTop:'4px'}}><span style={{background:'#fff',border:'2px solid #c0392b',borderRadius:'3px',padding:'1px 5px',fontFamily:"'DM Mono',monospace",fontSize:'7px',fontWeight:700,color:'#c0392b'}}>⚠ {new Date(mv.deadline).toLocaleDateString('en-US',{month:'short',day:'numeric'})}</span></div>
                                        )}
                                      </div>
                                    );
                                  })
                              }
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}

            </div>
          );
        })()}

        {/* Fallback: driver user with no recognized type — show GPS + schedule */}
        {tab === "Dashboard" && isDriverUser && !isDesktopUser && !isLowbedDriver && !isMixTruckDriver && (
          <div style={{padding:'16px',maxWidth:'680px',margin:'0 auto'}}>
            <div style={{background:'rgba(90,180,245,0.06)',border:'1px solid rgba(90,180,245,0.2)',borderRadius:'10px',padding:'14px 18px',marginBottom:'16px'}}>
              <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'20px',letterSpacing:'2px',color:'#5ab4f5'}}>🚛 DRIVER DASHBOARD</div>
              <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'rgba(155,148,136,0.7)',marginTop:'2px'}}>
                Logged in as <span style={{color:'var(--white)'}}>{(localStorage.getItem('dmc_u')||'').toLowerCase()}</span>
              </div>
            </div>
            {gpsDevices.length > 0 && (
              <div style={{marginBottom:'16px'}}>
                <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'#5ab4f5',letterSpacing:'1px',textTransform:'uppercase',marginBottom:'10px'}}>
                  📡 Live Equipment GPS <span style={{background:'rgba(90,180,245,0.1)',border:'1px solid rgba(90,180,245,0.25)',borderRadius:'10px',padding:'1px 7px',fontSize:'9px'}}>{gpsDevices.length} units</span>
                </div>
                <div style={{display:'flex',flexDirection:'column',gap:'5px'}}>
                  {gpsDevices.slice(0,15).map(dev => {
                    const nm = getDeviceName(dev);
                    const addr = getDeviceAddress(dev);
                    const st = getDeviceStatus(dev);
                    const isMoving = st && st.label && st.label.startsWith('Moving');
                    return (
                      <div key={dev.device_id} style={{background:'rgba(90,180,245,0.04)',border:'1px solid rgba(90,180,245,0.14)',borderRadius:'6px',padding:'7px 12px',display:'flex',alignItems:'center',gap:'10px'}}>
                        <span style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,color:'#5ab4f5',minWidth:'130px',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{nm}</span>
                        <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)',flex:1,whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{addr || 'Location unknown'}</span>
                        <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'2px 8px',borderRadius:'10px',whiteSpace:'nowrap',flexShrink:0,
                          background: isMoving ? 'rgba(90,180,245,0.15)' : 'rgba(126,203,143,0.12)',
                          color: isMoving ? '#5ab4f5' : '#7ecb8f',
                          border: '1px solid '+(isMoving ? 'rgba(90,180,245,0.3)' : 'rgba(126,203,143,0.3)')}}>
                          {st && st.label ? (isMoving ? '● ' : '◎ ')+st.label : '— Unknown'}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
            {gpsDevices.length === 0 && (
              <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'rgba(155,148,136,0.5)',marginBottom:'16px'}}>
                {gpsLoading ? '📡 Loading live GPS…' : '📡 GPS unavailable'}
              </div>
            )}
          </div>
        )}

        {/* ════ MASTER SCHEDULE (view-only) ════ */}
        {tab === "Master Schedule" && (() => {
          const _defaultBT2 = [
            { id:'day',     color:'#0d4f7c', fontColor:'#000000' },
            { id:'night',   color:'#1a0a4a', fontColor:'#c8b8ff' },
            { id:'pending', color:'#5c4000', fontColor:'#f5c518' },
            { id:'blank',   color:'#1e1e1e', fontColor:'rgba(155,148,136,0.3)' },
          ];
          const _bt2 = (() => { try { return JSON.parse(localStorage.getItem('pavescope_blocktypes')||'null') || _defaultBT2; } catch(e) { return _defaultBT2; } })();
          const _btC2 = (type) => { const b = _bt2.find(x => x.id === type); return b ? { bg: b.color, font: b.fontColor } : { bg:'#1e1e1e', font:'rgba(155,148,136,0.3)' }; };

          // Build month dates
          const now = new Date();
          const baseYear  = now.getFullYear();
          const baseMonth = now.getMonth();
          const dispDate  = new Date(baseYear, baseMonth + schedMonthOffset, 1);
          const dYear  = dispDate.getFullYear();
          const dMonth = dispDate.getMonth();
          const monthLabel = dispDate.toLocaleDateString('en-US', { month:'long', year:'numeric' });
          const firstDow = dispDate.getDay(); // 0=Sun
          const daysInMonth = new Date(dYear, dMonth + 1, 0).getDate();
          const today2 = new Date(); today2.setHours(0,0,0,0);

          // Build week rows
          const cells = [];
          for (let i = 0; i < firstDow; i++) cells.push(null);
          for (let d = 1; d <= daysInMonth; d++) cells.push(new Date(dYear, dMonth, d));
          while (cells.length % 7 !== 0) cells.push(null);
          const weeks = [];
          for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i+7));

          const DAY_ABBR = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

          return (
            <div style={{background:'var(--asphalt)',minHeight:'calc(100vh - 120px)',padding:'14px'}}>
              {/* Read-only banner */}
              <div style={{background:'rgba(90,180,245,0.10)',border:'1px solid rgba(90,180,245,0.25)',borderRadius:'8px',padding:'6px 14px',marginBottom:'12px',display:'flex',alignItems:'center',gap:'8px'}}>
                <span style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,color:'#5ab4f5',letterSpacing:'0.5px'}}>👁 VIEW ONLY</span>
                <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'rgba(155,148,136,0.6)'}}>Schedule editing is managed by office staff</span>
              </div>

              {/* Month nav */}
              <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:'12px'}}>
                <button onClick={() => setSchedMonthOffset(o => o-1)}
                  style={{background:'rgba(255,255,255,0.05)',border:'1px solid var(--asphalt-light)',borderRadius:'6px',color:'var(--concrete-dim)',fontFamily:"'DM Mono',monospace",fontSize:'12px',padding:'5px 14px',cursor:'pointer'}}>←</button>
                <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'20px',letterSpacing:'3px',color:'var(--white)'}}>{monthLabel.toUpperCase()}</div>
                <button onClick={() => setSchedMonthOffset(o => o+1)}
                  style={{background:'rgba(255,255,255,0.05)',border:'1px solid var(--asphalt-light)',borderRadius:'6px',color:'var(--concrete-dim)',fontFamily:"'DM Mono',monospace",fontSize:'12px',padding:'5px 14px',cursor:'pointer'}}>→</button>
              </div>

              {/* Calendar grid */}
              <div style={{border:'1px solid var(--asphalt-light)',borderRadius:'10px',overflow:'hidden'}}>
                {/* Day headers */}
                <div style={{display:'grid',gridTemplateColumns:'repeat(7,1fr)',background:'var(--asphalt-mid)',borderBottom:'1px solid var(--asphalt-light)'}}>
                  {DAY_ABBR.map(d => (
                    <div key={d} style={{padding:'6px 4px',textAlign:'center',fontFamily:"'Bebas Neue',sans-serif",fontSize:'11px',letterSpacing:'2px',color:'var(--concrete-dim)'}}>{d}</div>
                  ))}
                </div>
                {/* Weeks */}
                {weeks.map((week, wi) => (
                  <div key={wi} style={{display:'grid',gridTemplateColumns:'repeat(7,1fr)',borderBottom: wi < weeks.length-1 ? '1px solid var(--asphalt-light)' : 'none'}}>
                    {week.map((date, di) => {
                      if (!date) return <div key={di} style={{background:'rgba(0,0,0,0.15)',borderRight: di < 6 ? '1px solid var(--asphalt-light)' : 'none'}} />;
                      const isWeekend = date.getDay() === 0 || date.getDay() === 6;
                      const isToday3 = date.getTime() === today2.getTime();
                      const key = date.getFullYear()+'-'+String(date.getMonth()+1).padStart(2,'0')+'-'+String(date.getDate()).padStart(2,'0');
                      const sd = schedData[key] || {};
                      const topB = sd.top || { type: isWeekend ? 'blank' : 'blank', fields:{} };
                      const botB = sd.bot || { type: 'blank', fields:{} };
                      const extras = (sd.extras||[]).map(e => e.data).filter(Boolean);
                      const allBlocks = [topB, botB, ...extras].filter(b => b.type !== 'blank' || (b.fields && (b.fields.jobName||b.fields.jobNum)));
                      const topC = _btC2(topB.type);
                      const botC = _btC2(botB.type);
                      return (
                        <div key={di} style={{borderRight: di < 6 ? '1px solid var(--asphalt-light)' : 'none',background: isToday3 ? 'rgba(245,197,24,0.05)' : isWeekend ? 'rgba(0,0,0,0.1)' : 'transparent',minHeight:'90px',display:'flex',flexDirection:'column'}}>
                          {/* Date number */}
                          <div style={{padding:'4px 6px',display:'flex',alignItems:'center',justifyContent:'space-between',borderBottom:'1px solid rgba(255,255,255,0.04)'}}>
                            <span style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,color: isToday3 ? 'var(--stripe)' : isWeekend ? 'rgba(155,148,136,0.4)' : 'var(--concrete-dim)',background: isToday3 ? 'rgba(245,197,24,0.15)' : 'transparent',borderRadius:'3px',padding: isToday3 ? '0 4px' : '0'}}>{date.getDate()}</span>
                          </div>
                          {/* Blocks */}
                          <div style={{flex:1,padding:'3px 4px',display:'flex',flexDirection:'column',gap:'2px'}}>
                            {topB.type !== 'blank' && (
                              <div style={{background:topC.bg,borderRadius:'3px',padding:'2px 5px',border:'1px solid rgba(255,255,255,0.08)'}}>
                                <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',fontWeight:700,color:topC.font,whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{topB.fields?.jobName||topB.fields?.jobNum||'—'}</div>
                                {topB.fields?.location && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color: topC.font==='#000000'?'rgba(0,0,0,0.5)':'rgba(255,255,255,0.5)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>📍{topB.fields.location}</div>}
                              </div>
                            )}
                            {botB.type !== 'blank' && (
                              <div style={{background:botC.bg,borderRadius:'3px',padding:'2px 5px',border:'1px solid rgba(255,255,255,0.08)',opacity:0.9}}>
                                <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',fontWeight:700,color:botC.font,whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{botB.fields?.jobName||botB.fields?.jobNum||'—'}</div>
                                {botB.fields?.location && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color: botC.font==='#000000'?'rgba(0,0,0,0.5)':'rgba(255,255,255,0.5)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>📍{botB.fields.location}</div>}
                              </div>
                            )}
                            {extras.map((ex,ei) => {
                              const ec = _btC2(ex.type);
                              return ex.type !== 'blank' ? (
                                <div key={ei} style={{background:ec.bg,borderRadius:'3px',padding:'2px 5px',border:'1px solid rgba(255,255,255,0.08)',opacity:0.85}}>
                                  <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',fontWeight:700,color:ec.font,whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{ex.fields?.jobName||ex.fields?.jobNum||'—'}</div>
                                </div>
                              ) : null;
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>

              {/* Block type legend */}
              <div style={{display:'flex',gap:'12px',marginTop:'10px',flexWrap:'wrap'}}>
                {_bt2.filter(b => b.id !== 'blank').map(b => (
                  <div key={b.id} style={{display:'flex',alignItems:'center',gap:'5px'}}>
                    <div style={{width:'10px',height:'10px',borderRadius:'2px',background:b.color,border:'1px solid rgba(255,255,255,0.15)',flexShrink:0}}></div>
                    <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)',textTransform:'capitalize'}}>{b.id === 'day' ? 'Day Work' : b.id === 'night' ? 'Night Work' : 'Pending'}</span>
                  </div>
                ))}
              </div>
            </div>
          );
        })()}

        {/* ════ EQUIPMENT TAB ════ */}
        {tab === "Equipment" && (
          <FleetTab
            gpsDevices={gpsDevices}
            getDeviceName={getDeviceName}
            getDeviceAddress={getDeviceAddress}
            getDeviceStatus={getDeviceStatus}
          />
        )}

        {/* ════ DASHBOARD ════ */}
        {tab === "Dashboard" && (isDesktopUser || (!isDriverUser && !isMixTruckDriver)) && (
          <div style={{display:'flex',flexWrap:'wrap',minHeight:'calc(100vh - 120px)',background:'var(--asphalt)'}}>

            {/* ── LEFT COLUMN: GPS Map + Device List ── */}
            <div style={{flex: '1 1 100%', minWidth:'300px',borderRight:'1px solid var(--asphalt-light)',overflowY:'auto',order:1}}>

              {/* ── Equipment GPS Map + List ── */}
              <div style={{background:'var(--asphalt-mid)',height:'100%'}}>

              {/* Header */}
              <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',padding:'10px 14px',borderBottom:'1px solid var(--asphalt-light)'}}>
                <div style={{display:'flex',alignItems:'center',gap:'8px'}}>
                  <span style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'15px',letterSpacing:'2px',color:'var(--stripe)'}}>📡 Equipment Locations</span>
                  {gpsDevices.length > 0 && (
                    <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#7ecb8f',background:'rgba(126,203,143,0.1)',border:'1px solid rgba(126,203,143,0.3)',borderRadius:'10px',padding:'2px 8px'}}>
                      ● {gpsDevices.length} live
                    </span>
                  )}
                </div>
                <div style={{display:'flex',gap:'6px',alignItems:'center'}}>
                  <button
                    onClick={() => { setGpsLoading(true); fetchGPSDevices().then(d => { const list=d.result_list||[]; setGpsDevices(list); setGpsConnected(true); setGpsHibernated(list.length===0); setLastRefresh(new Date()); matchDevicesToJobs(list); }).catch(()=>{}).finally(()=>setGpsLoading(false)); }}
                    style={{background:'rgba(90,180,245,0.1)',border:'1px solid rgba(90,180,245,0.3)',borderRadius:'var(--radius)',color:'#5ab4f5',fontFamily:"'DM Mono',monospace",fontSize:'9px',padding:'4px 8px',cursor:'pointer'}}>
                    {gpsLoading ? '⏳' : '↺ Refresh'}
                  </button>
                  {isAdminUser && <button
                    onClick={() => setShowNameEditor(true)}
                    style={{background:'rgba(245,197,24,0.12)',border:'1px solid rgba(245,197,24,0.35)',borderRadius:'var(--radius)',color:'var(--stripe)',fontFamily:"'DM Mono',monospace",fontSize:'9px',fontWeight:700,padding:'4px 10px',cursor:'pointer'}}>
                    ✏️ Name Equipment
                  </button>}
                  <button
                    onClick={() => { if (isAdminUser) { setManualMoveMode(null); setShowManualMove('pick'); } else { setManualMoveMode('single'); setShowManualMove(true); } }}
                    style={{background:'rgba(126,203,143,0.1)',border:'1px solid rgba(126,203,143,0.35)',borderRadius:'var(--radius)',color:'#7ecb8f',fontFamily:"'DM Mono',monospace",fontSize:'9px',fontWeight:700,padding:'4px 10px',cursor:'pointer'}}>
                    🚛 Manual Move
                  </button>
                </div>
              </div>

              {/* Map + Fleet/Lowbed Moves — 50/50 split */}
              <div style={{display:'flex',flexDirection:hdMobile?'column':'row',alignItems:'stretch'}}>

                {/* Map — 50% */}
                <div style={hdMobile?{width:'100%',minWidth:0}:{flex:'0 0 50%',width:'50%',minWidth:0}}>
                  {gpsLoading && (
                    <div style={{height:'400px',display:'flex',alignItems:'center',justifyContent:'center',fontFamily:"'DM Mono',monospace",fontSize:'11px',color:'var(--concrete-dim)'}}>
                      📡 Fetching live GPS positions…
                    </div>
                  )}
                  {!gpsLoading && gpsDevices.length === 0 && (
                    <div style={{height:'400px',padding:'28px 20px',textAlign:'center',display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center'}}>
                      <div style={{fontSize:'36px',marginBottom:'10px'}}>❄️</div>
                      <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'22px',letterSpacing:'3px',color:'var(--concrete-dim)',marginBottom:'6px'}}>Fleet Hibernated</div>
                      <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'rgba(155,148,136,0.7)',maxWidth:'260px',lineHeight:'1.6'}}>
                        OneStepGPS returned no active devices. Equipment may be powered down or off-season.
                      </div>
                      <div style={{marginTop:'14px'}}>
                        <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',padding:'3px 10px',borderRadius:'10px',background:'rgba(155,148,136,0.08)',border:'1px solid rgba(155,148,136,0.2)',color:'var(--concrete-dim)'}}>● 0 devices active</span>
                      </div>
                    </div>
                  )}
                  {!gpsLoading && gpsDevices.length > 0 && (
                    <div style={{padding:'10px 10px 0'}}>
                      <EquipmentMap
                        devices={gpsDevices}
                        getDeviceName={getDeviceName}
                        getDeviceEquipNum={getDeviceEquipNum}
                        getDeviceStatus={getDeviceStatus}
                        getDeviceAddress={getDeviceAddress}
                        getDeviceUpdated={getDeviceUpdated}
                        jobSites={(() => {
                          if (!lowbedPlan || !lowbedPlan.jobs) return [];
                          return lowbedPlan.jobs.filter(job => {
                            return (job.moves||[]).some(mv => mv.status === 'complete');
                          }).map(job => {
                            const onSiteNames = new Set();
                            (job.moves||[]).forEach(mv => {
                              if (mv.status === 'complete') (mv.equipment||[]).forEach(eq => eq.name && onSiteNames.add(eq.name));
                            });
                            const onSiteEquipment = (job.allEquipment||[]).filter(eq => onSiteNames.has(eq.name));
                            return { jobName: job.jobName, jobNum: job.jobNum, location: job.location || '', onSiteEquipment };
                          });
                        })()}
                      />
                    </div>
                  )}
                </div>

                {/* Right panel — Fleet Status + Lowbed Moves for admin, Lowbed Moves for others */}
                <div style={hdMobile?{width:'100%',minWidth:0,borderTop:'1px solid var(--asphalt-light)',overflowY:'auto',padding:'12px',boxSizing:'border-box'}:{flex:'0 0 50%',width:'50%',minWidth:0,borderLeft:'1px solid var(--asphalt-light)',overflowY:'auto',padding:'12px',boxSizing:'border-box'}}>
                  {isAdminUser && (
                    <FleetWidget defaultOpen={true} onFleetChange={(active) => setFleetItems(active)} />
                  )}
                  {isAdminUser && <div style={{borderTop:'1px solid var(--asphalt-light)',marginTop:'10px',paddingTop:'10px'}} />}
                  <>
                  {(() => {
                    const manualMoves = lowbedGroups.filter(g => g.manual === true && !g.deviceId).map(g => ({...g, status: g.status || 'pending'}));
                    const total      = manualMoves.length;
                    const completed  = manualMoves.filter(g => g.status === 'complete').length;
                    const inProgress = manualMoves.filter(g => g.status === 'in_progress').length;
                    const pending    = manualMoves.filter(g => g.status === 'pending').length;

                    const _curRoleCS = (() => { try { const u=(localStorage.getItem('dmc_u')||'').toLowerCase(); return (JSON.parse(localStorage.getItem('pavescope_accounts')||'[]').find(a=>(a.username||'').toLowerCase()===u||(a.email||'').toLowerCase()===u)||{}).role||''; }catch(e){return '';} })();
                    const canChangeStatus = isLowbedDriver || _curRoleCS === 'rental_lowbed_driver';
                    const _myUN = (localStorage.getItem('dmc_u')||'').toLowerCase();
                    const _myFullName = (() => {
                      try {
                        const _accts = JSON.parse(localStorage.getItem('pavescope_accounts')||'[]');
                        const _me = _accts.find(a=>(a.username||'').toLowerCase()===_myUN||(a.email||'').toLowerCase()===_myUN);
                        if (_me) return _me.displayName||_me.name||_me.username||_myUN;
                      } catch(e) {}
                      const _fb={'nightmare57':'Eric Sylvia','ericsylvia57@gmail.com':'Eric Sylvia','blydon':'Bill Lydon','billydon@donmartincorp.com':'Bill Lydon','igiron':'Ingrid Giron','igiron@donmartincorp.com':'Ingrid Giron'};
                      return _fb[_myUN]||_myUN;
                    })();

                    const resolveLoc = (val) => {
                      if (!val) return '—';
                      if (val === '__garage__') return 'Garage';
                      const job = jobList.find(j => String(j.id) === String(val) || String(j.num) === String(val));
                      if (job) return (job.num || job.id) + (job.name ? ' — ' + job.name : '');
                      if (/^\d{10,}$/.test(String(val))) return 'Job ' + String(val);
                      return val;
                    };

                    const statusInfo = (s) => {
                      if (s === 'complete')    return { label:'Complete',    color:'#7ecb8f', bg:'rgba(126,203,143,0.12)', border:'rgba(126,203,143,0.3)' };
                      if (s === 'in_progress') return { label:'In Progress', color:'#5ab4f5', bg:'rgba(90,180,245,0.12)',  border:'rgba(90,180,245,0.3)'  };
                      if (s === 'cancelled')   return { label:'Cancelled',   color:'#d94f3d', bg:'rgba(217,79,61,0.12)',   border:'rgba(217,79,61,0.3)'   };
                      return                         { label:'Pending',      color:'#f5c518', bg:'rgba(245,197,24,0.12)',  border:'rgba(245,197,24,0.3)'  };
                    };

                    return (<>
                      {/* ── Header ── */}
                      <div style={{display:'flex',alignItems:'center',gap:'8px',marginBottom:'6px',flexWrap:'wrap'}}>
                        <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'14px',letterSpacing:'2px',color:'#a78bfa',flexShrink:0}}>🚚 LOWBED MOVES</div>
                        {isAdminUser && completed > 0 && (
                          <button onClick={() => { if (!window.confirm('Clear all ' + completed + ' completed move' + (completed!==1?'s':'') + '? This cannot be undone.')) return; saveLowbedGroups(lowbedGroups.filter(g => !(g.manual===true && !g.deviceId && (g.status||'pending')==='complete'))); }}
                            style={{marginLeft:'auto',background:'rgba(217,79,61,0.08)',border:'1px solid rgba(217,79,61,0.3)',borderRadius:'4px',color:'rgba(217,79,61,0.7)',fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'2px 8px',cursor:'pointer'}}>
                            🗑 Clear Completed
                          </button>
                        )}
                      </div>
                      {/* ── KPI chips ── */}
                      {total > 0 && (
                        <div style={{display:'flex',gap:'5px',flexWrap:'wrap',marginBottom:'10px'}}>
                          <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'2px 7px',borderRadius:'8px',background:'rgba(167,139,250,0.1)',border:'1px solid rgba(167,139,250,0.25)',color:'rgba(167,139,250,0.8)'}}>Total: {total}</span>
                          {completed  > 0 && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'2px 7px',borderRadius:'8px',background:'rgba(126,203,143,0.1)',border:'1px solid rgba(126,203,143,0.3)',color:'#7ecb8f'}}>✓ {completed} Done</span>}
                          {inProgress > 0 && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'2px 7px',borderRadius:'8px',background:'rgba(90,180,245,0.1)',border:'1px solid rgba(90,180,245,0.3)',color:'#5ab4f5'}}>⚡ {inProgress} Active</span>}
                          {pending    > 0 && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'2px 7px',borderRadius:'8px',background:'rgba(245,197,24,0.1)',border:'1px solid rgba(245,197,24,0.3)',color:'#f5c518'}}>⏳ {pending} Pending</span>}
                          {isAdminUser && (() => {
                            const rentalMoves  = manualMoves.filter(m=>m.isRental);
                            const rentalEst    = rentalMoves.reduce((s,m)=>s+(m.estimatedCost||0),0);
                            const rentalActual = rentalMoves.filter(m=>m.actualCost!=null).reduce((s,m)=>s+(m.actualCost||0),0);
                            const hasActual    = rentalMoves.some(m=>m.actualCost!=null);
                            const fmt = n => '$'+n.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
                            return (<>
                              {rentalEst > 0 && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'2px 7px',borderRadius:'8px',background:'#2a2000',border:'1px solid #c9a800',color:'#f0d060',fontWeight:700}}>💰 Rental Est: {fmt(rentalEst)}</span>}
                              {hasActual && rentalActual > 0 && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'2px 7px',borderRadius:'8px',background:'#2a2000',border:'1px solid #c9a800',color:'#f0d060',fontWeight:700}}>💰 Rental Actual: {fmt(rentalActual)}</span>}
                            </>);
                          })()}
                        </div>
                      )}
                      {/* ── Empty state ── */}
                      {total === 0 ? (
                        <div style={{display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',padding:'32px 0',gap:'8px'}}>
                          <span style={{fontSize:'28px',opacity:0.35}}>🚛</span>
                          <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'rgba(155,148,136,0.5)',textAlign:'center'}}>No active lowbed moves</div>
                        </div>
                      ) : (
                        <div style={{display:'grid',gridTemplateColumns:hdMobile?'1fr':'repeat(2,1fr)',gap:'12px',padding:'4px 0 12px'}}>
                          {(() => {
                            const groupedItems = [];
                            const seenJobGroups = new Set();
                            manualMoves.forEach(move => {
                              const jgid = move.jobGroupId && move.jobGroupId.startsWith('job_')
                                ? move.jobGroupId
                                : (move.to && move.to !== '__garage__' && move.manual)
                                  ? 'job_' + move.to
                                  : null;
                              if (jgid) {
                                if (!seenJobGroups.has(jgid)) {
                                  seenJobGroups.add(jgid);
                                  groupedItems.push({ type: 'job_group', jobGroupId: jgid, moves: manualMoves.filter(m => {
                                    const mjgid = m.jobGroupId && m.jobGroupId.startsWith('job_')
                                      ? m.jobGroupId
                                      : (m.to && m.to !== '__garage__' && m.manual) ? 'job_' + m.to : null;
                                    return mjgid === jgid;
                                  }) });
                                }
                              } else {
                                groupedItems.push({ type: 'single', move });
                              }
                            });

                            const moveSt = (grp) => {
                              const s = grp.status || 'pending';
                              if (s === 'complete')    return { bg:'#0d1a0d', bdr:'1px solid #2a5a2a', tc:'#4a7a4a', op:0.7, strike:true,  badge:'✓ Complete',    bBg:'rgba(42,90,42,0.3)',    bBorder:'#2a5a2a',                  bColor:'#4a7a4a' };
                              if (s === 'in_progress') return { bg:'#3a2e00', bdr:'1px solid #c9a800', tc:'#f0d060', op:1,   strike:false, badge:'⚡ In Progress', bBg:'rgba(201,168,0,0.15)',  bBorder:'#c9a800',                  bColor:'#f0d060' };
                              if (s === 'cancelled')   return { bg:'rgba(50,10,10,0.7)', bdr:'1px solid rgba(217,79,61,0.3)', tc:'rgba(217,79,61,0.6)', op:0.6, strike:false, badge:'✕ Cancelled', bBg:'rgba(217,79,61,0.1)', bBorder:'rgba(217,79,61,0.3)', bColor:'rgba(217,79,61,0.7)' };
                              if (s === 'cleared')     return { bg:'#0d0d0d', bdr:'1px solid rgba(155,111,214,0.25)', tc:'rgba(155,111,214,0.5)', op:0.5, strike:true,  badge:'🧹 Cleared',     bBg:'rgba(155,111,214,0.08)', bBorder:'rgba(155,111,214,0.3)', bColor:'rgba(155,111,214,0.6)' };
                              return                         { bg:'#1a2a3e', bdr:'1px solid #4a6fa6', tc:'#7ab3f0', op:1,   strike:false, badge:'⏳ Pending',     bBg:'rgba(74,111,166,0.15)', bBorder:'#4a6fa6',                  bColor:'#7ab3f0' };
                            };

                            const renderMoveContent = (grp, moveNum, totalMoves) => {
                              const ms  = moveSt(grp);
                              const fl  = resolveLoc(grp.from);
                              const tl  = resolveLoc(grp.to);
                              const upd = (patch) => saveLowbedGroups(lowbedGroups.map(g => g.id===grp.id ? {...g,...patch} : g));
                              const del = () => { if(!window.confirm('Delete this move? This cannot be undone.'))return; saveLowbedGroups(lowbedGroups.filter(g=>g.id!==grp.id)); };
                              return (<>
                                {totalMoves > 1 && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.4)',marginBottom:'4px',letterSpacing:'1px'}}>MOVE {moveNum} OF {totalMoves}</div>}
                                <div style={{display:'flex',alignItems:'flex-start',gap:'5px',marginBottom:'5px'}}>
                                  <div style={{flex:1,minWidth:0}}>
                                    <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:ms.tc,fontWeight:700,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{fl} → {tl}</div>
                                    {grp.date && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.4)',marginTop:'1px'}}>{grp.date}</div>}
                                  </div>
                                  <div style={{flexShrink:0,display:'flex',gap:'4px',alignItems:'center'}}>
                                    <span style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',padding:'1px 5px',borderRadius:'8px',background:ms.bBg,border:'1px solid '+ms.bBorder,color:ms.bColor,whiteSpace:'nowrap'}}>{ms.badge}</span>
                                    {isAdminUser && <button onClick={del} style={{background:'none',border:'none',color:'rgba(217,79,61,0.5)',fontSize:'11px',cursor:'pointer',padding:'0',lineHeight:1}}>🗑</button>}
                                  </div>
                                </div>
                                <div style={{marginBottom:'5px'}}>
                                  <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.4)',marginBottom:'2px',letterSpacing:'1px'}}>DRIVER</div>
                                  {isAdminUser ? (
                                    <select value={grp.driverName||''} onChange={e=>{ const n=e.target.value; const rd=/atow|andy/i.test(n); upd({driverName:n,...(rd&&!grp.isRental?{isRental:true,rentalService:grp.rentalService||null,rentalHours:grp.rentalHours||2,rentalMileage:grp.rentalMileage||0,estimatedCost:grp.estimatedCost||0,actualHours:grp.actualHours||null,actualCost:grp.actualCost||null}:{})}); }} style={{width:'100%',background:'rgba(10,10,25,0.8)',border:'1px solid rgba(90,180,245,0.2)',borderRadius:'3px',color:grp.driverName?'#7ecb8f':'rgba(245,197,24,0.8)',fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'3px 5px',cursor:'pointer',outline:'none'}}>
                                      <option value=''>⚠ Unassigned</option>
                                      {CORE_LOWBED_DRIVERS.map(d=><option key={d.value} value={d.value}>{d.label}</option>)}
                                    </select>
                                  ) : canChangeStatus ? (() => {
                                    const unc  = !grp.driverName||grp.driverName.toLowerCase()==='various';
                                    const mine = grp.driverName&&grp.driverName.toLowerCase()===_myFullName.toLowerCase();
                                    return unc  ? (<button onClick={()=>upd({driverName:_myFullName})} style={{background:'rgba(90,180,245,0.1)',border:'1px solid rgba(90,180,245,0.3)',borderRadius:'3px',color:'#5ab4f5',fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'2px 8px',cursor:'pointer',fontWeight:700}}>✋ Claim</button>)
                                      : mine ? (<div style={{display:'flex',alignItems:'center',gap:'4px'}}><span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'#7ecb8f'}}>{grp.driverName}</span><button onClick={()=>upd({driverName:''})} style={{background:'none',border:'1px solid rgba(217,79,61,0.25)',borderRadius:'3px',color:'rgba(217,79,61,0.65)',fontFamily:"'DM Mono',monospace",fontSize:'7px',padding:'0 4px',cursor:'pointer'}}>Unclaim</button></div>)
                                      : (<span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'#7ecb8f'}}>{grp.driverName}</span>);
                                  })() : (<span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:grp.driverName?ms.tc:'rgba(245,197,24,0.7)'}}>{grp.driverName||'⚠ Unassigned'}</span>)}
                                </div>
                                {(grp.items||[]).length > 0 && (
                                  <div style={{marginBottom:'5px'}}>
                                    <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.4)',marginBottom:'3px',letterSpacing:'1px'}}>EQUIPMENT ({(grp.items||[]).length})</div>
                                    {(grp.items||[]).map(it => (
                                      <div key={it.id} style={{display:'flex',alignItems:'center',gap:'4px',marginBottom:'2px'}}>
                                        <span style={{fontSize:'9px',flexShrink:0}}>{EQ_ICONS[it.type]||'📦'}</span>
                                        <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:it.delivered?'rgba(126,203,143,0.6)':ms.tc,textDecoration:(it.delivered||ms.strike)?'line-through':'none',flex:1,opacity:it.delivered?0.6:1}}>{it.name||it.type}</span>
                                        {it.delivered && it.deliveredBy && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'6px',color:'rgba(126,203,143,0.45)',flexShrink:0,whiteSpace:'nowrap'}}>{it.deliveredBy} · {new Date(it.deliveredAt).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'})}</span>}
                                        {(isAdminUser||isForeman) && <button onClick={()=>{const nowDelivered=!it.delivered;const ni=(grp.items||[]).map(i=>i.id===it.id?{...i,delivered:nowDelivered,deliveredBy:nowDelivered?_myFullName:null,deliveredAt:nowDelivered?Date.now():null}:i);upd({items:ni});}} style={{flexShrink:0,background:'none',border:'1px solid rgba(255,255,255,0.08)',borderRadius:'2px',color:it.delivered?'#7ecb8f':'rgba(155,148,136,0.35)',fontFamily:"'DM Mono',monospace",fontSize:'6px',padding:'0 3px',cursor:'pointer'}}>{it.delivered?'✓':'+'}</button>}
                                      </div>
                                    ))}
                                  </div>
                                )}
                                {canChangeStatus ? (
                                  <>
                                    <select value={grp.status||'pending'} onChange={e=>{
                                      const newSt=e.target.value;
                                      const curSt=grp.status||'pending';
                                      const ord=['pending','in_progress','complete'];
                                      if (ord.indexOf(newSt)<ord.indexOf(curSt)) { alert('Contact admin to reverse a completed move.'); return; }
                                      if (newSt==='complete'&&!window.confirm('Mark this move complete? This cannot be undone.')) return;
                                      const now=Date.now();
                                      upd({status:newSt,statusChangedBy:_myFullName,statusChangedAt:now,statusHistory:[...(grp.statusHistory||[]),{status:newSt,changedBy:_myFullName,changedAt:now}]});
                                    }} style={{width:'100%',background:'rgba(10,10,25,0.8)',border:'1px solid '+ms.bBorder,borderRadius:'3px',color:ms.bColor,fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'3px 5px',cursor:'pointer',outline:'none',marginTop:'3px'}}>
                                      <option value='pending'>Pending</option>
                                      <option value='in_progress'>In Progress</option>
                                      <option value='complete'>Complete</option>
                                    </select>
                                    {(grp.statusHistory||[]).length>0&&(()=>{
                                      const last=grp.statusHistory[grp.statusHistory.length-1];
                                      const lbl=last.status==='complete'?'Complete':last.status==='in_progress'?'In Progress':'Pending';
                                      const fmt=ts=>new Date(ts).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'});
                                      return <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.4)',marginTop:'3px'}}>Set to {lbl} by {last.changedBy} · {fmt(last.changedAt)}</div>;
                                    })()}
                                  </>
                                ) : isAdminUser ? (
                                  <select value={grp.status||'pending'} onChange={e=>upd({status:e.target.value})} style={{width:'100%',background:'rgba(10,10,25,0.8)',border:'1px solid '+ms.bBorder,borderRadius:'3px',color:ms.bColor,fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'3px 5px',cursor:'pointer',outline:'none',marginTop:'3px'}}>
                                    <option value='pending'>Pending</option>
                                    <option value='in_progress'>In Progress</option>
                                    <option value='complete'>Complete</option>
                                    {grp.status !== 'cancelled' && <option value='cancelled'>Cancelled</option>}
                                  </select>
                                ) : null}
                                {(grp.notes||grp.deadline) && (
                                  <div style={{marginTop:'5px',paddingTop:'5px',borderTop:'1px solid rgba(255,255,255,0.05)'}}>
                                    {grp.notes    && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.5)',fontStyle:'italic'}}>📝 {grp.notes}</div>}
                                    {grp.deadline && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'#c0392b',fontWeight:700}}>⚠ Due {new Date(grp.deadline).toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'})}</div>}
                                  </div>
                                )}
                                {isAdminUser && grp.isRental && (
                                  <div style={{marginTop:'8px',paddingTop:'8px',borderTop:'1px solid rgba(201,168,0,0.25)',display:'flex',flexDirection:'column',gap:'6px'}}>
                                    <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'#f0d060',fontWeight:700,letterSpacing:'1px'}}>💰 RENTAL COST — ANDY'S TOWING</div>
                                    <div>
                                      <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.5)',marginBottom:'2px'}}>SERVICE</div>
                                      <select value={grp.rentalService||''} onChange={e=>{ const k=e.target.value; const c=calcRentalCost(k,grp.rentalHours||2,grp.rentalMileage||0); upd({rentalService:k,estimatedCost:c}); }} style={{width:'100%',background:'rgba(42,32,0,0.9)',border:'1px solid rgba(201,168,0,0.3)',borderRadius:'3px',color:grp.rentalService?'#f0d060':'rgba(155,148,136,0.5)',fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'3px 5px',cursor:'pointer',outline:'none'}}>
                                        <option value=''>— Select service —</option>
                                        {Object.entries(ATOW_RATES).map(([k,v])=><option key={k} value={k}>{v.label} — ${v.unit==='flat'?v.rate+' flat':v.rate+'/hr'+(v.minHours>0?' ('+v.minHours+'h min)':'')}</option>)}
                                      </select>
                                    </div>
                                    {grp.rentalService && ATOW_RATES[grp.rentalService] && ATOW_RATES[grp.rentalService].unit === 'hr' && (
                                      <div>
                                        <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.5)',marginBottom:'2px'}}>EST. HOURS (min {ATOW_RATES[grp.rentalService].minHours}h)</div>
                                        <input type='number' min={ATOW_RATES[grp.rentalService].minHours} step='0.5' value={grp.rentalHours||2} onChange={e=>{ const h=parseFloat(e.target.value)||2; upd({rentalHours:h,estimatedCost:calcRentalCost(grp.rentalService,h,grp.rentalMileage||0)}); }} style={{width:'80px',background:'rgba(42,32,0,0.9)',border:'1px solid rgba(201,168,0,0.3)',borderRadius:'3px',color:'#f0d060',fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'3px 6px',outline:'none'}} />
                                      </div>
                                    )}
                                    {grp.rentalService === 'light_duty_ramp' && (
                                      <div>
                                        <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.5)',marginBottom:'2px'}}>MILEAGE</div>
                                        <input type='number' min='0' value={grp.rentalMileage||0} onChange={e=>{ const mi=parseFloat(e.target.value)||0; upd({rentalMileage:mi,estimatedCost:calcRentalCost(grp.rentalService,grp.rentalHours||2,mi)}); }} style={{width:'80px',background:'rgba(42,32,0,0.9)',border:'1px solid rgba(201,168,0,0.3)',borderRadius:'3px',color:'#f0d060',fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'3px 6px',outline:'none'}} />
                                      </div>
                                    )}
                                    <div style={{display:'flex',gap:'8px',alignItems:'baseline',flexWrap:'wrap'}}>
                                      <span style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.5)'}}>ESTIMATED</span>
                                      <span style={{fontFamily:"'DM Mono',monospace",fontSize:'11px',color:'#f0d060',fontWeight:700}}>${(grp.estimatedCost||0).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})}</span>
                                    </div>
                                    <div>
                                      <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.5)',marginBottom:'2px'}}>ACTUAL HOURS (post-completion)</div>
                                      <div style={{display:'flex',alignItems:'center',gap:'8px',flexWrap:'wrap'}}>
                                        <input type='number' min='0' step='0.5' value={grp.actualHours!=null?grp.actualHours:''} placeholder='—' onChange={e=>{ const ah=e.target.value===''?null:(parseFloat(e.target.value)||0); const ac=ah!=null&&grp.rentalService?calcRentalCost(grp.rentalService,ah,grp.rentalMileage||0):null; upd({actualHours:ah,actualCost:ac}); }} style={{width:'80px',background:'rgba(42,32,0,0.9)',border:'1px solid rgba(201,168,0,0.3)',borderRadius:'3px',color:'#f0d060',fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'3px 6px',outline:'none'}} />
                                        {grp.actualCost != null && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'#f0d060',fontWeight:700}}>Actual: ${grp.actualCost.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})}</span>}
                                      </div>
                                    </div>
                                    <div style={{fontFamily:"'DM Mono',monospace",fontSize:'6px',color:'rgba(155,148,136,0.3)',lineHeight:'1.6'}}>* Rates billed portal to portal&nbsp;&nbsp;* 2-hr minimum. Pilot car 4-hr min.</div>
                                  </div>
                                )}
                              </>);
                            };

                            return groupedItems.map((item) => {
                              if (item.type === 'job_group') {
                                const { jobGroupId, moves: jMoves } = item;
                                const destId  = jMoves[0].to;
                                const toLabel = resolveLoc(destId);
                                const jDate   = jMoves.map(m=>m.date).filter(Boolean).sort()[0];
                                const totalEq = jMoves.reduce((s,m) => s + (m.items||[]).length, 0);
                                const jPend   = jMoves.filter(m => (m.status||'pending')==='pending').length;
                                const jInP    = jMoves.filter(m => m.status==='in_progress').length;
                                const jDone   = jMoves.filter(m => m.status==='complete').length;
                                const allPieces     = jMoves.flatMap(m => m.items || []);
                                const arrivedPieces = jMoves.filter(m => m.status==='complete').flatMap(m => m.items || []);
                                const pendingPcs    = allPieces.filter(p => !arrivedPieces.find(a => a.id === p.id));
                                const EQ_TYPES = [
                                  {key:'paver',     icon:'🚜', s:'Paver',           p:'Pavers'},
                                  {key:'roller',    icon:'🔄', s:'Roller',          p:'Rollers'},
                                  {key:'skid_steer',icon:'🔧', s:'Skid Steer',      p:'Skid Steers'},
                                  {key:'excavator', icon:'⛏', s:'Excavator',       p:'Excavators'},
                                  {key:'milling',   icon:'🏗', s:'Milling Machine', p:'Machines'},
                                  {key:'mecalac',   icon:'🦾', s:'Mecalac',         p:'Mecalacs'},
                                  {key:'compactor', icon:'🔨', s:'Compactor',       p:'Compactors'},
                                  {key:'loader',    icon:'🪣', s:'Loader',          p:'Loaders'},
                                  {key:'other',     icon:'📦', s:'Other',           p:'Other'},
                                ];
                                const isExpGroup = expandedMoves.has(jobGroupId);
                                const toggleGrp  = () => setExpandedMoves(prev => { const n=new Set(prev); if(n.has(jobGroupId))n.delete(jobGroupId); else n.add(jobGroupId); return n; });
                                const isCleared  = jMoves.every(m => m.status === 'cleared');
                                return (
                                  <div key={jobGroupId} style={{background:'#2a1a3e',border:'1px solid #7b4fa6',borderLeft:'3px solid #9b6fd6',borderRadius:'8px',overflow:'hidden',boxSizing:'border-box',opacity:isCleared?0.5:1}}>
                                    <div onClick={toggleGrp} style={{padding:'12px',cursor:'pointer',userSelect:'none'}}>
                                      <div style={{display:'flex',alignItems:'flex-start',gap:'6px',marginBottom:'5px'}}>
                                        <div style={{flex:1,minWidth:0}}>
                                          <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#d8c8ff',fontWeight:700,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{toLabel}</div>
                                        </div>
                                        <div style={{flexShrink:0,display:'flex',alignItems:'center',gap:'5px'}}>
                                          {isCleared && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',padding:'1px 5px',borderRadius:'3px',background:'rgba(155,111,214,0.12)',border:'1px solid rgba(155,111,214,0.3)',color:'rgba(155,111,214,0.8)'}}>🧹 Cleared</span>}
                                          {isAdminUser && <button onClick={(e)=>{e.stopPropagation();if(!window.confirm('Delete all '+jMoves.length+' move'+(jMoves.length!==1?'s':'')+' for "'+toLabel+'"? This cannot be undone.'))return;saveLowbedGroups(lowbedGroups.filter(g=>g.jobGroupId!==jobGroupId));}} style={{background:'none',border:'none',color:'rgba(217,79,61,0.5)',fontSize:'12px',cursor:'pointer',padding:'0',lineHeight:1}}>🗑</button>}
                                          <span style={{color:'rgba(155,148,136,0.4)',fontSize:'9px',display:'inline-block',transform:isExpGroup?'rotate(180deg)':'rotate(0deg)',transition:'transform 0.15s'}}>▼</span>
                                        </div>
                                      </div>
                                      <div style={{display:'flex',gap:'5px',flexWrap:'wrap',alignItems:'center',marginBottom:'5px'}}>
                                        {jDate && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.4)'}}>{jDate}</span>}
                                        <span style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(167,139,250,0.6)'}}>{jMoves.length} load{jMoves.length!==1?'s':''} · {totalEq} pcs</span>
                                      </div>
                                      <div style={{display:'flex',gap:'4px',flexWrap:'wrap'}}>
                                        {jPend > 0 && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'6px',padding:'1px 4px',borderRadius:'3px',background:'rgba(74,111,166,0.15)',border:'1px solid #4a6fa6',color:'#7ab3f0'}}>⏳ {jPend} pending</span>}
                                        {jInP  > 0 && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'6px',padding:'1px 4px',borderRadius:'3px',background:'rgba(201,168,0,0.12)',border:'1px solid #c9a800',color:'#f0d060'}}>⚡ {jInP} active</span>}
                                        {jDone > 0 && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'6px',padding:'1px 4px',borderRadius:'3px',background:'rgba(42,90,42,0.2)',border:'1px solid #2a5a2a',color:'#4a7a4a'}}>✓ {jDone} done</span>}
                                      </div>
                                      {allPieces.length > 0 && (() => {
                                        const _visMoves   = jMoves.filter(m => m.status !== 'cancelled');
                                        const _visPieces  = _visMoves.flatMap(m => m.items || []);
                                        const _onSitePcs  = jMoves.filter(m => m.status === 'complete').flatMap(m => m.items || []);
                                        return (
                                          <div style={{display:'flex',gap:'4px',flexWrap:'wrap',marginTop:'5px'}}>
                                            {EQ_TYPES.map(et => {
                                              const tp = _visPieces.filter(p => p.type === et.key);
                                              if (!tp.length) return null;
                                              const ta = _onSitePcs.filter(p => p.type === et.key).length;
                                              const color  = ta === tp.length ? '#4a7a4a' : ta > 0 ? '#c9a800' : '#4a6fa6';
                                              const bg     = ta === tp.length ? 'rgba(74,122,74,0.15)' : ta > 0 ? 'rgba(201,168,0,0.12)' : 'rgba(74,111,166,0.12)';
                                              const border = ta === tp.length ? '#2a5a2a' : ta > 0 ? '#7a6000' : '#3a5a8a';
                                              return <span key={et.key} style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'2px 5px',borderRadius:'3px',background:bg,border:'1px solid '+border,color,whiteSpace:'nowrap'}}>{et.icon} {et.s} x{tp.length}</span>;
                                            })}
                                            {_visPieces.length > 0 && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'2px 6px',borderRadius:'3px',background:_onSitePcs.length===_visPieces.length?'rgba(74,122,74,0.2)':'rgba(74,111,166,0.12)',border:'1px solid '+(_onSitePcs.length===_visPieces.length?'#2a5a2a':'#3a5a8a'),color:_onSitePcs.length===_visPieces.length?'#7ecb8f':'#7ab3f0',fontWeight:700}}>{_onSitePcs.length} / {_visPieces.length} On Site</span>}
                                          </div>
                                        );
                                      })()}
                                      {isAdminUser && jMoves.some(m=>m.isRental) && (() => {
                                        const gEst    = jMoves.reduce((s,m)=>s+(m.estimatedCost||0),0);
                                        const gActual = jMoves.filter(m=>m.actualCost!=null).reduce((s,m)=>s+(m.actualCost||0),0);
                                        const hasActual = jMoves.some(m=>m.actualCost!=null);
                                        const fmt = n => '$'+n.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
                                        return (
                                          <div style={{display:'flex',gap:'4px',flexWrap:'wrap',marginTop:'4px'}}>
                                            {gEst > 0 && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',padding:'2px 8px',borderRadius:'4px',background:'#2a2000',border:'1px solid #c9a800',color:'#f0d060',fontWeight:700}}>💰 Est: {fmt(gEst)}</span>}
                                            {hasActual && gActual > 0 && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',padding:'2px 8px',borderRadius:'4px',background:'#2a2000',border:'1px solid #c9a800',color:'#f0d060',fontWeight:700}}>💰 Actual: {fmt(gActual)}</span>}
                                          </div>
                                        );
                                      })()}
                                    </div>
                                    {isExpGroup && (
                                      <div style={{borderTop:'1px solid rgba(123,79,166,0.35)'}}>
                                        {allPieces.length > 0 && (() => {
                                          const _visMvs  = jMoves.filter(m => m.status !== 'cancelled');
                                          const _visPcs  = _visMvs.flatMap(m => m.items || []);
                                          const _donePcs = jMoves.filter(m => m.status === 'complete').flatMap(m => m.items || []);
                                          return (
                                            <div style={{padding:'10px 12px 8px',borderBottom:'1px solid rgba(123,79,166,0.2)'}}>
                                              <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.4)',letterSpacing:'2px',marginBottom:'8px'}}>EQUIPMENT TRACKER</div>
                                              {EQ_TYPES.map(et => {
                                                const tp = _visPcs.filter(p => p.type === et.key);
                                                if (!tp.length) return null;
                                                const ta = _donePcs.filter(p => p.type === et.key).length;
                                                const pct = tp.length ? ta / tp.length : 0;
                                                const barC = pct === 1 ? '#7ecb8f' : pct > 0 ? '#c9a800' : '#4a6fa6';
                                                return (
                                                  <div key={et.key} style={{display:'flex',alignItems:'center',gap:'8px',marginBottom:'5px'}}>
                                                    <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.5)',width:'72px',flexShrink:0,letterSpacing:'0.3px'}}>{et.p.toUpperCase()}</div>
                                                    <div style={{width:'80px',height:'4px',borderRadius:'2px',background:'#2a2a2a',flexShrink:0}}>
                                                      <div style={{height:'100%',borderRadius:'2px',background:barC,width:(pct*100)+'%',transition:'width 0.3s'}} />
                                                    </div>
                                                    <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.4)',whiteSpace:'nowrap'}}>{ta} of {tp.length} on site</div>
                                                  </div>
                                                );
                                              })}
                                              <div style={{marginTop:'8px',borderTop:'1px solid rgba(255,255,255,0.05)',paddingTop:'7px'}}>
                                                {_visMvs.flatMap((m, mi) => (m.items||[]).map((it, ii) => {
                                                  const st = m.status || 'pending';
                                                  const dotC  = st==='complete' ? '#7ecb8f' : st==='in_progress' ? '#c9a800' : st==='cleared' ? '#444' : '#666';
                                                  const stLbl = st==='complete' ? 'On Site ✓' : st==='in_progress' ? 'In Transit' : st==='cleared' ? 'Cleared' : 'Pending';
                                                  return (
                                                    <div key={(it.id||it.name)+'-'+mi+'-'+ii} style={{display:'flex',alignItems:'center',gap:'6px',marginBottom:'3px',opacity:st==='cleared'?0.45:1}}>
                                                      <span style={{color:dotC,fontSize:'7px',flexShrink:0}}>●</span>
                                                      <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'#c0b8b0',flex:1,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{it.name||it.type}</span>
                                                      <span style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:dotC,background:dotC+'18',border:'1px solid '+dotC+'44',borderRadius:'3px',padding:'0 4px',whiteSpace:'nowrap',flexShrink:0}}>{stLbl}</span>
                                                      <span style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.4)',whiteSpace:'nowrap',flexShrink:0}}>Move {mi+1}{m.driverName?' — '+m.driverName:''}</span>
                                                    </div>
                                                  );
                                                }))}
                                              </div>
                                            </div>
                                          );
                                        })()}
                                        {jMoves.map((m, mIdx) => {
                                          const ms2 = moveSt(m);
                                          return (
                                            <div key={m.id} style={{borderTop:mIdx>0?'1px dashed #4a3a5a':'none',padding:'10px 12px',background:ms2.bg,opacity:ms2.op}}>
                                              {renderMoveContent(m, mIdx+1, jMoves.length)}
                                            </div>
                                          );
                                        })}
                                        {isAdminUser && (
                                          <div style={{padding:'8px 12px',borderTop:'1px dashed #4a3a5a'}}>
                                            <button onClick={()=>{ setManualTo(destId); setManualToLocked(true); setManualMoveMode('job'); setShowManualMove(true); }}
                                              style={{width:'100%',background:'transparent',border:'1px dashed #7b4fa6',borderRadius:'5px',color:'#9b6fd6',fontFamily:"'DM Mono',monospace",fontSize:'9px',padding:'7px 12px',cursor:'pointer',fontWeight:700}}>
                                              ＋ Add Move to This Job
                                            </button>
                                          </div>
                                        )}
                                        {isAdminUser && jMoves.every(m => m.status === 'complete') && !isCleared && (
                                          <div style={{padding:'8px 12px',borderTop:'1px dashed #4a3a5a'}}>
                                            <button onClick={()=>{
                                              if (!window.confirm('Mark all equipment from "' + toLabel + '" as returned to garage?\n\nThis will make them available for new moves.')) return;
                                              const _cu = (localStorage.getItem('dmc_u') || '').toLowerCase();
                                              const _now = Date.now();
                                              saveLowbedGroups(lowbedGroups.map(g =>
                                                g.jobGroupId === jobGroupId
                                                  ? { ...g, status: 'cleared', clearedAt: _now, clearedBy: _cu }
                                                  : g
                                              ));
                                            }} style={{width:'100%',background:'transparent',border:'1px solid #9b6fd6',borderRadius:'5px',color:'#9b6fd6',fontFamily:"'DM Mono',monospace",fontSize:'9px',padding:'7px 12px',cursor:'pointer',fontWeight:700}}>
                                              🧹 Clean Out — Release equipment for reassignment
                                            </button>
                                          </div>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                );
                              }
                              // single / legacy move
                              const grp = item.move;
                              const ms  = moveSt(grp);
                              return (
                                <div key={grp.id} style={{background:'#1a1a2e',border:'1px solid #4a4a6a',borderRadius:'8px',padding:'12px',boxSizing:'border-box',opacity:ms.op}}>
                                  {renderMoveContent(grp, 1, 1)}
                                </div>
                              );
                            });
                          })()}
                        </div>
                      )}
                    </>);
                  })()}
                  </>
                </div>

              </div>

              {/* Hidden devices manager */}
              {!isDriverUser && hiddenDeviceIds.size > 0 && (
                <div style={{padding:'6px 14px',borderBottom:'1px solid var(--asphalt-light)',background:'rgba(217,79,61,0.05)'}}>
                  <div style={{display:'flex',alignItems:'center',gap:'8px',flexWrap:'wrap'}}>
                    <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'rgba(217,79,61,0.8)',fontWeight:700}}>
                      🙈 {hiddenDeviceIds.size} unit{hiddenDeviceIds.size!==1?'s':''} hidden
                    </span>
                    <button onClick={() => setShowHiddenMgr(v => !v)}
                      style={{background:'none',border:'1px solid rgba(217,79,61,0.3)',borderRadius:'4px',color:'rgba(217,79,61,0.7)',
                        fontFamily:"'DM Mono',monospace",fontSize:'9px',padding:'2px 8px',cursor:'pointer'}}>
                      {showHiddenMgr ? 'Hide list ▲' : 'Restore ▾'}
                    </button>
                  </div>
                  {showHiddenMgr && (
                    <div style={{marginTop:'6px',display:'flex',flexWrap:'wrap',gap:'6px'}}>
                      {[...hiddenDeviceIds].map(id => {
                        const dev = gpsDevices.find(d => d.device_id === id);
                        const name = dev ? getDeviceName(dev) : id;
                        return (
                          <div key={id} style={{display:'inline-flex',alignItems:'center',gap:'5px',background:'rgba(217,79,61,0.1)',
                            border:'1px solid rgba(217,79,61,0.25)',borderRadius:'12px',padding:'3px 8px 3px 10px'}}>
                            <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete)'}}>{name}</span>
                            <button onClick={() => restoreDevice(id)}
                              title="Restore this unit"
                              style={{background:'none',border:'none',color:'#7ecb8f',fontFamily:"'DM Mono',monospace",
                                fontSize:'9px',fontWeight:700,cursor:'pointer',padding:'0',lineHeight:1}}>↩ restore</button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* Unassigned Devices toggle for nightmare57 mobile */}
              {/* Daily Haul toggle for igiron mobile */}
              {hdMobile && isIgiron && (
                <div
                  onClick={() => setHdHaulOpen(v => !v)}
                  style={{display:'flex',alignItems:'center',justifyContent:'space-between',padding:'10px 14px',borderBottom:'1px solid var(--asphalt-light)',cursor:'pointer',userSelect:'none',background:'var(--asphalt)'}}>
                  <span style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'14px',letterSpacing:'2px',color:'#a78bfa'}}>📋 Daily Haul Assignment</span>
                  <span style={{color:'var(--concrete-dim)',fontSize:'10px'}}>{hdHaulOpen ? '▼' : '▶'}</span>
                </div>
              )}
              {hdMobile && isIgiron && hdHaulOpen && (
                <div style={{padding:'12px 14px',borderBottom:'1px solid var(--asphalt-light)'}}>
                  <DailyHaulWidget driverKey="igiron" />
                </div>
              )}

              {/* ATow mobile lowbed card */}
              {hdMobile && isATow && (() => {
                const _rL = (val) => { if (!val) return '—'; if (val==='__garage__') return 'Garage'; const job=jobList.find(j=>String(j.id)===String(val)||String(j.num)===String(val)); if (job) return (job.num||job.id)+(job.name?' — '+job.name:''); if (/^\d{10,}$/.test(String(val))) return 'Job '+String(val); return val; };
                const _si2 = (s) => { if (s==='complete') return {label:'Complete',color:'#7ecb8f',bg:'rgba(126,203,143,0.12)',border:'rgba(126,203,143,0.3)'}; if (s==='in_progress') return {label:'In Progress',color:'#5ab4f5',bg:'rgba(90,180,245,0.12)',border:'rgba(90,180,245,0.3)'}; if (s==='cancelled') return {label:'Cancelled',color:'#d94f3d',bg:'rgba(217,79,61,0.12)',border:'rgba(217,79,61,0.3)'}; return {label:'Pending',color:'#f5c518',bg:'rgba(245,197,24,0.12)',border:'rgba(245,197,24,0.3)'}; };
                const atowMoves2 = lowbedGroups.filter(g=>g.manual===true&&!g.deviceId&&(g.driverName==='ATow'||g.driverName==="Andy's Towing"));
                return (<div style={{borderTop:'1px solid var(--asphalt-light)',padding:'12px 14px'}}>
                  <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'14px',letterSpacing:'2px',color:'#a78bfa',marginBottom:'10px'}}>🚚 YOUR ASSIGNED MOVES</div>
                  {atowMoves2.length === 0 ? (
                    <div style={{display:'flex',flexDirection:'column',alignItems:'center',padding:'24px 0',gap:'6px'}}>
                      <span style={{fontSize:'24px',opacity:0.35}}>🚛</span>
                      <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'rgba(155,148,136,0.5)',textAlign:'center'}}>No moves currently assigned to Andy's Towing</div>
                    </div>
                  ) : atowMoves2.map(grp => {
                    const si=_si2(grp.status||'pending'); const isExp=expandedMoves.has(grp.id);
                    const toggleExp=()=>setExpandedMoves(prev=>{const n=new Set(prev);n.has(grp.id)?n.delete(grp.id):n.add(grp.id);return n;});
                    return (<div key={grp.id} style={{background:'rgba(20,20,35,0.8)',border:'1px solid rgba(90,180,245,0.15)',borderRadius:'7px',overflow:'hidden',marginBottom:'6px'}}>
                      <div onClick={toggleExp} style={{display:'flex',alignItems:'center',gap:'6px',padding:'8px 10px',cursor:'pointer',userSelect:'none'}}>
                        {grp.date && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.55)',flexShrink:0}}>{grp.date}</span>}
                        <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'#c0d8f0',flex:1,minWidth:0,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{_rL(grp.from)} → {_rL(grp.to)}</span>
                        <div style={{flexShrink:0,padding:'1px 6px',borderRadius:'8px',background:si.bg,border:'1px solid '+si.border,fontFamily:"'DM Mono',monospace",fontSize:'7px',fontWeight:700,color:si.color}}>{si.label}</div>
                        <span style={{flexShrink:0,color:'rgba(155,148,136,0.4)',fontSize:'9px',display:'inline-block',transform:isExp?'rotate(180deg)':'rotate(0)',transition:'transform 0.15s'}}>▼</span>
                      </div>
                      {isExp && (<div style={{borderTop:'1px solid rgba(90,180,245,0.1)',padding:'8px 10px',display:'flex',flexDirection:'column',gap:'6px'}}>
                        <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#c0d8f0'}}>{_rL(grp.from)} → {_rL(grp.to)}</div>
                        {(grp.items||[]).map(it=><div key={it.id} style={{display:'flex',alignItems:'center',gap:'5px',padding:'2px 4px'}}><span style={{fontSize:'10px'}}>{EQ_ICONS[it.type]||'📦'}</span><span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'#c0d8f0'}}>{it.name||it.type}</span></div>)}
                        {grp.notes && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.6)',fontStyle:'italic'}}>📝 {grp.notes}</div>}
                        {grp.deadline && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'#c0392b',fontWeight:700}}>⚠ Due {new Date(grp.deadline).toLocaleDateString('en-US',{month:'short',day:'numeric'})}</div>}
                      </div>)}
                    </div>);
                  })}
                </div>);
              })()}

              {hdMobile && !isATow && gpsDevices.length > 0 && (
                <div
                  onClick={() => setHdDevicesOpen(v => !v)}
                  style={{display:'flex',alignItems:'center',justifyContent:'space-between',padding:'10px 14px',borderBottom:'1px solid var(--asphalt-light)',cursor:'pointer',userSelect:'none',background:'var(--asphalt)'}}>
                  <span style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'14px',letterSpacing:'2px',color:'var(--stripe)'}}>📡 Unassigned Devices</span>
                  <span style={{color:'var(--concrete-dim)',fontSize:'10px'}}>{hdDevicesOpen ? '▼' : '▶'}</span>
                </div>
              )}

              {/* Legend */}
              {!gpsLoading && gpsDevices.length > 0 && (!hdMobile || hdDevicesOpen) && (
                <div style={{display:'flex',gap:'14px',padding:'7px 14px',borderBottom:'1px solid var(--asphalt-light)'}}>
                  <div style={{display:'flex',alignItems:'center',gap:'5px',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)'}}>
                    <div style={{width:'8px',height:'8px',borderRadius:'50%',background:'#7ecb8f',border:'2px solid #f5c518',flexShrink:0}}></div> Stopped / Idle
                  </div>
                  <div style={{display:'flex',alignItems:'center',gap:'5px',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)'}}>
                    <div style={{width:'8px',height:'8px',borderRadius:'50%',background:'#5ab4f5',border:'2px solid #5ab4f5',flexShrink:0}}></div> Moving
                  </div>
                  <div style={{display:'flex',alignItems:'center',gap:'5px',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)'}}>
                    <div style={{width:'8px',height:'8px',borderRadius:'50%',background:'var(--red)',border:'2px solid var(--red)',flexShrink:0}}></div> Inactive 24h+
                  </div>
                  <div style={{display:'flex',alignItems:'center',gap:'5px',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)'}}>
                    <div style={{width:'8px',height:'8px',borderRadius:'2px',background:'#a78bfa',border:'2px solid #c4b5fd',flexShrink:0,transform:'rotate(45deg)'}}></div> Job Site
                  </div>
                  <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)',marginLeft:'auto'}}>
                    {lastRefresh ? `Updated ${lastRefresh.toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'})} · auto-refresh 5m` : 'Tap a pin for details'}
                  </div>
                </div>
              )}

              {/* Device list — grouped by OneStepGPS group */}
              {!isATow && (!hdMobile || hdDevicesOpen) && (() => {
                const visibleDevices = gpsDevices.filter(d => !hiddenDeviceIds.has(d.device_id));
                const groupMap = {};
                visibleDevices.forEach(dev => {
                  getDeviceGroupLabels(dev).forEach(label => {
                    if (!groupMap[label]) groupMap[label] = [];
                    groupMap[label].push(dev);
                  });
                });
                const groupEntries = Object.entries(groupMap).sort((a, b) => {
                  // 'Unassigned Devices' always last
                  if (a[0] === 'Unassigned Devices') return 1;
                  if (b[0] === 'Unassigned Devices') return -1;
                  return a[0].localeCompare(b[0]);
                });

                return groupEntries.map(([groupLabel, devices]) => {
                  const isCollapsed = collapsedGroups[groupLabel];
                  const staleCount = devices.filter(isDeviceStale).length;
                  const movingCount = devices.filter(d => getDeviceStatus(d).label.startsWith('Moving')).length;
                  return (
                    <div key={groupLabel}>
                      {/* Group header */}
                      <div
                        onClick={() => toggleGroup(groupLabel)}
                        style={{display:'flex',alignItems:'center',justifyContent:'space-between',padding:'7px 14px',background:'var(--asphalt)',borderBottom:'1px solid var(--asphalt-light)',cursor:'pointer',userSelect:'none'}}
                      >
                        <div style={{display:'flex',alignItems:'center',gap:'8px'}}>
                          <span style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'13px',letterSpacing:'2px',color:'var(--stripe)'}}>{groupLabel}</span>
                          <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)',background:'rgba(155,148,136,0.1)',border:'1px solid rgba(155,148,136,0.2)',borderRadius:'10px',padding:'1px 7px'}}>{devices.length} units</span>
                          {movingCount > 0 && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#5ab4f5',background:'rgba(90,180,245,0.1)',border:'1px solid rgba(90,180,245,0.25)',borderRadius:'10px',padding:'1px 7px'}}>● {movingCount} moving</span>}
                          {staleCount > 0 && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--red)',background:'rgba(217,79,61,0.1)',border:'1px solid rgba(217,79,61,0.25)',borderRadius:'10px',padding:'1px 7px'}}>⚠ {staleCount} inactive</span>}
                        </div>
                        <span style={{color:'var(--concrete-dim)',fontSize:'10px'}}>{isCollapsed ? '▶' : '▼'}</span>
                      </div>

                      {/* Devices in group */}
                      {!isCollapsed && devices.map(dev => {
                        const st = getDeviceStatus(dev);
                        const addr = getDeviceAddress(dev);
                        const updated = getDeviceUpdated(dev);
                        const num = getDeviceEquipNum(dev);
                        const isMoving = st.label.startsWith('Moving');
                        const stale = isDeviceStale(dev);
                        const jobMatch = deviceJobMap[dev.device_id];
                        const devGrp = lowbedGroups.find(g => g.deviceId === dev.device_id);
                        const devChips = devGrp ? devGrp.items : [];
                        return (
                          <div key={dev.device_id} style={{borderBottom:'1px solid var(--asphalt-light)',background:stale?'rgba(217,79,61,0.04)':'transparent'}}>
                            {/* Single device row — chips inline before status */}
                            <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',padding:'8px 14px 8px 22px',gap:'8px'}}>
                              {/* Left: dot + name/details */}
                              <div style={{display:'flex',alignItems:'center',gap:'9px',flex:1,minWidth:0}}>
                                <div style={{width:'7px',height:'7px',borderRadius:'50%',flexShrink:0,
                                  background:stale?'var(--red)':isMoving?'#5ab4f5':'#7ecb8f',
                                  boxShadow:stale?'0 0 5px rgba(217,79,61,0.5)':isMoving?'0 0 5px rgba(90,180,245,0.5)':'0 0 5px rgba(126,203,143,0.5)'
                                }}></div>
                                <div style={{flex:1,minWidth:0}}>
                                  <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,color:'var(--white)',display:'flex',alignItems:'center',gap:'6px',flexWrap:'wrap'}}>
                                    {num && <span style={{color:'var(--stripe)'}}>{num}</span>}
                                    {getDeviceName(dev)}
                                    {stale && <span style={{fontSize:'8px',fontWeight:700,padding:'1px 5px',borderRadius:'8px',background:'rgba(217,79,61,0.15)',color:'var(--red)',border:'1px solid rgba(217,79,61,0.3)'}}>⚠ Inactive 24h+</span>}
                                  </div>
                                  {jobMatch && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'#7ecb8f',marginTop:'1px'}}>📍 On site: {jobMatch.jobNum ? jobMatch.jobNum + ' · ' : ''}{jobMatch.jobName} ({jobMatch.distMiles} mi)</div>}
                                  {addr && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{addr}</div>}
                                  {updated && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:stale?'rgba(217,79,61,0.6)':'rgba(155,148,136,0.6)'}}>Last seen: {updated}</div>}
                                </div>
                              </div>
                              {/* Center: equipment chips inline */}
                              {devChips.length > 0 &&
                                <div style={{display:'flex',flexWrap:'wrap',gap:'4px',alignItems:'center',flexShrink:0,maxWidth:'40%'}}>
                                  {devChips.map(chip => (
                                    <button key={chip.id}
                                      onClick={() => { try { window.parent.openEquipmentDetail(chip.id); } catch(e) {} }}
                                      style={{display:'inline-flex',alignItems:'center',gap:'4px',
                                        background:'rgba(245,197,24,0.1)',border:'1px solid rgba(245,197,24,0.35)',
                                        borderRadius:'10px',padding:'2px 7px 2px 4px',cursor:'pointer',
                                        fontFamily:"'DM Mono',monospace",fontSize:'9px',fontWeight:700,
                                        color:'var(--stripe)',whiteSpace:'nowrap',lineHeight:1.3,transition:'background 0.12s'}}
                                      onMouseEnter={e => e.currentTarget.style.background='rgba(245,197,24,0.2)'}
                                      onMouseLeave={e => e.currentTarget.style.background='rgba(245,197,24,0.1)'}>
                                      <span style={{fontSize:'11px'}}>{EQ_ICONS[chip.type] || '📦'}</span>
                                      {chip.name}
                                    </button>
                                  ))}
                                  {isAdminUser &&
                                    <button onClick={() => { try { setFleetItems(JSON.parse(localStorage.getItem('dmc_fleet')||'[]').filter(e=>e.active!==false)); } catch(e){} setPickerDeviceId(dev.device_id); setPickerSearch(''); }}
                                      style={{display:'inline-flex',alignItems:'center',justifyContent:'center',width:'20px',height:'20px',
                                        background:'rgba(245,197,24,0.06)',border:'1px dashed rgba(245,197,24,0.3)',borderRadius:'10px',
                                        color:'var(--stripe)',fontSize:'13px',fontWeight:700,cursor:'pointer',lineHeight:1,flexShrink:0}}
                                      title="Add more equipment">+</button>}
                                </div>}
                              {/* Right: status badge + action buttons */}
                              <div style={{display:'flex',alignItems:'center',gap:'6px',flexShrink:0}}>
                                <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',fontWeight:700,padding:'3px 8px',borderRadius:'10px',
                                  background:stale?'rgba(217,79,61,0.12)':isMoving?'rgba(90,180,245,0.12)':'rgba(126,203,143,0.12)',
                                  color:stale?'var(--red)':isMoving?'#5ab4f5':'#7ecb8f',
                                  border:`1px solid ${stale?'rgba(217,79,61,0.3)':isMoving?'rgba(90,180,245,0.3)':'rgba(126,203,143,0.3)'}`}}>
                                  {stale ? 'No Signal' : st.label}
                                </span>
                                {isAdminUser && devChips.length === 0 &&
                                  <button onClick={() => { try { setFleetItems(JSON.parse(localStorage.getItem('dmc_fleet')||'[]').filter(e=>e.active!==false)); } catch(e){} setPickerDeviceId(dev.device_id); setPickerSearch(''); }}
                                    style={{background:'rgba(245,197,24,0.12)',border:'1px solid rgba(245,197,24,0.35)',borderRadius:'4px',
                                      color:'var(--stripe)',fontFamily:"'DM Mono',monospace",fontSize:'11px',fontWeight:700,
                                      padding:'3px 8px',cursor:'pointer',lineHeight:1}} title="Add equipment to this lowbed">+</button>}
                                {isAdminUser &&
                                  <button onClick={() => hideDevice(dev.device_id, getDeviceName(dev))}
                                    title="Remove this GPS unit from Heimdall"
                                    style={{background:'rgba(217,79,61,0.08)',border:'1px solid rgba(217,79,61,0.3)',borderRadius:'4px',
                                      color:'rgba(217,79,61,0.7)',fontFamily:"'DM Mono',monospace",fontSize:'11px',fontWeight:700,
                                      padding:'3px 7px',cursor:'pointer',lineHeight:1,transition:'all 0.15s'}}
                                    onMouseEnter={e=>{e.currentTarget.style.background='rgba(217,79,61,0.2)';e.currentTarget.style.color='var(--red)';}}
                                    onMouseLeave={e=>{e.currentTarget.style.background='rgba(217,79,61,0.08)';e.currentTarget.style.color='rgba(217,79,61,0.7)';}}>
                                    🗑
                                  </button>}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  );
                });
              })()}

              </div>
            </div>

            {/* ── RIGHT COLUMN: for isDesktopUser → schedule/hours + KPI strip; for others → standard ── */}
            {isDesktopUser && !isAdminUser && !isNightmare57 && !isATow && !hdMobile && (() => {
              return (
                <div style={{flex:'0 0 35%',maxWidth:'35%',minWidth:'240px',overflowY:'auto',padding:'14px',display:'flex',flexDirection:'column',gap:'14px',boxSizing:'border-box',order:2}}>

                  {/* Intel summary */}
                  {(planResults.length > 0 || intelResults.length > 0) && (
                    <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-3 flex gap-4">
                      <div className="text-center">
                        <div className="text-xl font-bold text-yellow-700">{planResults.length}</div>
                        <div className="text-xs text-gray-600">Plans analyzed</div>
                      </div>
                      <div className="text-center">
                        <div className="text-xl font-bold text-yellow-700">{intelResults.length}</div>
                        <div className="text-xs text-gray-600">Field intel reports</div>
                      </div>
                      <div className="flex-1 flex items-center justify-end gap-2">
                        <button onClick={() => setTab('Field Intel')} className="text-xs text-yellow-700 font-semibold border border-yellow-300 px-2 py-1 rounded hover:bg-yellow-100">View Field Intel</button>
                      </div>
                    </div>
                  )}

                  {/* Daily Haul Assignment — Ingrid only */}
                  {isIgiron && <DailyHaulWidget driverKey="igiron" />}

                </div>
              );
            })()}

            {/* ── ATow right column — assigned lowbed moves only, read-only ── */}
            {isATow && !hdMobile && (() => {
              const _resolveLoc = (val) => {
                if (!val) return '—';
                if (val === '__garage__') return 'Garage';
                const job = jobList.find(j => String(j.id)===String(val)||String(j.num)===String(val));
                if (job) return (job.num||job.id)+(job.name?' — '+job.name:'');
                if (/^\d{10,}$/.test(String(val))) return 'Job '+String(val);
                return val;
              };
              const _si = (s) => {
                if (s==='complete')    return {label:'Complete',    color:'#7ecb8f',bg:'rgba(126,203,143,0.12)',border:'rgba(126,203,143,0.3)'};
                if (s==='in_progress') return {label:'In Progress', color:'#5ab4f5',bg:'rgba(90,180,245,0.12)', border:'rgba(90,180,245,0.3)' };
                if (s==='cancelled')   return {label:'Cancelled',   color:'#d94f3d',bg:'rgba(217,79,61,0.12)',  border:'rgba(217,79,61,0.3)'  };
                return                        {label:'Pending',     color:'#f5c518',bg:'rgba(245,197,24,0.12)', border:'rgba(245,197,24,0.3)' };
              };
              const atowMoves = lowbedGroups.filter(g => g.manual===true && !g.deviceId && (g.driverName==='ATow'||g.driverName==="Andy's Towing"));
              return (
                <div style={{flex:'0 0 50%',maxWidth:'50%',minWidth:'260px',overflowY:'auto',padding:'14px',boxSizing:'border-box',order:2}}>
                  <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'14px',letterSpacing:'2px',color:'#a78bfa',marginBottom:'12px'}}>🚚 YOUR ASSIGNED MOVES</div>
                  {atowMoves.length === 0 ? (
                    <div style={{display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',padding:'32px 0',gap:'8px'}}>
                      <span style={{fontSize:'28px',opacity:0.35}}>🚛</span>
                      <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'rgba(155,148,136,0.5)',textAlign:'center'}}>No moves currently assigned to Andy's Towing</div>
                    </div>
                  ) : (
                    <div style={{display:'flex',flexDirection:'column',gap:'6px'}}>
                      {atowMoves.map(grp => {
                        const isExp = expandedMoves.has(grp.id);
                        const si = _si(grp.status||'pending');
                        const eqCount = (grp.items||[]).length;
                        const toggleExp = () => setExpandedMoves(prev => { const n=new Set(prev); n.has(grp.id)?n.delete(grp.id):n.add(grp.id); return n; });
                        return (
                          <div key={grp.id} style={{background:'rgba(20,20,35,0.8)',border:'1px solid rgba(90,180,245,0.15)',borderRadius:'7px',overflow:'hidden'}}>
                            <div onClick={toggleExp} style={{display:'flex',alignItems:'center',gap:'6px',padding:'8px 10px',cursor:'pointer',userSelect:'none'}}>
                              {grp.date && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.55)',flexShrink:0,minWidth:'58px'}}>{grp.date}</span>}
                              <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'#c0d8f0',flex:1,minWidth:0,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{_resolveLoc(grp.from)} → {_resolveLoc(grp.to)}</span>
                              <span style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.45)',flexShrink:0}}>{eqCount} pc{eqCount!==1?'s':''}</span>
                              <div style={{flexShrink:0,padding:'1px 6px',borderRadius:'8px',background:si.bg,border:'1px solid '+si.border,fontFamily:"'DM Mono',monospace",fontSize:'7px',fontWeight:700,color:si.color,whiteSpace:'nowrap'}}>{si.label}</div>
                              <span style={{flexShrink:0,color:'rgba(155,148,136,0.4)',fontSize:'9px',display:'inline-block',transform:isExp?'rotate(180deg)':'rotate(0)',transition:'transform 0.15s'}}>▼</span>
                            </div>
                            {isExp && (
                              <div style={{borderTop:'1px solid rgba(90,180,245,0.1)',padding:'10px 12px',display:'flex',flexDirection:'column',gap:'8px'}}>
                                <div style={{display:'flex',alignItems:'center',gap:'6px',flexWrap:'wrap'}}>
                                  <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.45)'}}>ROUTE</span>
                                  <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#c0d8f0'}}>{_resolveLoc(grp.from)} → {_resolveLoc(grp.to)}</span>
                                  {grp.date && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.4)',marginLeft:'auto'}}>{grp.date}</span>}
                                </div>
                                {(grp.items||[]).length > 0 && (
                                  <div style={{display:'flex',flexDirection:'column',gap:'3px'}}>
                                    <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.45)',marginBottom:'2px'}}>EQUIPMENT ({eqCount})</div>
                                    {(grp.items||[]).map(it => (
                                      <div key={it.id} style={{display:'flex',alignItems:'center',gap:'6px',padding:'3px 6px',borderRadius:'4px',background:'rgba(255,255,255,0.03)'}}>
                                        <span style={{fontSize:'10px'}}>{EQ_ICONS[it.type]||'📦'}</span>
                                        <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'#c0d8f0',flex:1}}>{it.name||it.type}</span>
                                        <span style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.35)'}}>{it.type}</span>
                                      </div>
                                    ))}
                                  </div>
                                )}
                                {grp.notes && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.6)',fontStyle:'italic'}}>📝 {grp.notes}</div>}
                                {grp.deadline && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'#c0392b',fontWeight:700}}>⚠ Due {new Date(grp.deadline).toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'})}</div>}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })()}

            {!isDesktopUser && <div style={{flex:'1 1 42%',minWidth:'260px',overflowY:'auto',padding:'16px',display:'flex',flexDirection:'column',gap:'12px',boxSizing:'border-box',order:2}}>
            {true && (
            <div className="grid grid-cols-2 gap-3">
              {[
                { label: "Equipment Units", val: gpsDevices.length, sub: gpsLoading ? 'Loading GPS…' : gpsHibernated ? '❄️ Fleet hibernated' : `${gpsDevices.filter(d=>isDeviceStale(d)).length} inactive 24h+ · ${gpsDevices.filter(d=>{const s=getDeviceStatus(d);return s.label.startsWith('Moving');}).length} moving`, color: "bg-blue-50 border-blue-200" },
                { label: "Active Jobs", val: mockJobs.length, sub: `${mockJobs.filter(j=>j.status==="Needs Move").length} need moves`, color: "bg-yellow-50 border-yellow-200" },
                { label: "Dispatches Ready", val: dispatches.length, sub: `${dispatches.filter(d=>d.status==="Approved").length} approved`, color: "bg-green-50 border-green-200" },
                { label: "Conflicts", val: conflicts.length, sub: `${conflicts.filter(c=>c.severity==="High").length} high priority`, color: "bg-red-50 border-red-200" },
              ].map(c => (
                <div key={c.label} className={`rounded-lg border p-3 ${c.color}`}>
                  <div className="text-2xl font-bold text-gray-800">{c.val}</div>
                  <div className="text-xs font-semibold text-gray-600">{c.label}</div>
                  <div className="text-xs text-gray-500">{c.sub}</div>
                </div>
              ))}
            </div>
            )}

            {/* Intel summary */}
            {(planResults.length > 0 || intelResults.length > 0) && (
              <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-3 flex gap-4">
                <div className="text-center">
                  <div className="text-xl font-bold text-yellow-700">{planResults.length}</div>
                  <div className="text-xs text-gray-600">Plans analyzed</div>
                </div>
                <div className="text-center">
                  <div className="text-xl font-bold text-yellow-700">{intelResults.length}</div>
                  <div className="text-xs text-gray-600">Field intel reports</div>
                </div>
                <div className="flex-1 flex items-center justify-end gap-2">
                  <button onClick={() => setTab('Field Intel')} className="text-xs text-yellow-700 font-semibold border border-yellow-300 px-2 py-1 rounded hover:bg-yellow-100">View Field Intel</button>
                </div>
              </div>
            )}

            {/* Lowbed Moves card */}
            {lowbedPlan && lowbedPlan.jobs && lowbedPlan.jobs.length > 0 && (() => {
              // Build "moves in progress" list across all jobs
              const inProgress = [];
              lowbedPlan.jobs.forEach((job, ji) => {
                (job.moves || []).forEach((mv, mi) => {
                  if (mv.status !== 'complete') {
                    inProgress.push({ job, moveIdx: mi + 1, move: mv });
                  }
                });
              });

              // Build per-job equipment status
              const jobStatuses = lowbedPlan.jobs.map(job => {
                const onSiteNames = new Set();
                (job.moves || []).forEach(mv => {
                  if (mv.status === 'complete') {
                    (mv.equipment || []).forEach(eq => eq.name && onSiteNames.add(eq.name));
                  }
                });
                // Group allEquipment by type
                const byType = {};
                (job.allEquipment || []).forEach(eq => {
                  const t = eq.type || 'other';
                  if (!byType[t]) byType[t] = [];
                  byType[t].push({ ...eq, onSite: onSiteNames.has(eq.name) });
                });
                return { job, byType };
              });

              return (
                <div style={{background:'#1a1a2e',borderRadius:'10px',border:'1px solid rgba(90,180,245,0.25)',padding:'12px',marginBottom:'4px'}}>
                  <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'15px',letterSpacing:'2px',color:'#5ab4f5',marginBottom:'10px'}}>
                    🚚 LOWBED MOVES
                  </div>
                  <div style={{display:'flex',gap:'10px'}}>

                    {/* LEFT — Moves In Progress */}
                    <div style={{flex:'0 0 48%',minWidth:0}}>
                      <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#7ecb8f',letterSpacing:'1px',marginBottom:'7px',textTransform:'uppercase'}}>
                        Moves In Progress
                      </div>
                      {inProgress.length === 0 ? (
                        <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'rgba(155,148,136,0.6)',textAlign:'center',padding:'16px 0'}}>
                          All moves complete ✓
                        </div>
                      ) : (
                        <div style={{display:'flex',flexDirection:'column',gap:'6px'}}>
                          {inProgress.map((item, idx) => (
                            <div key={idx} style={{background:'rgba(90,180,245,0.06)',borderRadius:'6px',border:'1px solid rgba(90,180,245,0.15)',padding:'7px 9px'}}>
                              <div style={{display:'flex',justifyContent:'space-between',alignItems:'flex-start',marginBottom:'4px'}}>
                                <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#5ab4f5',fontWeight:'bold'}}>
                                  {item.job.jobName || item.job.jobNum || 'Job'} · Move {item.moveIdx}
                                </div>
                                <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color: item.move.assignedDriver ? '#7ecb8f' : 'rgba(155,148,136,0.7)',whiteSpace:'nowrap',marginLeft:'6px'}}>
                                  {item.move.assignedDriver || '⚠ Unassigned'}
                                </div>
                              </div>
                              <div style={{display:'flex',flexWrap:'wrap',gap:'3px',marginBottom: item.move.deadline ? '5px' : '0'}}>
                                {(item.move.equipment || []).map((eq, ei) => (
                                  <span key={ei} style={{background:'rgba(90,180,245,0.12)',border:'1px solid rgba(90,180,245,0.2)',borderRadius:'3px',padding:'1px 5px',fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'#c0d8f0'}}>
                                    {EQ_ICONS[eq.type] || '📦'} {eq.name || eq.type}
                                  </span>
                                ))}
                              </div>
                              {item.move.deadline && (
                                <span style={{display:'inline-flex',alignItems:'center',gap:'4px',background:'#fff',border:'2px solid #c0392b',borderRadius:'5px',padding:'2px 7px',fontFamily:"'DM Mono',monospace",fontSize:'8px',fontWeight:700,color:'#c0392b'}}>
                                  ⚠ By {new Date(item.move.deadline).toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'})} {new Date(item.move.deadline).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'})}
                                </span>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Divider */}
                    <div style={{width:'1px',background:'rgba(90,180,245,0.18)',flexShrink:0,margin:'0 2px'}}></div>

                    {/* RIGHT — Jobs Equipment Status */}
                    <div style={{flex:1,minWidth:0}}>
                      <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#e8a94c',letterSpacing:'1px',marginBottom:'7px',textTransform:'uppercase'}}>
                        Jobs — Equipment Status
                      </div>
                      <div style={{display:'flex',flexDirection:'column',gap:'8px'}}>
                        {jobStatuses.map(({ job, byType }, ji) => (
                          <div key={ji} style={{background:'rgba(232,169,76,0.05)',borderRadius:'6px',border:'1px solid rgba(232,169,76,0.15)',padding:'7px 9px'}}>
                            <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#e8a94c',fontWeight:'bold',marginBottom:'5px'}}>
                              {job.jobName || job.jobNum || ('Job ' + (ji + 1))}
                            </div>
                            {Object.keys(byType).length === 0 ? (
                              <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'rgba(155,148,136,0.5)'}}>No equipment assigned</div>
                            ) : (
                              <div style={{display:'flex',flexDirection:'column',gap:'4px'}}>
                                {Object.entries(byType).map(([type, items]) => (
                                  <div key={type}>
                                    <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.6)',marginBottom:'2px',textTransform:'capitalize'}}>
                                      {EQ_ICONS[type] || '📦'} {type.replace(/_/g,' ')}
                                    </div>
                                    <div style={{display:'flex',flexWrap:'wrap',gap:'3px'}}>
                                      {items.map((eq, ei) => (
                                        <span key={ei} style={{
                                          background: eq.onSite ? 'rgba(126,203,143,0.12)' : 'rgba(90,180,245,0.1)',
                                          border: eq.onSite ? '1px solid rgba(126,203,143,0.3)' : '1px solid rgba(90,180,245,0.2)',
                                          borderRadius:'3px',padding:'1px 5px',
                                          fontFamily:"'DM Mono',monospace",fontSize:'8px',
                                          color: eq.onSite ? '#7ecb8f' : '#5ab4f5'
                                        }}>
                                          {eq.onSite ? '✓' : '⏳'} {eq.name || eq.type}
                                        </span>
                                      ))}
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>

                  </div>
                </div>
              );
            })()}

            {/* Job cards */}
            <div className="bg-white rounded-lg border p-3">
              <div className="font-semibold text-sm text-gray-700 mb-2">Jobs — Tap for Aerial View</div>
              <div className="space-y-3">
                {mockJobs.map(job => (
                  <div key={job.id} className="border rounded-lg overflow-hidden">
                    <div
                      className="flex items-center justify-between px-3 py-2 bg-gray-50 cursor-pointer active:bg-gray-100 transition-colors"
                      onClick={() => setSelectedJob(selectedJob === job.id ? null : job.id)}
                    >
                      <div>
                        <div className="text-xs font-bold text-gray-800">{job.id} · {job.name}</div>
                        <div className="text-xs text-gray-500">{job.address}</div>
                        <div className="text-xs text-gray-400">Start: {job.startDate}</div>
                      </div>
                      <div className="flex flex-col items-end gap-1">
                        <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${statusColor(job.status)}`}>{job.status}</span>
                        <span className="text-xs text-gray-400">{selectedJob === job.id ? "▲" : "▼"}</span>
                      </div>
                    </div>
                    {selectedJob === job.id && (
                      <div className="p-2 bg-white">
                        <div className="text-xs text-gray-500 mb-1.5">
                          Equipment needed: {job.equipmentNeeded.map(eqId => {
                            // Look up by equipNum assigned in the name editor
                            const dev = gpsDevices.find(d => (equipNameMap[d.device_id]||{}).equipNum === eqId);
                            if (dev) return (equipNameMap[dev.device_id]||{}).customName || dev.display_name || eqId;
                            return eqId;
                          }).join(", ")}
                        </div>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>

            {/* Move History */}
            <div className="bg-white rounded-lg border p-3">
              <div className="font-semibold text-sm text-gray-700 mb-2">Recent Move History</div>
              {mockMoveHistory.map((m, i) => (
                <div key={i} className="flex items-start justify-between py-1.5 border-b last:border-0 gap-2">
                  <div>
                    <div className="text-xs font-semibold text-gray-800">{m.eq} · {m.driver}</div>
                    <div className="text-xs text-gray-500">{m.from} → {m.to}</div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="text-xs font-medium text-gray-700">{m.miles} mi</div>
                    <div className="text-xs text-gray-400">{m.date} · {m.duration}</div>
                  </div>
                </div>
              ))}
            </div>

            </div>}
          </div>
        )}

        {/* ════ MIX TRUCK DRIVER DASHBOARD ════ */}
        {tab === "Dashboard" && isDriverUser && !isDesktopUser && isMixTruckDriver && (() => {
          const driverUsername = (localStorage.getItem('dmc_u') || '').toLowerCase();
          const MT_NAMES = { 'field2':'Field 2','field3':'Field 3','field4':'Field 4','field5':'Field 5','igiron':'Ingrid' };
          const driverDisplay = MT_NAMES[driverUsername] || driverUsername;
          const todayStr = new Date().toISOString().split('T')[0];

          // Build Mon–Sun of current week
          const getWeekDays = () => {
            const today = new Date();
            const dow = today.getDay();
            const mon = new Date(today);
            mon.setDate(today.getDate() - (dow === 0 ? 6 : dow - 1));
            return Array.from({length:7}, (_, i) => {
              const d = new Date(mon); d.setDate(mon.getDate() + i);
              return d.toISOString().split('T')[0];
            });
          };
          const weekDays = getWeekDays();
          const DAY_LABELS = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];

          // For each day, collect all non-blank schedule blocks
          const dayBlocks = weekDays.map(dateKey => {
            const day = schedData[dateKey] || {};
            const slots = [];
            ['top','bottom'].forEach(s => { if (day[s] && day[s].type && day[s].type !== 'blank' && (day[s].fields?.jobName || day[s].fields?.jobNum)) slots.push(day[s]); });
            (day.extras || []).forEach(e => { if (e.data && e.data.type && e.data.type !== 'blank' && (e.data.fields?.jobName || e.data.fields?.jobNum)) slots.push(e.data); });
            return { dateKey, slots };
          });

          // Slips already submitted today
          const todaySlips = mixSlips.filter(s => s.date === todayStr && s.driverUsername === driverUsername);

          const slipChip = (label, val) => val ? (
            <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.7)',background:'rgba(255,255,255,0.04)',borderRadius:'3px',padding:'1px 5px',border:'1px solid rgba(255,255,255,0.08)'}}>
              {label}: {val}
            </span>
          ) : null;

          return (
            <div style={{padding:'16px',maxWidth:'700px',margin:'0 auto'}}>
              {/* Driver header */}
              <div style={{background:'rgba(126,203,143,0.06)',border:'1px solid rgba(126,203,143,0.2)',borderRadius:'10px',padding:'14px 18px',marginBottom:'16px',display:'flex',alignItems:'center',justifyContent:'space-between'}}>
                <div>
                  <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'20px',letterSpacing:'2px',color:'#7ecb8f'}}>🚛 MIX TRUCK DASHBOARD</div>
                  <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'rgba(155,148,136,0.7)',marginTop:'2px'}}>
                    Logged in as <span style={{color:'var(--white)'}}>{driverDisplay}</span> · Mix Truck Driver
                  </div>
                </div>
                {todaySlips.length > 0 && (
                  <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#7ecb8f',background:'rgba(126,203,143,0.1)',border:'1px solid rgba(126,203,143,0.25)',borderRadius:'8px',padding:'4px 10px',textAlign:'center'}}>
                    {todaySlips.length} slip{todaySlips.length!==1?'s':''}<br/>today
                  </div>
                )}
              </div>

              {/* Week strip */}
              <div style={{display:'flex',gap:'4px',marginBottom:'14px',overflowX:'auto',paddingBottom:'4px'}}>
                {weekDays.map((dk, i) => {
                  const isToday = dk === todayStr;
                  const hasJobs = dayBlocks[i].slots.length > 0;
                  return (
                    <div key={dk} style={{flexShrink:0,textAlign:'center',padding:'5px 8px',borderRadius:'6px',minWidth:'44px',
                      background: isToday ? 'rgba(126,203,143,0.15)' : 'rgba(255,255,255,0.03)',
                      border: isToday ? '1px solid rgba(126,203,143,0.4)' : '1px solid rgba(255,255,255,0.07)'}}>
                      <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color: isToday ? '#7ecb8f' : 'rgba(155,148,136,0.5)',fontWeight:700}}>{DAY_LABELS[i]}</div>
                      <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color: isToday ? 'var(--white)' : 'rgba(155,148,136,0.6)',marginTop:'1px'}}>
                        {new Date(dk+'T12:00:00').getDate()}
                      </div>
                      {hasJobs && <div style={{width:'5px',height:'5px',borderRadius:'50%',background: isToday ? '#7ecb8f' : 'rgba(245,197,24,0.4)',margin:'3px auto 0'}}></div>}
                    </div>
                  );
                })}
              </div>

              {/* Day cards */}
              <div style={{display:'flex',flexDirection:'column',gap:'10px'}}>
                {dayBlocks.map(({ dateKey, slots }, di) => {
                  const isToday = dateKey === todayStr;
                  const isPast  = dateKey < todayStr;
                  const dayLabel = DAY_LABELS[di] + ' ' + new Date(dateKey+'T12:00:00').toLocaleDateString('en-US',{month:'short',day:'numeric'});
                  const daySlips = mixSlips.filter(s => s.date === dateKey && s.driverUsername === driverUsername);

                  if (slots.length === 0 && !isToday) return null;

                  return (
                    <div key={dateKey} style={{borderRadius:'8px',border: isToday ? '1px solid rgba(126,203,143,0.35)' : '1px solid rgba(255,255,255,0.08)',overflow:'hidden',opacity: isPast ? 0.7 : 1}}>
                      {/* Day header */}
                      <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',padding:'8px 12px',
                        background: isToday ? 'rgba(126,203,143,0.1)' : 'rgba(255,255,255,0.04)'}}>
                        <div style={{display:'flex',alignItems:'center',gap:'8px'}}>
                          {isToday && <span style={{background:'#7ecb8f',color:'#000',borderRadius:'4px',padding:'1px 7px',fontFamily:"'DM Mono',monospace",fontSize:'8px',fontWeight:700}}>TODAY</span>}
                          <span style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,color: isToday ? '#7ecb8f' : 'var(--white)'}}>{dayLabel}</span>
                        </div>
                        {daySlips.length > 0 && (
                          <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#7ecb8f'}}>✓ {daySlips.length} slip{daySlips.length!==1?'s':''} filed</span>
                        )}
                      </div>

                      {slots.length === 0 ? (
                        <div style={{padding:'10px 12px',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'rgba(155,148,136,0.4)'}}>No jobs scheduled</div>
                      ) : slots.map((block, bi) => {
                        const f = block.fields || {};
                        const operators = (f.operators || '').split(',').map(s => s.trim()).filter(Boolean);
                        const otherTrucks = operators.filter(n => n.toLowerCase() !== driverDisplay.toLowerCase());
                        const foreman = f.contact || (foremanRoster[block.slot === 'bottom' ? 1 : 0] || '');
                        const matLabel = (() => { try { const m = JSON.parse(f.material||'[]'); return Array.isArray(m) ? m.map(x=>x.name).join(', ') : f.material; } catch(e){ return f.material||''; }})();

                        return (
                          <div key={bi} style={{padding:'10px 12px',borderTop:'1px solid rgba(255,255,255,0.06)'}}>
                            {/* Job title */}
                            <div style={{display:'flex',alignItems:'flex-start',justifyContent:'space-between',marginBottom:'7px'}}>
                              <div>
                                <div style={{fontFamily:"'DM Mono',monospace",fontSize:'11px',fontWeight:700,color:'var(--white)'}}>
                                  {f.jobName || '—'}{f.jobNum ? <span style={{color:'var(--stripe)',marginLeft:'6px',fontSize:'10px'}}>#{f.jobNum}</span> : null}
                                </div>
                                {f.contact && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'rgba(155,148,136,0.6)',marginTop:'2px'}}>👤 Foreman: {foreman}</div>}
                              </div>
                              <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',fontWeight:700,padding:'2px 7px',borderRadius:'8px',
                                background: block.type==='night'?'rgba(90,100,180,0.15)':'rgba(245,197,24,0.1)',
                                color: block.type==='night'?'#9090f0':'var(--stripe)',
                                border: block.type==='night'?'1px solid rgba(90,100,180,0.3)':'1px solid rgba(245,197,24,0.25)',
                                whiteSpace:'nowrap',flexShrink:0,marginLeft:'8px'}}>
                                {block.type === 'night' ? '🌙 Night' : '☀️ Day'}
                              </span>
                            </div>

                            {/* Load time — prominent banner */}
                            {f.loadTime && (
                              <div style={{display:'flex',alignItems:'center',gap:'8px',marginBottom:'8px',padding:'7px 10px',background:'rgba(245,197,24,0.1)',border:'2px solid rgba(245,197,24,0.5)',borderRadius:'6px'}}>
                                <span style={{fontSize:'16px'}}>⏰</span>
                                <div>
                                  <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',letterSpacing:'1.5px',color:'rgba(245,197,24,0.7)',fontWeight:700}}>PLANT LOAD TIME</div>
                                  <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'22px',letterSpacing:'2px',color:'var(--stripe)',lineHeight:1}}>{f.loadTime}</div>
                                </div>
                              </div>
                            )}

                            {/* Detail grid */}
                            <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:'5px 12px',marginBottom:'8px'}}>
                              {f.plant && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'rgba(155,148,136,0.8)'}}><span style={{color:'rgba(155,148,136,0.5)'}}>Plant: </span>{f.plant}</div>}
                              {matLabel && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'rgba(155,148,136,0.8)'}}><span style={{color:'rgba(155,148,136,0.5)'}}>Mix: </span>{matLabel}</div>}
                              {f.trucking && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'rgba(155,148,136,0.8)',gridColumn:'1/-1'}}><span style={{color:'rgba(155,148,136,0.5)'}}>Trucking: </span>{f.trucking}</div>}
                            </div>

                            {/* Other trucks on this run */}
                            {otherTrucks.length > 0 && (
                              <div style={{marginBottom:'8px'}}>
                                <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.5)',marginBottom:'4px'}}>OTHER TRUCKS ON THIS RUN</div>
                                <div style={{display:'flex',flexWrap:'wrap',gap:'4px'}}>
                                  {otherTrucks.map((n,ni) => (
                                    <span key={ni} style={{background:'rgba(90,180,245,0.08)',border:'1px solid rgba(90,180,245,0.2)',borderRadius:'8px',padding:'2px 8px',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#5ab4f5'}}>
                                      🚛 {n}
                                    </span>
                                  ))}
                                </div>
                              </div>
                            )}

                            {/* Submitted slips for this job */}
                            {daySlips.filter(s => (s.jobName||'') === (f.jobName||'')).length > 0 && (
                              <div style={{marginBottom:'8px',padding:'6px 8px',background:'rgba(126,203,143,0.05)',border:'1px solid rgba(126,203,143,0.15)',borderRadius:'5px'}}>
                                <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(126,203,143,0.7)',marginBottom:'4px'}}>FILED SLIPS</div>
                                {daySlips.filter(s => (s.jobName||'') === (f.jobName||'')).map((slip,si) => (
                                  <div key={si} style={{display:'flex',flexWrap:'wrap',gap:'4px',marginBottom:'2px'}}>
                                    {slipChip('Slip#', slip.slipNumber)}
                                    {slipChip('Load', slip.loadTime)}
                                    {slipChip('Qty', slip.quantity ? slip.quantity + ' tons' : '')}
                                    {slipChip('Mix', slip.mixType)}
                                    {slipChip('Truck', slip.truckNumber)}
                                  </div>
                                ))}
                              </div>
                            )}

                            {/* On Shift button — only for today */}
                            {isToday && (
                              <button
                                onClick={() => {
                                  setMixSlipDraft({ loadTime:'', slipNumber:'', mixType: matLabel || '', quantity:'', truckNumber:'', notes:'' });
                                  setMixSlipForm({ dateKey, jobName: f.jobName||'', jobNum: f.jobNum||'', plant: f.plant||'', material: matLabel||'', contact: f.contact||'', operators: f.operators||'' });
                                }}
                                style={{width:'100%',padding:'8px',background:'rgba(126,203,143,0.12)',border:'1px solid rgba(126,203,143,0.4)',borderRadius:'6px',
                                  color:'#7ecb8f',fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,cursor:'pointer',letterSpacing:'0.5px'}}>
                                📋 File Mix Slip — {f.jobName || 'This Job'}
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  );
                }).filter(Boolean)}

                {dayBlocks.every(d => d.slots.length === 0) && (
                  <div style={{textAlign:'center',padding:'40px 20px',fontFamily:"'DM Mono',monospace",fontSize:'11px',color:'rgba(155,148,136,0.4)'}}>
                    No jobs scheduled this week. Check back with dispatch.
                  </div>
                )}
              </div>
            </div>
          );
        })()}

        {/* ── Mix Slip Form Modal ── */}
        {mixSlipForm && (() => {
          const inp = { width:'100%', background:'#252525', border:'1px solid #333', borderRadius:'5px', color:'var(--white)', fontFamily:"'DM Mono',monospace", fontSize:'11px', padding:'7px 10px', boxSizing:'border-box' };
          const lbl = { fontFamily:"'DM Mono',monospace", fontSize:'9px', letterSpacing:'1px', color:'rgba(155,148,136,0.6)', marginBottom:'4px' };
          const driverUsername = (localStorage.getItem('dmc_u') || '').toLowerCase();
          const MT_NAMES2 = { 'field2':'Field 2','field3':'Field 3','field4':'Field 4','field5':'Field 5','igiron':'Ingrid' };
          const driverDisplay2 = MT_NAMES2[driverUsername] || driverUsername;
          return (
            <div onClick={() => setMixSlipForm(null)}
              style={{position:'fixed',inset:0,background:'rgba(0,0,0,0.8)',zIndex:9700,display:'flex',alignItems:'center',justifyContent:'center',padding:'20px'}}>
              <div onClick={e => e.stopPropagation()}
                style={{background:'var(--asphalt-mid)',border:'1px solid rgba(126,203,143,0.35)',borderRadius:'10px',width:'100%',maxWidth:'480px',maxHeight:'88vh',display:'flex',flexDirection:'column',boxShadow:'0 20px 60px rgba(0,0,0,0.85)'}}>

                {/* Header */}
                <div style={{padding:'14px 18px',borderBottom:'1px solid var(--asphalt-light)',flexShrink:0}}>
                  <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'18px',letterSpacing:'2px',color:'#7ecb8f'}}>📋 File Mix Slip</div>
                  <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'rgba(155,148,136,0.6)',marginTop:'2px'}}>
                    {mixSlipForm.jobName}{mixSlipForm.jobNum ? ' #'+mixSlipForm.jobNum : ''} · {new Date(mixSlipForm.dateKey+'T12:00:00').toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric'})}
                  </div>
                </div>

                <div style={{flex:1,overflowY:'auto',padding:'16px 18px',display:'flex',flexDirection:'column',gap:'12px'}}>
                  {/* Pre-filled context */}
                  {(mixSlipForm.plant || mixSlipForm.material) && (
                    <div style={{display:'flex',gap:'8px',flexWrap:'wrap'}}>
                      {mixSlipForm.plant && <span style={{background:'rgba(245,197,24,0.08)',border:'1px solid rgba(245,197,24,0.2)',borderRadius:'6px',padding:'3px 9px',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--stripe)'}}>🏭 {mixSlipForm.plant}</span>}
                      {mixSlipForm.material && <span style={{background:'rgba(90,180,245,0.08)',border:'1px solid rgba(90,180,245,0.2)',borderRadius:'6px',padding:'3px 9px',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#5ab4f5'}}>🔵 {mixSlipForm.material}</span>}
                    </div>
                  )}

                  <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:'10px'}}>
                    <div>
                      <div style={lbl}>LOAD TIME</div>
                      <input type="time" value={mixSlipDraft.loadTime} onChange={e => setMixSlipDraft(d=>({...d,loadTime:e.target.value}))} style={{...inp,colorScheme:'dark'}} />
                    </div>
                    <div>
                      <div style={lbl}>SLIP #</div>
                      <input value={mixSlipDraft.slipNumber} onChange={e => setMixSlipDraft(d=>({...d,slipNumber:e.target.value}))} placeholder="e.g. 10042" style={inp} />
                    </div>
                  </div>

                  <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:'10px'}}>
                    <div>
                      <div style={lbl}>MIX TYPE</div>
                      <input value={mixSlipDraft.mixType} onChange={e => setMixSlipDraft(d=>({...d,mixType:e.target.value}))} placeholder="e.g. SP3, HMA, RHMA" style={inp} />
                    </div>
                    <div>
                      <div style={lbl}>QUANTITY (TONS)</div>
                      <input type="number" value={mixSlipDraft.quantity} onChange={e => setMixSlipDraft(d=>({...d,quantity:e.target.value}))} placeholder="0.00" min="0" step="0.01" style={inp} />
                    </div>
                  </div>

                  <div>
                    <div style={lbl}>TRUCK #</div>
                    <input value={mixSlipDraft.truckNumber} onChange={e => setMixSlipDraft(d=>({...d,truckNumber:e.target.value}))} placeholder="Truck number or ID" style={inp} />
                  </div>

                  <div>
                    <div style={lbl}>NOTES</div>
                    <textarea value={mixSlipDraft.notes} onChange={e => setMixSlipDraft(d=>({...d,notes:e.target.value}))} rows={2} placeholder="Any issues, delays, or notes…" style={{...inp,resize:'vertical'}} />
                  </div>
                </div>

                <div style={{display:'flex',justifyContent:'space-between',padding:'12px 18px',borderTop:'1px solid var(--asphalt-light)',flexShrink:0}}>
                  <button onClick={() => setMixSlipForm(null)} style={{background:'none',border:'1px solid var(--asphalt-light)',borderRadius:'5px',color:'rgba(155,148,136,0.7)',fontFamily:"'DM Mono',monospace",fontSize:'10px',padding:'7px 16px',cursor:'pointer'}}>Cancel</button>
                  <button
                    onClick={() => {
                      if (!mixSlipDraft.loadTime && !mixSlipDraft.slipNumber) { alert('Add at least a load time or slip number.'); return; }
                      saveMixSlip({
                        id: 'ms_'+Date.now(),
                        driverUsername,
                        driverName: driverDisplay2,
                        date: mixSlipForm.dateKey,
                        jobName: mixSlipForm.jobName,
                        jobNum: mixSlipForm.jobNum,
                        plant: mixSlipForm.plant,
                        loadTime: mixSlipDraft.loadTime,
                        slipNumber: mixSlipDraft.slipNumber,
                        mixType: mixSlipDraft.mixType,
                        quantity: mixSlipDraft.quantity,
                        truckNumber: mixSlipDraft.truckNumber,
                        notes: mixSlipDraft.notes,
                        submittedAt: Date.now()
                      });
                      setMixSlipForm(null);
                    }}
                    style={{background:'rgba(126,203,143,0.12)',border:'1px solid rgba(126,203,143,0.45)',borderRadius:'5px',color:'#7ecb8f',fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,padding:'7px 20px',cursor:'pointer'}}>
                    ✓ Submit Slip
                  </button>
                </div>
              </div>
            </div>
          );
        })()}

        {/* ════ DISPATCH SHEETS ════ */}
        {tab === "Dispatch Sheets" && (() => {
          const EQ_ICONS_HD = { paver:'🟧', roller:'🔵', milling:'⚙️', excavator:'🏗️', loader:'🚜',
            skid_steer:'🔧', compactor:'🟤', dump_truck:'🚛', lowbed:'🚚', tack_truck:'🛢️',
            water_truck:'💧', generator:'⚡', trailer:'🔗', tow_truck:'🪝', wrecker:'🔩', rollback:'🛻', other:'📦' };

          // Reload plan from localStorage to pick up any recent changes
          const plan = (() => { try { return JSON.parse(localStorage.getItem('dmc_lowbed_plan') || 'null'); } catch(e){ return null; } })();

          if (!plan || !plan.jobs || !plan.jobs.length) {
            return (
              <div style={{textAlign:'center',padding:'48px 24px',color:'var(--concrete-dim)'}}>
                <div style={{fontSize:'40px',marginBottom:'12px'}}>🚛</div>
                <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'18px',letterSpacing:'2px',color:'var(--concrete-dim)',marginBottom:'6px'}}>No Lowbed Plan Active</div>
                <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px'}}>Generate a lowbed plan from the Schedule AI panel in the main app to see dispatch orders here.</div>
              </div>
            );
          }

          // Andy's Towing assignment dialog
          const openAndysDlg = (ji, mi) => {
            document.getElementById('_andysDlg')?.remove();
            let trucks = [{ type: 'tow_truck', name: '' }];
            const truckTypeLabels = { tow_truck:'🪝 Flatbed Tow', wrecker:'🔩 Wrecker', rollback:'🛻 Rollback' };
            const render = () => {
              const d = document.getElementById('_andysDlg');
              if (!d) return;
              d.querySelector('#_andysTruckRows').innerHTML = trucks.map((t, ti) => `
                <div style="display:flex;gap:6px;margin-bottom:8px;align-items:center;">
                  <select onchange="window._andysUpdateTruck(${ti},'type',this.value)"
                    style="flex:1;background:#1a1a1a;border:1px solid #555;border-radius:4px;color:#f9f7f3;font-family:'DM Mono',monospace;font-size:11px;padding:6px;">
                    <option value="tow_truck"${t.type==='tow_truck'?' selected':''}>🪝 Flatbed Tow</option>
                    <option value="wrecker"${t.type==='wrecker'?' selected':''}>🔩 Wrecker</option>
                    <option value="rollback"${t.type==='rollback'?' selected':''}>🛻 Rollback</option>
                  </select>
                  <input onchange="window._andysUpdateTruck(${ti},'name',this.value)" type="text" placeholder="Truck name / plate..." value="${t.name}"
                    style="flex:2;background:#1a1a1a;border:1px solid #555;border-radius:4px;color:#f9f7f3;font-family:'DM Mono',monospace;font-size:11px;padding:6px;">
                  ${trucks.length > 1 ? `<button onclick="window._andysRemoveTruck(${ti})" style="background:none;border:1px solid #555;border-radius:4px;color:#9b9488;padding:4px 8px;cursor:pointer;font-size:11px;">✕</button>` : ''}
                </div>`).join('');
            };
            window._andysUpdateTruck = (ti, field, val) => { trucks[ti][field] = val; };
            window._andysRemoveTruck = (ti) => { trucks.splice(ti, 1); render(); };
            window._andysAddTruck = () => { trucks.push({ type: 'tow_truck', name: '' }); render(); };
            window._andysConfirm = () => {
              const updated = JSON.parse(JSON.stringify(JSON.parse(localStorage.getItem('dmc_lowbed_plan') || 'null') || plan));
              const mv2 = updated.jobs[ji].moves[mi];
              mv2.assignedDriver = "Andy's Towing";
              mv2.status = 'assigned';
              mv2.claimedAt = Date.now();
              mv2.isExternalVendor = true;
              mv2.towingEquipment = trucks.filter(t => t.name.trim()).map(t => ({ type: t.type, name: t.name.trim() }));
              localStorage.setItem('dmc_lowbed_plan', JSON.stringify(updated));
              setLowbedPlan(updated);
              document.getElementById('_andysDlg')?.remove();
            };
            const dlg = document.createElement('div');
            dlg.id = '_andysDlg';
            dlg.style.cssText = 'position:fixed;inset:0;z-index:9600;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.72);';
            dlg.innerHTML = `<div style="background:#252525;border:2px solid #e8a94c;border-radius:10px;padding:24px 28px;min-width:min(400px,92vw);max-width:min(480px,95vw);box-shadow:0 20px 60px rgba(0,0,0,0.8);">
              <div style="font-family:'Bebas Neue',sans-serif;font-size:20px;letter-spacing:2px;color:#e8a94c;margin-bottom:4px;">🪝 Assign to Andy's Towing</div>
              <div style="font-family:'DM Mono',monospace;font-size:10px;color:#9b9488;margin-bottom:16px;">Add their towing trucks for this move (optional)</div>
              <div style="font-family:'DM Mono',monospace;font-size:9px;color:#9b9488;letter-spacing:1px;text-transform:uppercase;margin-bottom:8px;">Towing Fleet for This Move</div>
              <div id="_andysTruckRows"></div>
              <button onclick="window._andysAddTruck()" style="width:100%;padding:7px;background:rgba(232,169,76,0.08);border:1px dashed rgba(232,169,76,0.4);border-radius:5px;color:#e8a94c;font-family:'DM Mono',monospace;font-size:10px;cursor:pointer;margin-bottom:16px;">+ Add Truck</button>
              <div style="display:flex;gap:10px;">
                <button onclick="document.getElementById('_andysDlg').remove()" style="flex:1;padding:9px;background:none;border:1px solid #555;border-radius:5px;color:#9b9488;font-family:'DM Mono',monospace;font-size:11px;cursor:pointer;">Cancel</button>
                <button onclick="window._andysConfirm()" style="flex:2;padding:9px;background:rgba(232,169,76,0.15);border:1px solid rgba(232,169,76,0.5);border-radius:5px;color:#e8a94c;font-family:'DM Mono',monospace;font-size:11px;cursor:pointer;font-weight:700;">✓ Confirm Assignment</button>
              </div>
            </div>`;
            document.body.appendChild(dlg);
            render();
          };

          const claimMove = (jobIdx, moveIdx) => {
            const driverName = prompt('Enter your name to claim this move:');
            if (!driverName?.trim()) return;
            const updated = JSON.parse(JSON.stringify(plan));
            const mv = updated.jobs[jobIdx].moves[moveIdx];
            mv.assignedDriver = driverName.trim();
            mv.status = 'assigned';
            mv.claimedAt = Date.now();
            localStorage.setItem('dmc_lowbed_plan', JSON.stringify(updated));
            setLowbedPlan(updated);
            // Update movement log: set driver + claimedAt on matching entries
            try {
              const job = updated.jobs[jobIdx];
              const eqLog = JSON.parse(localStorage.getItem('dmc_eq_movement_log') || '[]');
              const updated2 = eqLog.map(e =>
                (e.moveIndex === moveIdx &&
                 ((job.jobNum && e.jobNum === job.jobNum) || (job.jobName && e.jobName === job.jobName)) &&
                 e.status !== 'complete')
                  ? { ...e, driver: driverName.trim(), claimedAt: mv.claimedAt, status: 'assigned' }
                  : e
              );
              localStorage.setItem('dmc_eq_movement_log', JSON.stringify(updated2));
            } catch(ex) {}
          };

          const completeMove = async (jobIdx, moveIdx) => {
            const updated = JSON.parse(JSON.stringify(plan));
            const mv = updated.jobs[jobIdx].moves[moveIdx];
            mv.status = 'complete';
            mv.completedAt = Date.now();
            localStorage.setItem('dmc_lowbed_plan', JSON.stringify(updated));
            setLowbedPlan(updated);
            // Update movement log with completion time + GPS data
            try {
              const job = updated.jobs[jobIdx];
              const eqLog = JSON.parse(localStorage.getItem('dmc_eq_movement_log') || '[]');
              const completedAt = mv.completedAt;
              // Fetch live GPS devices for speed/position snapshot at completion
              let gpsDevices = [];
              try {
                const base = (localStorage.getItem('dmc_claude_proxy_url') || 'https://dmc-claude-proxy-production.up.railway.app/claude').replace(/\/claude$/, '');
                const r = await fetch(`${base}/gps/devices`);
                if (r.ok) { const d = await r.json(); gpsDevices = d.result_list || []; }
              } catch(gpsErr) {}
              const equipNameMap = JSON.parse(localStorage.getItem('hd_equip_names') || '{}');
              const updatedLog = eqLog.map(e => {
                if (!(e.moveIndex === moveIdx &&
                    ((job.jobNum && e.jobNum === job.jobNum) || (job.jobName && e.jobName === job.jobName)) &&
                    e.status !== 'complete')) return e;
                const startTime = e.claimedAt || e.assignedAt || updated.verifiedAt || completedAt;
                const durationMinutes = Math.round((completedAt - startTime) / 60000);
                // Match GPS device by equipment name mapping
                let gpsData = {};
                const devId = Object.keys(equipNameMap).find(id => {
                  const info = equipNameMap[id];
                  return info && (info.equipName === e.equipmentName || info.equipNum === e.equipmentName);
                });
                if (devId) {
                  const dev = gpsDevices.find(d => d.device_id === devId);
                  if (dev?.latest_device_point) {
                    const pt = dev.latest_device_point;
                    gpsData = {
                      gpsDeviceId: devId,
                      lastReportTime: pt.dt_tracker || null,
                      lastKnownLat: parseFloat(pt.lat) || null,
                      lastKnownLng: parseFloat(pt.lng) || null,
                      lastKnownSpeedMph: pt.speed_mph != null ? Math.round(pt.speed_mph) : (pt.speed != null ? Math.round(pt.speed * 0.621371) : null),
                    };
                  }
                }
                return {
                  ...e,
                  status: 'complete',
                  completedAt,
                  durationMinutes: durationMinutes > 0 ? durationMinutes : null,
                  driver: mv.assignedDriver || e.driver,
                  ...gpsData,
                };
              });
              localStorage.setItem('dmc_eq_movement_log', JSON.stringify(updatedLog));
            } catch(ex) { console.warn('Failed to update eq move log on complete:', ex); }
          };

          // ── Printable Dispatch Report ─────────────────────────────────────────
          const printDispatchReport = () => {
            const fmtDate = ts => ts ? new Date(ts).toLocaleDateString('en-US',{month:'2-digit',day:'2-digit',year:'numeric'}) : '—';
            const fmtTime = ts => ts ? new Date(ts).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit',hour12:true}) : '—';
            const fmtDur  = mins => {
              if (!mins || mins <= 0) return '';
              const h = Math.floor(mins / 60), m = mins % 60;
              return h > 0 ? `${h}h ${m}m` : `${m}m`;
            };
            const eqLabel = eq => (EQ_ICONS_HD[eq.type] || '📦') + ' ' + (eq.name || eq.type);
            const totalMov = plan.jobs.reduce((a,j)=>a+(j.moves||[]).length,0);
            const doneMov  = plan.jobs.reduce((a,j)=>a+(j.moves||[]).filter(m=>m.status==='complete').length,0);
            const genDate  = new Date().toLocaleDateString('en-US',{weekday:'long',year:'numeric',month:'long',day:'numeric'});
            const genTime  = new Date().toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit',hour12:true});

            const jobsHtml = plan.jobs.map((job, ji) => {
              const jTotal = (job.moves||[]).length;
              const jDone  = (job.moves||[]).filter(m=>m.status==='complete').length;
              const movesHtml = (job.moves||[]).map((mv, mi) => {
                const isDone     = mv.status === 'complete';
                const isAssigned = mv.assignedDriver && !isDone;
                const statusLabel = isDone ? 'COMPLETE' : isAssigned ? 'IN PROGRESS' : 'UNASSIGNED';
                const statusColor = isDone ? '#1a6b3c' : isAssigned ? '#b87800' : '#c0392b';
                const eqChips    = (mv.equipment||[]).map(eqLabel).join(', ') || '—';
                const towChips   = (mv.towingEquipment||[]).map(eqLabel).join(', ');
                const deadlineStr = mv.deadline ? `${fmtDate(mv.deadline)} @ ${fmtTime(mv.deadline)}` : '';
                const completedStr = isDone ? `${fmtDate(mv.completedAt)} @ ${fmtTime(mv.completedAt)}${mv.durationMinutes ? ' &nbsp;(Duration: '+fmtDur(mv.durationMinutes)+')' : ''}` : '';
                const vendorBadge  = mv.isExternalVendor ? ' <span style="background:#fff3cd;border:1px solid #e8a94c;border-radius:3px;padding:1px 6px;font-size:7pt;color:#b87800;font-weight:bold;">EXTERNAL VENDOR</span>' : '';
                return `
                  <div class="move-block" style="page-break-inside:avoid;border:1px solid #ddd;border-radius:4px;margin-bottom:10px;overflow:hidden;">
                    <div class="move-hdr" style="display:flex;justify-content:space-between;align-items:center;background:#f5f5f5;border-bottom:1px solid #ddd;padding:6px 10px;">
                      <span style="font-size:9pt;font-weight:900;letter-spacing:1px;color:#333;">MOVE ${mi + 1}</span>
                      <span style="font-size:8pt;font-weight:bold;color:${statusColor};letter-spacing:.5px;">${statusLabel}</span>
                    </div>
                    <table style="width:100%;border-collapse:collapse;font-size:8.5pt;">
                      <tr><td class="lbl">Equipment:</td><td class="val">${eqChips}</td></tr>
                      ${towChips ? `<tr><td class="lbl">Towing Fleet:</td><td class="val" style="color:#b87800;">${towChips}</td></tr>` : ''}
                      <tr><td class="lbl">Driver:</td><td class="val">${mv.assignedDriver ? mv.assignedDriver + vendorBadge : '<span style="color:#c0392b;font-style:italic;">Unassigned</span>'}</td></tr>
                      ${(mv.from||mv.to) ? `<tr><td class="lbl">Route:</td><td class="val">${mv.from||'?'} &rarr; ${mv.to||'?'}</td></tr>` : ''}
                      ${deadlineStr  ? `<tr><td class="lbl">Deadline:</td><td class="val" style="color:#c0392b;font-weight:bold;">${deadlineStr}</td></tr>` : ''}
                      ${completedStr ? `<tr><td class="lbl">Completed:</td><td class="val" style="color:#1a6b3c;font-weight:bold;">${completedStr}</td></tr>` : ''}
                      ${mv.notes     ? `<tr><td class="lbl">Notes:</td><td class="val" style="font-style:italic;">${mv.notes}</td></tr>` : ''}
                    </table>
                    ${isDone ? `
                    <div style="border-top:1px solid #ddd;padding:8px 10px;display:flex;gap:40px;">
                      <div style="font-size:8pt;">Driver Signature: <span style="display:inline-block;width:140px;border-bottom:1px solid #000;">&nbsp;</span></div>
                      <div style="font-size:8pt;">Date: <span style="display:inline-block;width:80px;border-bottom:1px solid #000;">&nbsp;</span></div>
                    </div>` : ''}
                  </div>`;
              }).join('');

              const allEq = (job.allEquipment||[]).map(eqLabel).join(' &nbsp;·&nbsp; ');
              return `
                <div class="job-block" style="page-break-inside:avoid;margin-bottom:24px;">
                  <div style="background:#1a1a2e;color:#fff;padding:8px 12px;border-radius:4px 4px 0 0;display:flex;justify-content:space-between;align-items:flex-start;">
                    <div>
                      <div style="font-size:13pt;font-weight:900;letter-spacing:1px;">${job.jobName||'Unnamed Job'}${job.jobNum?` <span style="font-size:9pt;opacity:0.65;">#${job.jobNum}</span>`:''}</div>
                      ${(job.date||job.location) ? `<div style="font-size:7.5pt;opacity:0.7;margin-top:2px;">${[job.date,job.location].filter(Boolean).join(' &nbsp;·&nbsp; ')}</div>` : ''}
                    </div>
                    <div style="text-align:right;flex-shrink:0;">
                      <div style="font-size:8pt;font-weight:bold;">${jDone}/${jTotal} Moves Complete</div>
                      ${allEq ? `<div style="font-size:7pt;opacity:0.6;max-width:180px;text-align:right;margin-top:2px;">${allEq}</div>` : ''}
                    </div>
                  </div>
                  <div style="padding:10px 0 0;">${movesHtml}</div>
                </div>`;
            }).join('');

            const css = `
              @page { size: letter portrait; margin: .5in .5in; }
              * { box-sizing: border-box; margin: 0; padding: 0; }
              body { font-family: Arial, sans-serif; font-size: 9pt; color: #000; background: #fff; }
              @media print { .np { display: none !important; } }
              .pb { position: fixed; top: 10px; right: 10px; z-index: 999; background: #1a1a2e; color: #fff; border: none; border-radius: 6px; padding: 9px 18px; font-size: 13px; font-weight: bold; cursor: pointer; }
              .hdr { text-align: center; padding-bottom: 12px; margin-bottom: 14px; border-bottom: 2px solid #ccc; }
              .co-name { font-size: 17pt; font-weight: 900; font-family: "Arial Black", Arial, sans-serif; letter-spacing: 1px; margin-top: 4px; }
              .co-sub { font-size: 8pt; letter-spacing: 3px; color: #666; margin-top: 2px; }
              .doc-title { font-size: 13pt; font-weight: 900; letter-spacing: 2px; text-decoration: underline; text-align: center; margin-bottom: 10px; }
              .summary-bar { display: flex; gap: 24px; background: #f5f5f5; border: 1px solid #ddd; border-radius: 4px; padding: 7px 12px; margin-bottom: 16px; font-size: 8.5pt; }
              .summary-bar span { font-weight: bold; }
              .lbl { font-weight: bold; padding: 5px 10px; width: 110px; vertical-align: top; white-space: nowrap; color: #444; border-bottom: 1px solid #eee; }
              .val { padding: 5px 10px; vertical-align: top; border-bottom: 1px solid #eee; }
              .footer { margin-top: 20px; border-top: 1px solid #ccc; padding-top: 10px; font-size: 7.5pt; color: #666; display: flex; justify-content: space-between; }
              body::before { content: ''; position: fixed; top: 50%; left: 50%; width: 280px; height: 240px; transform: translate(-50%,-60%); background: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 52 44'%3E%3Cpolygon points='3,0 49,22 3,44' fill='none' stroke='%23c00' stroke-width='3.5'/%3E%3Cpolygon points='11,5 41,22 11,39' fill='none' stroke='%23c00' stroke-width='2'/%3E%3C/svg%3E") center/contain no-repeat; opacity: 0.04; pointer-events: none; z-index: -1; }`;

            const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>DMC Lowbed Dispatch Report</title><style>${css}</style></head><body>
              <button class="pb np" onclick="window.print()">&#128424; Print / Save as PDF</button>
              <div class="hdr">
                <svg width="52" height="44" viewBox="0 0 52 44" xmlns="http://www.w3.org/2000/svg"><polygon points="3,0 49,22 3,44" fill="none" stroke="#c00" stroke-width="3.5"/><polygon points="11,5 41,22 11,39" fill="none" stroke="#c00" stroke-width="2"/></svg>
                <div class="co-name"><span style="color:#c00">D</span>ON<span style="color:#333">MARTIN</span><span style="color:#c00">C</span>ORP</div>
                <div class="co-sub">DON MARTIN CORPORATION &bull; PAVING CONTRACTOR</div>
                <div class="co-sub">781.834.0071 &bull; Est. 1986</div>
              </div>
              <div class="doc-title">LOWBED DISPATCH REPORT</div>
              <div class="summary-bar">
                <div>Plan Status: <span style="color:${plan.status==='verified'?'#1a6b3c':'#b87800'}">${plan.status==='verified'?'✓ VERIFIED':'⏳ PENDING'}</span></div>
                <div>Jobs: <span>${plan.jobs.length}</span></div>
                <div>Total Moves: <span>${totalMov}</span></div>
                <div>Completed: <span style="color:${doneMov===totalMov?'#1a6b3c':'#b87800'}">${doneMov} / ${totalMov}</span></div>
                <div style="margin-left:auto;color:#888;">Generated: ${genDate} @ ${genTime}</div>
              </div>
              ${jobsHtml}
              <div class="footer">
                <div>DON MARTIN CORPORATION &bull; Lowbed Dispatch</div>
                <div>Generated ${genDate} &bull; Heimdall Dispatch System</div>
              </div>
            </body></html>`;

            const win = window.open('', '_blank', 'width=900,height=700');
            if (win) { win.document.write(html); win.document.close(); }
          };

          return (
            <div className="space-y-4">
              <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',flexWrap:'wrap',gap:'8px'}}>
                <div style={{fontFamily:"'DM Mono',monospace",fontSize:'11px',color:'var(--concrete-dim)',display:'flex',alignItems:'center',gap:'10px'}}>
                  <span>{plan.status === 'verified' ? '✅ Plan Verified' : '⏳ Pending Verification'} · {plan.jobs.length} job{plan.jobs.length!==1?'s':''} · {plan.jobs.reduce((a,j)=>a+(j.moves||[]).length,0)} total moves</span>
                </div>
                <div style={{display:'flex',gap:'6px'}}>
                  <button onClick={() => { const p = JSON.parse(localStorage.getItem('dmc_lowbed_plan')||'null'); setLowbedPlan(p); }}
                    style={{background:'rgba(90,180,245,0.1)',border:'1px solid rgba(90,180,245,0.3)',borderRadius:'6px',color:'#5ab4f5',fontFamily:"'DM Mono',monospace",fontSize:'10px',padding:'5px 12px',cursor:'pointer'}}>
                    ↻ Refresh
                  </button>
                  <button onClick={printDispatchReport}
                    style={{background:'rgba(245,197,24,0.12)',border:'1px solid rgba(245,197,24,0.4)',borderRadius:'6px',color:'var(--stripe)',fontFamily:"'DM Mono',monospace",fontSize:'10px',padding:'5px 12px',cursor:'pointer',fontWeight:700}}>
                    🖨 Print Report
                  </button>
                </div>
              </div>

              {plan.jobs.map((job, ji) => {
                const totalMoves = (job.moves||[]).length;
                const doneMoves  = (job.moves||[]).filter(m=>m.status==='complete').length;
                return (
                  <div key={ji} style={{background:'var(--asphalt-mid)',border:'1px solid rgba(245,197,24,0.25)',borderRadius:'10px',overflow:'hidden'}}>
                    {/* Job header */}
                    <div style={{background:'rgba(245,197,24,0.08)',borderBottom:'2px solid rgba(245,197,24,0.3)',padding:'10px 14px',display:'flex',alignItems:'flex-start',justifyContent:'space-between',gap:'8px'}}>
                      <div>
                        <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'17px',letterSpacing:'2px',color:'var(--stripe)'}}>{job.jobName||'Unnamed Job'}{job.jobNum&&<span style={{fontSize:'11px',opacity:0.65,marginLeft:'6px'}}>#{job.jobNum}</span>}</div>
                        <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)',marginTop:'1px'}}>{job.date}{job.location&&' · '+job.location}</div>
                      </div>
                      <div style={{display:'flex',alignItems:'center',gap:'6px',flexShrink:0}}>
                      <span style={{background: doneMoves===totalMoves?'rgba(126,203,143,0.15)':'rgba(90,180,245,0.1)',border:'1px solid '+(doneMoves===totalMoves?'rgba(126,203,143,0.4)':'rgba(90,180,245,0.3)'),borderRadius:'20px',padding:'3px 10px',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:doneMoves===totalMoves?'#7ecb8f':'#5ab4f5'}}>
                        {doneMoves}/{totalMoves} done
                      </span>
                      </div>
                    </div>

                    {/* All equipment for this job */}
                    {job.allEquipment?.length > 0 && (
                      <div style={{padding:'8px 14px',borderBottom:'1px solid var(--asphalt-light)',background:'rgba(245,197,24,0.03)'}}>
                        <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'var(--concrete-dim)',letterSpacing:'1px',textTransform:'uppercase',marginBottom:'5px'}}>All Equipment for This Job</div>
                        <div style={{display:'flex',flexWrap:'wrap',gap:'5px'}}>
                          {job.allEquipment.map((eq,ei)=>(
                            <span key={ei} style={{display:'inline-flex',alignItems:'center',gap:'3px',background:'rgba(90,180,245,0.08)',border:'1px solid rgba(90,180,245,0.25)',borderRadius:'10px',padding:'3px 8px',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#5ab4f5'}}>
                              {EQ_ICONS_HD[eq.type]||'📦'} {eq.name}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Individual moves */}
                    {(job.moves||[]).map((mv,mi)=>{
                      const isDone = mv.status==='complete';
                      const isAssigned = mv.assignedDriver && !isDone;
                      return (
                        <div key={mi} style={{padding:'10px 14px',borderBottom:'1px solid var(--asphalt-light)',opacity:isDone?0.6:1}}>
                          <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:'7px',gap:'8px',flexWrap:'wrap'}}>
                            <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'13px',letterSpacing:'1.5px',color:'var(--concrete-dim)'}}>MOVE {mi+1}</div>
                            <div style={{display:'flex',alignItems:'center',gap:'6px',flexWrap:'wrap'}}>
                              {isDone && <span style={{background:'rgba(126,203,143,0.15)',border:'1px solid rgba(126,203,143,0.4)',borderRadius:'20px',padding:'2px 9px',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#7ecb8f'}}>✓ Complete</span>}
                              {isAssigned && <span style={{background: mv.isExternalVendor ? 'rgba(232,169,76,0.12)' : 'rgba(245,197,24,0.1)',border:'1px solid '+(mv.isExternalVendor ? 'rgba(232,169,76,0.45)' : 'rgba(245,197,24,0.35)'),borderRadius:'20px',padding:'2px 9px',fontFamily:"'DM Mono',monospace",fontSize:'9px',color: mv.isExternalVendor ? '#e8a94c' : 'var(--stripe)'}}>{mv.isExternalVendor ? '🪝' : '🚛'} {mv.assignedDriver}</span>}
                              {!mv.assignedDriver && !isDone && <span style={{background:'rgba(255,100,100,0.1)',border:'1px solid rgba(255,100,100,0.3)',borderRadius:'20px',padding:'2px 9px',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#ff6464'}}>Unassigned</span>}
                            </div>
                          </div>
                          {/* Equipment chips */}
                          <div style={{display:'flex',flexWrap:'wrap',gap:'5px',marginBottom:'6px'}}>
                            {(mv.equipment||[]).map((eq,ei)=>(
                              <span key={ei} style={{display:'inline-flex',alignItems:'center',gap:'3px',background:'rgba(245,197,24,0.1)',border:'1px solid rgba(245,197,24,0.28)',borderRadius:'10px',padding:'3px 8px',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--stripe)'}}>
                                {EQ_ICONS_HD[eq.type]||'📦'} {eq.name}
                              </span>
                            ))}
                            {(mv.towingEquipment||[]).map((eq,ei)=>(
                              <span key={'t'+ei} style={{display:'inline-flex',alignItems:'center',gap:'3px',background:'rgba(232,169,76,0.1)',border:'1px solid rgba(232,169,76,0.35)',borderRadius:'10px',padding:'3px 8px',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#e8a94c'}}>
                                {EQ_ICONS_HD[eq.type]||'🪝'} {eq.name}
                              </span>
                            ))}
                          </div>
                          {mv.notes && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)',marginBottom:'8px'}}>{mv.notes}</div>}
                          {/* Action buttons */}
                          {!isDone && (
                            <div style={{display:'flex',gap:'6px',flexWrap:'wrap'}}>
                              {!mv.assignedDriver && (
                                <button onClick={()=>claimMove(ji,mi)}
                                  style={{flex:1,minWidth:'100px',padding:'7px',background:'rgba(90,180,245,0.1)',border:'1px solid rgba(90,180,245,0.35)',borderRadius:'5px',color:'#5ab4f5',fontFamily:"'DM Mono',monospace",fontSize:'10px',cursor:'pointer',fontWeight:700}}>
                                  ✋ Claim Move
                                </button>
                              )}
                              {!mv.assignedDriver && (
                                <button onClick={()=>openAndysDlg(ji,mi)}
                                  style={{flex:1,minWidth:'100px',padding:'7px',background:'rgba(232,169,76,0.08)',border:'1px solid rgba(232,169,76,0.4)',borderRadius:'5px',color:'#e8a94c',fontFamily:"'DM Mono',monospace",fontSize:'10px',cursor:'pointer',fontWeight:700}}>
                                  🪝 Andy's Towing
                                </button>
                              )}
                              {(mv.assignedDriver || plan.status==='verified') && (
                                <button onClick={()=>completeMove(ji,mi)}
                                  style={{flex:1,minWidth:'100px',padding:'7px',background:'rgba(126,203,143,0.1)',border:'1px solid rgba(126,203,143,0.35)',borderRadius:'5px',color:'#7ecb8f',fontFamily:"'DM Mono',monospace",fontSize:'10px',cursor:'pointer',fontWeight:700}}>
                                  ✓ Mark Complete
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          );
        })()}

        {/* ════ DAILY SCHEDULE ════ */}
        {tab === "Daily Schedule" && (
          <div className="space-y-3">
            {["2026-03-26", "2026-03-27"].map(day => (
              <div key={day} className="bg-white rounded-lg border overflow-hidden">
                <div className="bg-yellow-400 px-3 py-2 font-bold text-sm text-black">
                  {new Date(day + "T12:00:00").toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })}
                </div>
                {dispatches.filter(d => d.date === day).map(d => (
                  <div key={d.id} className="px-3 py-2 border-b last:border-0">
                    <div className="flex gap-3 items-start mb-2">
                      <div className="text-xs font-bold text-yellow-600 mt-0.5 w-10 shrink-0">{d.time}</div>
                      <div className="text-xs flex-1">
                        <div className="font-semibold text-gray-800">{d.driverName} hauls {d.eqId}</div>
                        <div className="text-gray-500">{d.from} → {d.to} · {d.miles} mi</div>
                        <div className="text-gray-500">Job: {d.jobName}</div>
                        <div className={`inline-block mt-0.5 text-xs px-2 py-0.5 rounded-full font-medium ${statusColor(d.status)}`}>{d.status}</div>
                      </div>
                    </div>
                  </div>
                ))}
                {dispatches.filter(d => d.date === day).length === 0 && (
                  <div className="px-3 py-4 text-xs text-gray-400 text-center">No moves scheduled this day</div>
                )}
              </div>
            ))}
            <div className="bg-white rounded-lg border p-3">
              <div className="font-semibold text-sm text-gray-700 mb-2">Driver Availability</div>
              {mockDrivers.map(dr => (
                <div key={dr.id} className="flex justify-between items-center py-1.5 border-b last:border-0 text-xs">
                  <div>
                    <div className="font-semibold text-gray-800">{dr.name}</div>
                    <div className="text-gray-500">{dr.truck} · {dr.phone}</div>
                  </div>
                  <span className={`px-2 py-0.5 rounded-full font-medium ${dr.available ? "bg-green-100 text-green-700" : "bg-gray-100 text-gray-500"}`}>
                    {dr.available ? "Available" : "On Haul"}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}


        {/* ════ FIELD INTEL ════ */}
        {tab === "Field Intel" && (() => {
          // Jobs that have logged media
          const jobsWithMedia = jobList.filter(j =>
            intelFiMedia.some(m => m.jobNum === (j.num||j.id) || m.jobId === j.id)
          );
          // Jobs with intel analyses
          const jobsWithReports = jobList.filter(j =>
            intelResults.some(r => r.jobNum === (j.num||j.id) || r.jobId === j.id)
          );
          // All jobs that have ANY field intel activity
          const activeJobIds = new Set([
            ...jobsWithMedia.map(j => j.id),
            ...jobsWithReports.map(j => j.id)
          ]);
          const allJobsList = [
            ...jobList.filter(j => activeJobIds.has(j.id)),
            ...jobList.filter(j => !activeJobIds.has(j.id))
          ];

          // ── Folder grid view ──
          if (!intelFolderJob) return (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div className="text-sm font-semibold text-gray-600">Field Intel — Job Folders</div>
                <div className="text-xs text-gray-400">{intelFiMedia.length} files · {intelResults.length} reports · {autoReports.length} auto</div>
              </div>

              {/* Quick Send button — hidden for drivers (AI feature) */}
              {!isDriverUser && (
              <div className="bg-yellow-50 border border-yellow-300 rounded-lg p-3 flex items-center justify-between gap-3">
                <div>
                  <div className="text-sm font-bold text-gray-800">📱 Quick Send Photo</div>
                  <div className="text-xs text-gray-500 mt-0.5">
                    {geoEnabled ? '📍 GPS ON — auto-sorts to nearest job folder' : '📍 GPS OFF — sends to Miscellaneous'}
                  </div>
                </div>
                <label className={`shrink-0 px-3 py-2 rounded text-xs font-bold cursor-pointer transition-colors ${quickSending ? 'bg-gray-200 text-gray-400' : 'bg-yellow-400 text-black hover:bg-yellow-300'}`}>
                  {quickSending ? '⏳ Sending…' : '📷 Select'}
                  <input type="file" accept="image/*" className="hidden" ref={quickSendRef} onChange={handleQuickSend} disabled={quickSending} />
                </label>
              </div>
              )}

              {/* Work Photos folder — always visible, top right */}
              <div className="flex justify-end mb-1">
                <div
                  onClick={() => setShowWorkPhotos(true)}
                  className="rounded-lg border-2 border-blue-300 bg-blue-50 p-3 cursor-pointer hover:shadow-md hover:border-blue-400 transition-all w-36 text-right"
                >
                  <div className="text-lg mb-1">📸</div>
                  <div className="text-xs font-bold text-blue-800">Work Photos</div>
                  <div className="text-xs text-blue-600 mt-0.5">{workPhotos.length} photo{workPhotos.length!==1?'s':''}</div>
                  {workPhotoFolders.length > 0 && <div className="text-xs text-blue-500 mt-0.5">{workPhotoFolders.length} sub-folder{workPhotoFolders.length!==1?'s':''}</div>}
                </div>
              </div>

              {/* Job folder cards */}
              <div className="grid grid-cols-2 gap-3">
                {allJobsList.map(j => {
                  const jNum = j.num || j.id;
                  const mediaCount = intelFiMedia.filter(m => m.jobNum === jNum || m.jobId === j.id).length;
                  const reportCount = intelResults.filter(r => r.jobNum === jNum || r.jobId === j.id).length;
                  const planCount = planResults.filter(p => p.jobNum === jNum || p.jobId === j.id).length;
                  const autoCount = autoReports.filter(r => r.jobNum === jNum || (j.name && (r.jobName||'').toLowerCase() === j.name.toLowerCase())).length;
                  const hasActivity = mediaCount > 0 || reportCount > 0 || planCount > 0 || autoCount > 0;
                  return (
                    <div key={j.id}
                      onClick={() => { setIntelFolderJob(j); setIntelJob(j.id); }}
                      className={`rounded-lg border p-3 cursor-pointer transition-all hover:shadow-md ${hasActivity ? 'bg-yellow-50 border-yellow-200' : 'bg-white border-gray-200 hover:border-yellow-300'}`}
                    >
                      <div className="text-lg mb-1">{hasActivity ? '📂' : '📁'}</div>
                      <div className="text-xs font-bold text-gray-800 leading-tight">{j.num ? `#${j.num}` : j.id}</div>
                      <div className="text-xs text-gray-600 mt-0.5 leading-tight truncate">{j.name}</div>
                      <div className="flex gap-2 mt-2 flex-wrap">
                        {mediaCount > 0 && <span className="text-xs bg-blue-100 text-blue-700 px-1.5 py-0.5 rounded font-medium">📷 {mediaCount}</span>}
                        {reportCount > 0 && <span className="text-xs bg-green-100 text-green-700 px-1.5 py-0.5 rounded font-medium">🔍 {reportCount}</span>}
                        {planCount > 0 && <span className="text-xs bg-purple-100 text-purple-700 px-1.5 py-0.5 rounded font-medium">📐 {planCount}</span>}
                        {autoCount > 0 && <span className="text-xs bg-emerald-100 text-emerald-700 px-1.5 py-0.5 rounded font-medium">📱 {autoCount}</span>}
                        {!hasActivity && <span className="text-xs text-gray-400">No data yet</span>}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Miscellaneous folder — unmatched auto reports */}
              {(() => {
                const miscReports = autoReports.filter(r => !r.jobNum && !r.jobName);
                if (!miscReports.length) return null;
                return (
                  <div
                    onClick={() => setIntelFolderJob({ id: '__misc__', name: 'Miscellaneous', num: '' })}
                    className="rounded-lg border p-3 cursor-pointer bg-gray-50 border-gray-300 hover:border-yellow-300 transition-all"
                  >
                    <div className="text-lg mb-1">📁</div>
                    <div className="text-xs font-bold text-gray-700">Miscellaneous</div>
                    <div className="text-xs text-gray-500 mt-0.5">Unmatched / GPS off</div>
                    <div className="flex gap-2 mt-2">
                      <span className="text-xs bg-emerald-100 text-emerald-700 px-1.5 py-0.5 rounded font-medium">📱 {miscReports.length}</span>
                    </div>
                  </div>
                );
              })()}

              <div className="bg-gray-50 border border-gray-200 rounded-lg p-3 text-xs text-gray-500 space-y-1">
                <div className="font-semibold text-gray-700">💡 Getting photos from Meta Ray-Ban glasses:</div>
                <div><strong>Manual:</strong> Capture → Meta View app → open job folder above → upload → analyze</div>
                <div><strong>Auto (iOS Shortcut):</strong> Save photo to camera roll → shortcut auto-sends to Claude → report appears here instantly under 📱</div>
                <div className="text-gray-400">Auto reports are matched by GPS to the nearest job site within 0.5 mi.</div>
              </div>
            </div>
          );

          // ── Work Photos panel view ──
          if (showWorkPhotos) {
            const currentPhoto = wpNamingQueue[wpNamingIdx];
            const subFolders = ['All', ...workPhotoFolders];
            const displayPhotos = wpActiveSub === 'All'
              ? workPhotos
              : workPhotos.filter(p => p.subFolder === wpActiveSub);

            return (
              <div className="space-y-4">
                {/* Naming modal */}
                {currentPhoto && (
                  <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
                    <div className="bg-white rounded-xl shadow-2xl p-5 w-80 max-w-full space-y-3">
                      <div className="font-bold text-gray-800 text-sm">📸 Name This Photo</div>
                      {currentPhoto.preview && <img src={currentPhoto.preview} alt="" className="w-full h-32 object-cover rounded border" />}
                      <div>
                        <div className="text-xs text-gray-500 mb-1">Display Name</div>
                        <input
                          autoFocus
                          className="w-full border rounded px-2 py-1.5 text-xs outline-none focus:border-blue-400"
                          value={currentPhoto.displayName}
                          onChange={e => {
                            const q = [...wpNamingQueue];
                            q[wpNamingIdx] = { ...q[wpNamingIdx], displayName: e.target.value };
                            setWpNamingQueue(q);
                          }}
                        />
                      </div>
                      <div>
                        <div className="text-xs text-gray-500 mb-1">Sub-folder (optional)</div>
                        <select
                          className="w-full border rounded px-2 py-1.5 text-xs outline-none focus:border-blue-400"
                          value={currentPhoto.subFolder}
                          onChange={e => {
                            const q = [...wpNamingQueue];
                            q[wpNamingIdx] = { ...q[wpNamingIdx], subFolder: e.target.value === '__new__' ? '' : e.target.value };
                            setWpNamingQueue(q);
                            if (e.target.value === '__new__') setWpShowNewFolder(true);
                          }}
                        >
                          <option value="">No sub-folder</option>
                          {workPhotoFolders.map(f => <option key={f} value={f}>{f}</option>)}
                          <option value="__new__">+ New sub-folder…</option>
                        </select>
                        {wpShowNewFolder && (
                          <div className="flex gap-2 mt-1.5">
                            <input
                              className="flex-1 border rounded px-2 py-1 text-xs outline-none focus:border-blue-400"
                              placeholder="Sub-folder name…"
                              value={wpNewFolder}
                              onChange={e => setWpNewFolder(e.target.value)}
                              onKeyDown={e => e.key === 'Enter' && createWorkSubFolder()}
                            />
                            <button onClick={createWorkSubFolder} className="bg-blue-500 text-white text-xs px-2 py-1 rounded hover:bg-blue-600">Add</button>
                          </div>
                        )}
                      </div>
                      <div className="text-xs text-gray-400">{wpNamingIdx + 1} of {wpNamingQueue.length}</div>
                      <div className="flex gap-2">
                        <button
                          onClick={() => {
                            setWpNamingQueue([]);
                            setWpNamingIdx(0);
                            setWpShowNewFolder(false);
                          }}
                          className="flex-1 border rounded py-1.5 text-xs text-gray-600 hover:bg-gray-50"
                        >Cancel</button>
                        <button
                          onClick={() => commitWpPhoto({ id: currentPhoto.id, fileName: currentPhoto.fileName, displayName: currentPhoto.displayName || currentPhoto.fileName, subFolder: currentPhoto.subFolder || '', dataUrl: currentPhoto.dataUrl, preview: currentPhoto.preview, uploadedAt: Date.now() })}
                          className="flex-1 bg-blue-500 text-white rounded py-1.5 text-xs font-bold hover:bg-blue-600"
                        >Save →</button>
                      </div>
                    </div>
                  </div>
                )}

                {/* Header */}
                <div className="flex items-center justify-between">
                  <button onClick={() => { setShowWorkPhotos(false); setWpActiveSub('All'); }}
                    className="text-xs text-gray-500 hover:text-gray-700 font-semibold flex items-center gap-1">
                    ← All Jobs
                  </button>
                  <div className="text-sm font-bold text-gray-800">📸 Work Photos</div>
                  <label className="bg-blue-500 text-white text-xs px-3 py-1.5 rounded cursor-pointer hover:bg-blue-600 font-bold">
                    + Upload
                    <input type="file" accept="image/*" multiple className="hidden" ref={workPhotoFileRef} onChange={handleWorkPhotoSelect} />
                  </label>
                </div>

                {/* Sub-folder tabs */}
                <div className="flex gap-2 overflow-x-auto pb-1">
                  {subFolders.map(sf => (
                    <button key={sf} onClick={() => setWpActiveSub(sf)}
                      className={`shrink-0 text-xs px-3 py-1 rounded-full border font-medium transition-colors ${wpActiveSub === sf ? 'bg-blue-500 text-white border-blue-500' : 'bg-white text-gray-600 border-gray-200 hover:border-blue-300'}`}>
                      {sf}
                      {sf !== 'All' && <span className="ml-1 opacity-60">({workPhotos.filter(p => p.subFolder === sf).length})</span>}
                    </button>
                  ))}
                  {/* New sub-folder button */}
                  <button onClick={() => setWpShowNewFolder(v => !v)}
                    className="shrink-0 text-xs px-3 py-1 rounded-full border border-dashed border-gray-300 text-gray-400 hover:border-blue-300 hover:text-blue-500 transition-colors">
                    + Sub-folder
                  </button>
                </div>

                {/* Inline new-folder input (outside naming modal) */}
                {wpShowNewFolder && !currentPhoto && (
                  <div className="flex gap-2">
                    <input
                      autoFocus
                      className="flex-1 border rounded px-2 py-1.5 text-xs outline-none focus:border-blue-400"
                      placeholder="New sub-folder name…"
                      value={wpNewFolder}
                      onChange={e => setWpNewFolder(e.target.value)}
                      onKeyDown={e => e.key === 'Enter' && createWorkSubFolder()}
                    />
                    <button onClick={createWorkSubFolder} className="bg-blue-500 text-white text-xs px-3 py-1 rounded hover:bg-blue-600">Create</button>
                    <button onClick={() => { setWpShowNewFolder(false); setWpNewFolder(''); }} className="border text-xs px-3 py-1 rounded text-gray-500 hover:bg-gray-50">Cancel</button>
                  </div>
                )}

                {/* Photo grid */}
                {displayPhotos.length === 0 ? (
                  <div className="text-center text-gray-400 text-xs py-12 border-2 border-dashed border-gray-200 rounded-lg">
                    {wpActiveSub === 'All' ? 'No work photos yet — tap + Upload to add' : `No photos in "${wpActiveSub}"`}
                  </div>
                ) : (
                  <div className="grid grid-cols-3 gap-2">
                    {displayPhotos.map(p => (
                      <div key={p.id} className="relative group rounded-lg overflow-hidden bg-gray-100 aspect-square border border-gray-200">
                        {p.preview || p.dataUrl
                          ? <img src={p.preview || p.dataUrl} alt={p.displayName} className="w-full h-full object-cover" />
                          : <div className="w-full h-full flex items-center justify-center text-2xl">📷</div>}
                        <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/70 to-transparent p-1.5">
                          <div className="text-white text-xs font-medium leading-tight truncate">{p.displayName}</div>
                          {p.subFolder && <div className="text-white/60 text-xs leading-tight truncate">{p.subFolder}</div>}
                        </div>
                        <button
                          onClick={() => deleteWorkPhoto(p.id)}
                          className="absolute top-1 right-1 w-5 h-5 bg-red-500 text-white rounded-full text-xs items-center justify-center hidden group-hover:flex leading-none"
                        >✕</button>
                      </div>
                    ))}
                  </div>
                )}

                {/* Sub-folder management */}
                {workPhotoFolders.length > 0 && (
                  <div className="border-t pt-3">
                    <div className="text-xs font-semibold text-gray-500 mb-2">Sub-folders</div>
                    <div className="flex flex-wrap gap-2">
                      {workPhotoFolders.map(f => (
                        <div key={f} className="flex items-center gap-1 bg-gray-100 rounded-full px-2 py-0.5">
                          <span className="text-xs text-gray-700">{f}</span>
                          <span className="text-xs text-gray-400">({workPhotos.filter(p => p.subFolder === f).length})</span>
                          <button
                            onClick={() => saveWorkPhotoFolderList(workPhotoFolders.filter(x => x !== f))}
                            className="text-gray-400 hover:text-red-500 text-xs leading-none ml-0.5"
                          >✕</button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          }

          // ── Job folder detail view ──
          const j = intelFolderJob;
          const isMisc = j.id === '__misc__';
          const jNum = j.num || j.id;
          const folderMedia = isMisc ? [] : intelFiMedia.filter(m => m.jobNum === jNum || m.jobId === j.id);
          const folderReports = isMisc ? [] : intelResults.filter(r => r.jobNum === jNum || r.jobId === j.id);
          const folderPlans = isMisc ? [] : planResults.filter(p => p.jobNum === jNum || p.jobId === j.id);
          const folderAuto = isMisc
            ? autoReports.filter(r => !r.jobNum && !r.jobName)
            : autoReports.filter(r => r.jobNum === jNum || (j.name && (r.jobName||'').toLowerCase() === j.name.toLowerCase()));

          return (
            <div className="space-y-4">
              {/* Folder header */}
              <div className="flex items-center gap-2">
                <button onClick={() => { setIntelFolderJob(null); setIntelJob(''); setIntelPhotos([]); }}
                  className="text-xs text-gray-500 hover:text-gray-700 font-semibold flex items-center gap-1">
                  ← All Jobs
                </button>
                <div className="text-gray-300">|</div>
                <div className="text-sm font-bold text-gray-800">📂 {j.num ? `#${j.num}` : j.id} · {j.name}</div>
              </div>

              {/* Media log */}
              <div className="bg-white rounded-lg border p-3">
                <div className="font-semibold text-sm text-gray-700 mb-2">
                  📷 Field Media Log <span className="font-normal text-gray-400">({folderMedia.length} files)</span>
                </div>
                {folderMedia.length > 0 && (
                  <div className="flex flex-wrap gap-2 mb-3">
                    {folderMedia.map((m, i) => (
                      <div key={i} className="text-center">
                        <div className="w-16 h-14 bg-gray-100 rounded border flex items-center justify-center text-xl">
                          {m.fileType === 'video' ? '🎥' : '📷'}
                        </div>
                        <div className="text-xs text-gray-500 mt-0.5 w-16 truncate">{m.fileName}</div>
                        <div className="text-xs text-gray-400">{m.date}</div>
                      </div>
                    ))}
                  </div>
                )}

                {/* Upload new photos */}
                <div className="border-t pt-3 space-y-2">
                  {planResults.length > 0 && (
                    <select value={intelPlanIdx} onChange={e => setIntelPlanIdx(e.target.value)}
                      className="w-full border rounded px-2 py-1.5 text-xs outline-none focus:border-blue-400">
                      <option value="">Cross-reference with a plan (optional)…</option>
                      {planResults.map((r, i) => (
                        <option key={i} value={i}>{r.jobName||r.jobNum||'Unknown'} · {r.fileName} ({r.date})</option>
                      ))}
                    </select>
                  )}

                  {/* Geo tracking toggle */}
                  <div className="flex items-center justify-between bg-gray-50 border border-gray-200 rounded-lg px-3 py-2">
                    <div>
                      <div className="text-xs font-semibold text-gray-700">📍 GPS Location Verification</div>
                      <div className="text-xs text-gray-400 mt-0.5">
                        {geoEnabled ? 'Only photos taken within 0.5 mi of this job site are analyzed' : 'Off — all photos accepted regardless of location'}
                      </div>
                    </div>
                    <button
                      onClick={toggleGeo}
                      className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 focus:outline-none ${geoEnabled ? 'bg-green-500' : 'bg-gray-300'}`}
                    >
                      <span className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow transform transition-transform duration-200 ${geoEnabled ? 'translate-x-5' : 'translate-x-0'}`} />
                    </button>
                  </div>

                  <label className="block border-2 border-dashed border-gray-200 rounded-lg p-4 text-center cursor-pointer hover:border-yellow-400 transition-colors">
                    <div className="text-2xl mb-0.5">📷</div>
                    <div className="text-xs font-medium text-gray-600">Add site photos / videos</div>
                    <div className="text-xs text-gray-400">{geoEnabled ? 'GPS verified · off-site photos blocked' : 'GPS verification off · all photos accepted'}</div>
                    <input type="file" accept="image/*,video/*" multiple className="hidden" ref={intelFileRef}
                      onChange={e => handlePhotoUpload(e, j.address || j.location || j.name)} />
                  </label>

                  {intelPhotos.length > 0 && (() => {
                    const images = intelPhotos.filter(p => !p.isVideo);
                    const videos = intelPhotos.filter(p => p.isVideo);
                    const onSite  = images.filter(p => p.geo?.onSite === true);
                    const offSite = images.filter(p => p.geo?.onSite === false);
                    const noGps   = images.filter(p => p.geo?.noGps);
                    const unknown = images.filter(p => !p.geo?.noGps && p.geo?.onSite === null);
                    const hasOffSite = offSite.length > 0;
                    const analyzable = images.filter(p => p.geo?.onSite !== false); // on-site + no-gps + unknown

                    return (
                      <div className="space-y-2">
                        {/* Geo summary bar */}
                        <div className="flex flex-wrap gap-1.5 text-xs">
                          {geoEnabled && onSite.length > 0  && <span className="bg-green-100 text-green-700 px-2 py-0.5 rounded-full font-medium">✅ {onSite.length} on-site</span>}
                          {geoEnabled && offSite.length > 0 && <span className="bg-red-100 text-red-700 px-2 py-0.5 rounded-full font-medium">🚫 {offSite.length} off-site</span>}
                          {geoEnabled && noGps.length > 0   && <span className="bg-gray-100 text-gray-600 px-2 py-0.5 rounded-full font-medium">📍 {noGps.length} no GPS</span>}
                          {geoEnabled && unknown.length > 0 && <span className="bg-yellow-100 text-yellow-700 px-2 py-0.5 rounded-full font-medium">⏳ {unknown.length} checking…</span>}
                          {!geoEnabled && images.length > 0 && <span className="bg-gray-100 text-gray-600 px-2 py-0.5 rounded-full font-medium">📍 GPS off · {images.length} photo{images.length!==1?'s':''} accepted</span>}
                          {videos.length > 0  && <span className="bg-blue-100 text-blue-700 px-2 py-0.5 rounded-full font-medium">🎥 {videos.length} video</span>}
                        </div>

                        {/* Thumbnails with geo badge */}
                        <div className="flex gap-1.5 overflow-x-auto pb-1">
                          {intelPhotos.map((p, i) => {
                            const geo = p.geo || {};
                            let badgeBg = 'bg-gray-500', badgeText = '📍', badgeTip = 'No GPS data';
                            if (p.isVideo) { badgeBg = 'bg-blue-600'; badgeText = '🎥'; badgeTip = 'Video — logged only'; }
                            else if (geo.noGps) { badgeBg = 'bg-gray-400'; badgeText = '📍'; badgeTip = 'No GPS in file'; }
                            else if (geo.onSite === true)  { badgeBg = 'bg-green-500'; badgeText = '✅'; badgeTip = `On-site · ${geo.distanceMiles?.toFixed(2)} mi from job`; }
                            else if (geo.onSite === false) { badgeBg = 'bg-red-500';   badgeText = '🚫'; badgeTip = `Off-site · ${geo.distanceMiles?.toFixed(1)} mi from job`; }
                            else { badgeBg = 'bg-yellow-400'; badgeText = '⏳'; badgeTip = 'Checking location…'; }

                            return (
                              <div key={i} className="relative shrink-0" title={badgeTip}>
                                {p.isVideo
                                  ? <div className="w-16 h-14 bg-gray-800 rounded flex items-center justify-center text-xl">🎥</div>
                                  : <img src={p.preview} alt={p.name} className={`w-16 h-14 object-cover rounded border-2 ${geo.onSite === false ? 'border-red-400 opacity-60' : geo.onSite === true ? 'border-green-400' : 'border-gray-200'}`} />}
                                <div className={`absolute bottom-0.5 left-0.5 ${badgeBg} rounded text-white text-xs px-0.5 leading-tight`}>{badgeText}</div>
                                <button onClick={() => removePhoto(i)}
                                  className="absolute -top-1 -right-1 w-4 h-4 bg-red-500 text-white rounded-full text-xs flex items-center justify-center leading-none">✕</button>
                              </div>
                            );
                          })}
                        </div>

                        {/* Off-site warning */}
                        {geoEnabled && hasOffSite && (
                          <div className="bg-red-50 border border-red-200 rounded p-2 text-xs text-red-700">
                            <span className="font-semibold">🚫 {offSite.length} photo{offSite.length!==1?'s':''} taken more than 0.5 mi from this job site</span> — {offSite.map(p=>p.name).join(', ')}
                            <br />Off-site photos are excluded from analysis. Remove them or proceed with on-site photos only.
                          </div>
                        )}

                        {geoEnabled && noGps.length > 0 && (
                          <div className="bg-gray-50 border border-gray-200 rounded p-2 text-xs text-gray-600">
                            <span className="font-semibold">📍 {noGps.length} photo{noGps.length!==1?'s':''} have no GPS data</span> — included in analysis but location unverified.
                            Make sure Location is enabled in Meta View app settings.
                          </div>
                        )}

                        <div className="text-xs text-gray-500">
                          {analyzable.length} photo{analyzable.length!==1?'s':''} will be analyzed
                          {videos.length > 0 ? ` · ${videos.length} video${videos.length!==1?'s':''} logged only` : ''}
                          {intelPlanIdx !== '' ? ' · cross-referencing with plan' : ''}
                        </div>

                        {!isDriverUser && (
                        <>
                        <button onClick={analyzeIntel} disabled={intelAnalyzing || analyzable.length === 0}
                          className="w-full bg-yellow-400 text-black font-bold text-sm py-2 rounded hover:bg-yellow-300 disabled:opacity-50 transition-colors">
                          {intelAnalyzing ? "⏳ Analyzing site…" : `🔍 Generate Field Intel Report (${analyzable.length} photo${analyzable.length!==1?'s':''})`}
                        </button>

                        {intelAnalyzing && (
                          <div className="bg-blue-50 border border-blue-200 rounded p-2 text-xs text-blue-700 text-center">
                            ⏳ Claude is analyzing your site photos{intelPlanIdx !== '' ? ', cross-referencing with the civil plan,' : ''} generating surface area estimates, phasing, and mix quantities…
                          </div>
                        )}
                        </>
                        )}
                      </div>
                    );
                  })()}
                </div>
              </div>

              {/* Reports for this job */}
              {folderReports.length > 0 && (
                <div className="space-y-3">
                  <div className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Field Intel Reports ({folderReports.length})</div>
                  {folderReports.map((r, i) => (
                    <AnalysisCard key={i} result={r} headerColor="bg-blue-900"
                      onPushToPricing={pushToPricing}
                      onDelete={() => deleteIntelResult(intelResults.indexOf(r))} />
                  ))}
                </div>
              )}

              {/* Civil plans for this job */}
              {folderPlans.length > 0 && (
                <div className="space-y-3">
                  <div className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Civil Plan Analyses ({folderPlans.length})</div>
                  {folderPlans.map((r, i) => (
                    <AnalysisCard key={i} result={r} headerColor="bg-gray-800"
                      onPushToPricing={pushToPricing}
                      onDelete={() => deletePlanResult(planResults.indexOf(r))} />
                  ))}
                </div>
              )}

              {/* Auto-captured reports from iOS Shortcut */}
              {folderAuto.length > 0 && (
                <div className="space-y-3">
                  <div className="text-xs font-semibold text-gray-500 uppercase tracking-wide">📱 Auto-Captured Reports ({folderAuto.length})</div>
                  {folderAuto.map((r, i) => (
                    <div key={i} className="bg-white rounded-lg border border-emerald-200 p-3">
                      <div className="flex justify-between items-center mb-1.5">
                        <div className="text-xs font-bold text-gray-800">
                          📱 Auto Report · {r.withinRange ? '✅ On-site' : r.distanceMiles != null ? `⚠ ${r.distanceMiles} mi` : '📍 No GPS'}
                        </div>
                        <div className="text-xs text-gray-400">{r.date}</div>
                      </div>
                      {r.note && <div className="text-xs text-blue-600 mb-1">📝 {r.note}</div>}
                      <pre className="text-xs text-gray-600 whitespace-pre-wrap leading-relaxed max-h-56 overflow-y-auto font-sans">{r.analysis}</pre>
                    </div>
                  ))}
                </div>
              )}

              {folderReports.length === 0 && folderPlans.length === 0 && folderAuto.length === 0 && (
                <div className="text-center text-sm text-gray-400 py-4">
                  No reports yet for this job. Upload photos above and run analysis.
                </div>
              )}
            </div>
          );
        })()}

        {/* ════ CONFLICTS ════ */}
        {tab === "Conflicts" && (() => {
          const activeConflicts = planConflicts.filter(c => {
            if (c._planConflict) {
              if (!lowbedPlan || !c._primaryMove) return true;
              const _cj = lowbedPlan.jobs[c._primaryMove.jobIdx];
              if (!_cj) return true;
              const _cm = _cj.moves[c._primaryMove.moveIdx];
              return !(_cm && _cm.overridden);
            }
            try { return !JSON.parse(localStorage.getItem('conflict_override_' + c.id) || 'false'); } catch(e) { return true; }
          });
          const overriddenConflicts = planConflicts.filter(c => !activeConflicts.includes(c));
          const isEquipConflict = (c) => c.type === 'Equipment Double-Booked' || c.type === 'Equipment Not Returned' || c.type.toLowerCase().includes('equipment');
          const isDriverConflict = (c) => c.type === 'Driver Double-Booked' || c.type === 'Driver Unavailable' || c.type.toLowerCase().includes('driver');
          return (
            <div className="space-y-3">
              <div className="text-sm font-semibold text-gray-600">{activeConflicts.length} Active Conflict{activeConflicts.length !== 1 ? "s" : ""} Detected</div>
              {activeConflicts.length === 0 && (
                <div className="rounded-lg border border-green-200 bg-green-50 p-4 text-center text-sm text-green-700">
                  No active conflicts detected.
                </div>
              )}
              {activeConflicts.map(c => (
                <div key={c.id} className={`rounded-lg border p-3 ${severityColor(c.severity)}`}>
                  <div className="flex justify-between items-start mb-2">
                    <span className="text-xs font-bold">{c.id} · {c.type}</span>
                    <span className={`text-xs px-2 py-0.5 rounded-full font-bold border ${severityColor(c.severity)}`}>{c.severity}</span>
                  </div>
                  <p className="text-xs text-gray-700 mb-2 leading-relaxed">{c.desc}</p>
                  <div className="bg-white bg-opacity-70 rounded p-2 text-xs mb-2">
                    <span className="font-semibold">Suggested Fix: </span>{c.resolution}
                  </div>
                  <div className="text-xs text-gray-500 mb-2">Affected Job: {c.affectedJob}</div>
                  <div style={{display:'flex',flexWrap:'wrap',gap:'6px',marginTop:'6px'}}>
                    {isEquipConflict(c) && c._planConflict && (
                      <button onClick={() => { const opts = getAvailableEquipment(c); setConflictModal({ type:'reassignEquip', conflict: c, options: opts }); }}
                        style={{background:'#5ab4f5',color:'#000',border:'none',borderRadius:'4px',padding:'5px 10px',fontSize:'11px',fontWeight:700,cursor:'pointer',fontFamily:"'DM Mono',monospace"}}>
                        🔄 Reassign Equipment
                      </button>
                    )}
                    {isDriverConflict(c) && (
                      <button onClick={() => { if (!c._planConflict) { window.alert('Driver reassignment is only available for plan-detected conflicts.'); return; } const opts = getAvailableDrivers(c); setConflictModal({ type:'reassignDriver', conflict: c, options: opts }); }}
                        style={{background:'#7ecb8f',color:'#000',border:'none',borderRadius:'4px',padding:'5px 10px',fontSize:'11px',fontWeight:700,cursor:'pointer',fontFamily:"'DM Mono',monospace"}}>
                        👤 Reassign Driver
                      </button>
                    )}
                    {c._planConflict && (
                      <button onClick={() => deferMove(c)}
                        style={{background:'var(--stripe)',color:'#000',border:'none',borderRadius:'4px',padding:'5px 10px',fontSize:'11px',fontWeight:700,cursor:'pointer',fontFamily:"'DM Mono',monospace"}}>
                        📅 Defer 1 Day
                      </button>
                    )}
                    <button onClick={() => overrideConflict(c)}
                      style={{background:'var(--orange)',color:'#fff',border:'none',borderRadius:'4px',padding:'5px 10px',fontSize:'11px',fontWeight:700,cursor:'pointer',fontFamily:"'DM Mono',monospace"}}>
                      ⚠ Override
                    </button>
                  </div>
                </div>
              ))}
              {overriddenConflicts.length > 0 && (
                <div style={{marginTop:'12px'}}>
                  <button onClick={() => setShowOverridden(s => !s)}
                    style={{background:'transparent',border:'1px solid var(--asphalt-light)',borderRadius:'4px',padding:'5px 10px',fontSize:'11px',fontWeight:700,color:'var(--concrete-dim)',cursor:'pointer',fontFamily:"'DM Mono',monospace",width:'100%',textAlign:'left'}}>
                    {showOverridden ? '▾' : '▸'} {overriddenConflicts.length} Overridden Conflict{overriddenConflicts.length !== 1 ? 's' : ''}
                  </button>
                  {showOverridden && (
                    <div className="space-y-2 mt-2">
                      {overriddenConflicts.map(c => {
                        let note = '(no note)';
                        if (c._planConflict && c._primaryMove && lowbedPlan) {
                          const _oj = lowbedPlan.jobs[c._primaryMove.jobIdx];
                          const _om = _oj && _oj.moves[c._primaryMove.moveIdx];
                          if (_om) note = _om.overrideNote || note;
                        } else {
                          try { note = localStorage.getItem('conflict_override_note_' + c.id) || note; } catch(e){}
                        }
                        return (
                          <div key={c.id} style={{border:'1px solid var(--asphalt-light)',borderRadius:'6px',padding:'10px',opacity:0.65}}>
                            <div style={{display:'flex',justifyContent:'space-between',marginBottom:'4px'}}>
                              <span style={{fontSize:'11px',fontWeight:700}}>{c.id} · {c.type}</span>
                              <span style={{fontSize:'10px',background:'var(--asphalt-light)',borderRadius:'3px',padding:'1px 6px',color:'var(--concrete-dim)'}}>Overridden</span>
                            </div>
                            <div style={{fontSize:'11px',color:'var(--concrete-dim)',marginBottom:'3px'}}>{c.desc}</div>
                            <div style={{fontSize:'10px',color:'var(--orange)'}}>Note: {note}</div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })()}
        {conflictModal && (
          <div style={{position:'fixed',inset:0,background:'rgba(0,0,0,0.7)',zIndex:9999,display:'flex',alignItems:'center',justifyContent:'center',padding:'16px'}}>
            <div style={{background:'var(--asphalt-mid)',border:'1px solid var(--stripe)',borderRadius:'10px',padding:'20px',maxWidth:'360px',width:'100%',maxHeight:'80vh',display:'flex',flexDirection:'column'}}>
              <div style={{fontWeight:700,fontSize:'14px',marginBottom:'4px',fontFamily:"'DM Mono',monospace",color:'var(--stripe)'}}>
                {conflictModal.type === 'reassignEquip' ? '🔄 Reassign Equipment' : '👤 Reassign Driver'}
              </div>
              <div style={{fontSize:'11px',color:'var(--concrete-dim)',marginBottom:'12px'}}>
                {conflictModal.type === 'reassignEquip' ? 'Select a replacement not assigned during this window:' : 'Select an available driver not assigned during this window:'}
              </div>
              <div style={{overflowY:'auto',flex:1,marginBottom:'12px'}}>
                {conflictModal.options.length === 0 && (
                  <div style={{fontSize:'12px',color:'var(--concrete-dim)',textAlign:'center',padding:'12px'}}>
                    No available {conflictModal.type === 'reassignEquip' ? 'equipment' : 'drivers'} found for this window.
                  </div>
                )}
                {conflictModal.options.map((opt, i) => (
                  <button key={i}
                    onClick={() => { if (conflictModal.type === 'reassignEquip') { reassignEquipment(conflictModal.conflict, opt); } else { reassignDriver(conflictModal.conflict, opt); } }}
                    style={{display:'block',width:'100%',textAlign:'left',background:'var(--asphalt-light)',border:'1px solid var(--asphalt-light)',borderRadius:'5px',padding:'8px 10px',marginBottom:'6px',color:'var(--white)',fontSize:'12px',cursor:'pointer',fontFamily:"'DM Mono',monospace"}}>
                    {conflictModal.type === 'reassignEquip' ? opt.name + ' (' + opt.type + ')' : opt}
                  </button>
                ))}
              </div>
              <button onClick={() => setConflictModal(null)}
                style={{background:'transparent',border:'1px solid var(--asphalt-light)',borderRadius:'4px',padding:'7px',fontSize:'12px',color:'var(--concrete-dim)',cursor:'pointer',fontFamily:"'DM Mono',monospace"}}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* ════ EXPORT ════ */}
        {tab === "Export" && (() => {
          const [schedCapturing, setSchedCapturing] = React.useState(false);

          const exportDispatchPDF = () => {
            const plan = (() => { try { return JSON.parse(localStorage.getItem('dmc_lowbed_plan') || 'null'); } catch(e){ return null; } })();
            const today = new Date().toLocaleDateString('en-US', { weekday:'long', year:'numeric', month:'long', day:'numeric' });
            let rows = '';
            if (plan && plan.jobs && plan.jobs.length) {
              plan.jobs.forEach(job => {
                rows += `<tr><td colspan="6" style="background:#f0f0f0;font-weight:bold;padding:8px 6px;border-top:2px solid #333;">${job.name || job.id || 'Unnamed Job'}</td></tr>`;
                (job.moves || []).forEach((move, idx) => {
                  rows += `<tr><td style="padding:6px;border:1px solid #ccc;text-align:center;">${idx + 1}</td><td style="padding:6px;border:1px solid #ccc;">${move.equipment || '\u2014'}</td><td style="padding:6px;border:1px solid #ccc;">${move.from || '\u2014'}</td><td style="padding:6px;border:1px solid #ccc;">${move.to || '\u2014'}</td><td style="padding:6px;border:1px solid #ccc;">${move.assignedDriver || move.driver || '\u2014'}</td><td style="padding:6px;border:1px solid #ccc;">${move.status || '\u2014'}</td></tr>`;
                });
              });
            } else {
              rows = '<tr><td colspan="6" style="padding:12px;text-align:center;color:#666;">No lowbed plan data found in localStorage.</td></tr>';
            }
            const printHTML = '<div style="font-family:\'Courier New\',monospace;color:#000;background:#fff;padding:24px;"><div style="text-align:center;margin-bottom:20px;border-bottom:3px solid #000;padding-bottom:16px;"><div style="font-size:28px;font-weight:900;letter-spacing:4px;">DMC CONSTRUCTION</div><div style="font-size:14px;letter-spacing:2px;margin-top:4px;">DISPATCH SHEET</div><div style="font-size:12px;color:#444;margin-top:6px;">' + today + '</div></div><table style="width:100%;border-collapse:collapse;font-size:12px;"><thead><tr style="background:#222;color:#fff;"><th style="padding:8px 6px;border:1px solid #333;width:40px;">#</th><th style="padding:8px 6px;border:1px solid #333;">Equipment</th><th style="padding:8px 6px;border:1px solid #333;">From</th><th style="padding:8px 6px;border:1px solid #333;">To</th><th style="padding:8px 6px;border:1px solid #333;">Driver</th><th style="padding:8px 6px;border:1px solid #333;">Status</th></tr></thead><tbody>' + rows + '</tbody></table><div style="margin-top:20px;font-size:10px;color:#888;text-align:right;">Generated by Heimdall \xb7 ' + today + '</div></div>';
            const old = document.getElementById('__dmc_print_root__');
            if (old) old.parentNode.removeChild(old);
            const wrapper = document.createElement('div');
            wrapper.id = '__dmc_print_root__';
            wrapper.innerHTML = printHTML;
            document.body.appendChild(wrapper);
            const styleId = '__dmc_print_style__';
            let styleEl = document.getElementById(styleId);
            if (!styleEl) { styleEl = document.createElement('style'); styleEl.id = styleId; styleEl.media = 'print'; document.head.appendChild(styleEl); }
            styleEl.textContent = '@media print { body > *:not(#__dmc_print_root__) { display: none !important; } #__dmc_print_root__ { display: block !important; } }';
            window.print();
            setTimeout(() => { const el = document.getElementById('__dmc_print_root__'); if (el) el.parentNode.removeChild(el); }, 2000);
          };

          const exportMovementCSV = () => {
            const raw = (() => { try { return JSON.parse(localStorage.getItem('dmc_eq_movement_log') || '[]'); } catch(e){ return []; } })();
            const dateStr = new Date().toISOString().slice(0,10);
            const headers = ['Date','Equipment','From Job','To Job','Driver','Status','Notes'];
            const csvRows = raw.map(r => [r.date||r.timestamp||'', r.equipment||r.equipmentName||'', r.fromJob||r.from||'', r.toJob||r.to||'', r.driver||r.assignedDriver||'', r.status||'', r.notes||''].map(v => '"' + String(v).replace(/"/g,'""') + '"').join(','));
            const csv = [headers.join(','), ...csvRows].join('\n');
            const blob = new Blob([csv], { type: 'text/csv' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url; a.download = 'equipment-log-' + dateStr + '.csv';
            document.body.appendChild(a); a.click();
            setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 500);
          };

          const captureSchedulePNG = async (setCapturing) => {
            setCapturing(true);
            try {
              if (!window.html2canvas) {
                await new Promise((resolve, reject) => {
                  const s = document.createElement('script');
                  s.src = 'https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js';
                  s.onload = resolve; s.onerror = reject;
                  document.head.appendChild(s);
                });
              }
              const target = document.querySelector('[data-schedule-tab]') || document.body;
              const canvas = await window.html2canvas(target, { useCORS: true, scale: 2 });
              const dateStr = new Date().toISOString().slice(0,10);
              const url = canvas.toDataURL('image/png');
              const a = document.createElement('a');
              a.href = url; a.download = 'schedule-' + dateStr + '.png';
              document.body.appendChild(a); a.click();
              setTimeout(() => document.body.removeChild(a), 500);
            } catch(e) {
              alert('Capture failed: ' + e.message);
            } finally {
              setCapturing(false);
            }
          };

          const exportGPSCSV = () => {
            if (!gpsDevices || gpsDevices.length === 0) { alert('No GPS data loaded \u2014 visit Dashboard first.'); return; }
            const headers = ['Device Name','Address','Speed','Status','Last Updated'];
            const csvRows = gpsDevices.map(dev => {
              const name = getDeviceName ? getDeviceName(dev) : (dev.display_name || dev.device_id || '');
              const addr = getDeviceAddress ? getDeviceAddress(dev) : ((dev.latest_device_point && dev.latest_device_point.formatted_address) || '');
              const spd = dev.latest_device_point && dev.latest_device_point.speed != null ? Math.round(dev.latest_device_point.speed) + ' mph' : '0 mph';
              const st = getDeviceStatus ? getDeviceStatus(dev) : { label: '' };
              const updated = (dev.latest_device_point && (dev.latest_device_point.dt_tracker || dev.latest_device_point.dt_server)) || '';
              return [name, addr, spd, st.label, updated].map(v => '"' + String(v||'').replace(/"/g,'""') + '"').join(',');
            });
            const csv = [headers.join(','), ...csvRows].join('\n');
            const timestamp = new Date().toISOString().replace(/[:.]/g,'-').slice(0,19);
            const blob = new Blob([csv], { type: 'text/csv' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url; a.download = 'gps-snapshot-' + timestamp + '.csv';
            document.body.appendChild(a); a.click();
            setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 500);
          };

          const cardStyle = { background:'rgba(255,255,255,0.03)', border:'1px solid rgba(255,255,255,0.1)', borderRadius:'10px', padding:'20px', fontFamily:"'DM Mono',monospace", display:'flex', flexDirection:'column', gap:'10px' };
          const titleStyle = { fontSize:'14px', fontWeight:'700', color:'var(--chalk, #f9f7f3)', letterSpacing:'0.5px' };
          const descStyle = { fontSize:'11px', color:'var(--concrete-dim, #9b9488)', lineHeight:'1.5' };
          const btnStyle = { marginTop:'auto', background:'rgba(245,197,24,0.15)', border:'1px solid rgba(245,197,24,0.4)', borderRadius:'6px', color:'#f5c518', fontFamily:"'DM Mono',monospace", fontSize:'11px', fontWeight:'700', letterSpacing:'1px', padding:'9px 14px', cursor:'pointer', textTransform:'uppercase', transition:'background 0.15s' };

          return (
            <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'16px' }}>

              {/* Card 1 — Dispatch PDF */}
              <div style={cardStyle}>
                <div style={titleStyle}>📋 Dispatch Sheet</div>
                <div style={descStyle}>Print current lowbed plan as a formatted sheet.</div>
                <button style={btnStyle}
                  onMouseEnter={e => e.currentTarget.style.background='rgba(245,197,24,0.28)'}
                  onMouseLeave={e => e.currentTarget.style.background='rgba(245,197,24,0.15)'}
                  onClick={exportDispatchPDF}>
                  Print Dispatch Sheet
                </button>
              </div>

              {/* Card 2 — Movement CSV */}
              <div style={cardStyle}>
                <div style={titleStyle}>🚛 Movement Log</div>
                <div style={descStyle}>Download full equipment movement history.</div>
                <button style={btnStyle}
                  onMouseEnter={e => e.currentTarget.style.background='rgba(245,197,24,0.28)'}
                  onMouseLeave={e => e.currentTarget.style.background='rgba(245,197,24,0.15)'}
                  onClick={exportMovementCSV}>
                  Download CSV
                </button>
              </div>

              {/* Card 3 — Schedule PNG */}
              <div style={cardStyle}>
                <div style={titleStyle}>📸 Schedule Snapshot</div>
                <div style={descStyle}>Capture the daily schedule as an image.</div>
                <button style={Object.assign({}, btnStyle, { opacity: schedCapturing ? 0.6 : 1, cursor: schedCapturing ? 'not-allowed' : 'pointer' })}
                  onMouseEnter={e => { if (!schedCapturing) e.currentTarget.style.background='rgba(245,197,24,0.28)'; }}
                  onMouseLeave={e => e.currentTarget.style.background='rgba(245,197,24,0.15)'}
                  onClick={() => { if (!schedCapturing) captureSchedulePNG(setSchedCapturing); }}
                  disabled={schedCapturing}>
                  {schedCapturing ? '\u23f3 Capturing\u2026' : 'Capture Schedule'}
                </button>
              </div>

              {/* Card 4 — GPS CSV */}
              <div style={cardStyle}>
                <div style={titleStyle}>📡 GPS Report</div>
                <div style={descStyle}>Export current device locations and status.</div>
                <button style={btnStyle}
                  onMouseEnter={e => e.currentTarget.style.background='rgba(245,197,24,0.28)'}
                  onMouseLeave={e => e.currentTarget.style.background='rgba(245,197,24,0.15)'}
                  onClick={exportGPSCSV}>
                  Export GPS Report
                </button>
              </div>

            </div>
          );
        })()}

      </div>

      {/* ── Equipment Picker Overlay — DJ and Don only ── */}
      {pickerDeviceId && isAdminUser && (() => {
        const devName = (() => { const d = gpsDevices.find(x => x.device_id === pickerDeviceId); return d ? getDeviceName(d) : pickerDeviceId; })();
        const grp = lowbedGroups.find(g => g.deviceId === pickerDeviceId);
        const existingIds = (grp ? grp.items : []).map(i => i.id);
        const searchLower = pickerSearch.toLowerCase();
        const ALLOWED_PICKER_TYPES = ['paver','roller','skid_steer','excavator','mtv'];
        const visible = fleetItems.filter(eq =>
          !existingIds.includes(eq.id) &&
          ALLOWED_PICKER_TYPES.includes(eq.type||'') &&
          (!searchLower || eq.name.toLowerCase().includes(searchLower) || (eq.type||'').toLowerCase().includes(searchLower) || (eq.category||'').toLowerCase().includes(searchLower))
        );
        return (
          <div onClick={() => setPickerDeviceId(null)}
            style={{position:'fixed',inset:0,background:'rgba(0,0,0,0.75)',zIndex:9600,display:'flex',alignItems:'center',justifyContent:'center',padding:'20px'}}>
            <div onClick={e => e.stopPropagation()}
              style={{background:'var(--asphalt-mid)',border:'1px solid rgba(245,197,24,0.3)',borderRadius:'10px',width:'100%',maxWidth:'460px',maxHeight:'80vh',display:'flex',flexDirection:'column',boxShadow:'0 20px 60px rgba(0,0,0,0.8)'}}>
              <div style={{display:'flex',alignItems:'center',gap:'10px',padding:'14px 18px',borderBottom:'1px solid var(--asphalt-light)',flexShrink:0}}>
                <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'18px',letterSpacing:'2px',color:'var(--stripe)',flex:1}}>
                  🚚 {devName} — Add Equipment
                </div>
                <button onClick={() => setPickerDeviceId(null)} style={{background:'none',border:'none',color:'var(--concrete-dim)',fontSize:'16px',cursor:'pointer'}}>✕</button>
              </div>
              {/* Current load */}
              {grp && grp.items.length > 0 &&
                <div style={{padding:'8px 16px',background:'rgba(245,197,24,0.05)',borderBottom:'1px solid rgba(245,197,24,0.1)',flexShrink:0}}>
                  <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',letterSpacing:'1px',color:'var(--concrete-dim)',marginBottom:'5px'}}>CURRENT LOAD</div>
                  <div style={{display:'flex',flexWrap:'wrap',gap:'5px'}}>
                    {grp.items.map(chip =>
                      <span key={chip.id} style={{display:'inline-flex',alignItems:'center',gap:'4px',background:'rgba(245,197,24,0.12)',border:'1px solid rgba(245,197,24,0.3)',borderRadius:'10px',padding:'3px 8px',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--stripe)'}}>
                        {EQ_ICONS[chip.type]||'📦'} {chip.name}
                        <button onClick={() => removeFromGroup(pickerDeviceId, chip.id)} style={{background:'none',border:'none',color:'rgba(245,197,24,0.5)',cursor:'pointer',fontSize:'10px',lineHeight:1,padding:'0 0 0 2px'}}>✕</button>
                      </span>
                    )}
                  </div>
                </div>}
              {/* Search */}
              <div style={{padding:'10px 16px',flexShrink:0}}>
                <input value={pickerSearch} onChange={e => setPickerSearch(e.target.value)}
                  placeholder="Search equipment…"
                  style={{width:'100%',background:'#252525',border:'1px solid #333',borderRadius:'5px',color:'var(--white)',fontFamily:"'DM Mono',monospace",fontSize:'11px',padding:'7px 10px',boxSizing:'border-box'}}
                  autoFocus />
              </div>
              {/* Equipment list */}
              <div style={{flex:1,overflowY:'auto',padding:'0 8px 10px'}}>
                {visible.length === 0
                  ? <div style={{padding:'20px',textAlign:'center',color:'var(--concrete-dim)',fontFamily:"'DM Mono',monospace",fontSize:'10px'}}>
                      {fleetItems.length === 0 ? 'No equipment in fleet. Add equipment in the main app first.' : 'No matches.'}
                    </div>
                  : visible.map(eq => {
                    const rule = LOWBED_RULES[eq.type] || {loadClass:'light'};
                    const grpItems = grp ? grp.items : [];
                    const compat = checkCompat(eq.type, grpItems);
                    return (
                      <div key={eq.id}
                        onClick={() => { if (!compat.ok) { alert('⚠️ '+compat.reason); return; } addToGroup(pickerDeviceId, eq); }}
                        style={{display:'flex',alignItems:'center',gap:'10px',padding:'8px 10px',borderRadius:'6px',cursor:compat.ok?'pointer':'not-allowed',
                          opacity:compat.ok?1:0.45,background:'transparent',transition:'background 0.1s'}}
                        onMouseEnter={e => { if(compat.ok) e.currentTarget.style.background='rgba(245,197,24,0.06)'; }}
                        onMouseLeave={e => { e.currentTarget.style.background='transparent'; }}>
                        <span style={{fontSize:'18px',flexShrink:0}}>{EQ_ICONS[eq.type]||'📦'}</span>
                        <div style={{flex:1,minWidth:0}}>
                          <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,color:'var(--white)'}}>{eq.name}</div>
                          <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'var(--concrete-dim)'}}>{eq.type}{eq.category?' · '+eq.category:''}{eq.make?' · '+eq.make:''}</div>
                        </div>
                        <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',padding:'2px 7px',borderRadius:'8px',flexShrink:0,
                          background:compat.ok?'rgba(126,203,143,0.1)':'rgba(217,79,61,0.1)',
                          color:compat.ok?'#7ecb8f':'var(--red)',
                          border:`1px solid ${compat.ok?'rgba(126,203,143,0.3)':'rgba(217,79,61,0.3)'}`}}>
                          {compat.ok ? rule.loadClass : '⚠ incompatible'}
                        </span>
                      </div>
                    );
                  })}
              </div>
              <div style={{padding:'10px 16px',borderTop:'1px solid var(--asphalt-light)',display:'flex',justifyContent:'flex-end',flexShrink:0}}>
                <button onClick={() => setPickerDeviceId(null)}
                  style={{background:'rgba(245,197,24,0.1)',border:'1px solid rgba(245,197,24,0.4)',borderRadius:'5px',color:'var(--stripe)',fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,padding:'7px 18px',cursor:'pointer'}}>
                  Done
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ── Manual Lowbed Move Builder ── */}
      {/* ── Manual Move Mode Picker (admin only) ── */}
      {showManualMove === 'pick' && (
        <div onClick={() => setShowManualMove(false)}
          style={{position:'fixed',inset:0,background:'rgba(0,0,0,0.75)',zIndex:9600,display:'flex',alignItems:'center',justifyContent:'center',padding:'20px'}}>
          <div onClick={e => e.stopPropagation()}
            style={{background:'var(--asphalt-mid)',border:'1px solid rgba(245,197,24,0.3)',borderRadius:'10px',width:'100%',maxWidth:'380px',boxShadow:'0 20px 60px rgba(0,0,0,0.8)',overflow:'hidden'}}>
            <div style={{padding:'18px 20px',borderBottom:'1px solid var(--asphalt-light)'}}>
              <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'18px',letterSpacing:'2px',color:'var(--stripe)'}}>🚛 Manual Lowbed Move</div>
              <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)',marginTop:'4px'}}>What are you setting up?</div>
            </div>
            <div style={{display:'flex',flexDirection:'column',gap:'8px',padding:'16px 20px'}}>
              <button onClick={() => { setManualMoveMode('single'); setShowManualMove(true); }}
                style={{display:'flex',alignItems:'center',gap:'12px',padding:'14px 16px',background:'rgba(126,203,143,0.06)',border:'1px solid rgba(126,203,143,0.25)',borderRadius:'8px',cursor:'pointer',textAlign:'left'}}>
                <span style={{fontSize:'22px'}}>🚚</span>
                <div>
                  <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'15px',letterSpacing:'1px',color:'#7ecb8f'}}>Single Move</div>
                  <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)'}}>One lowbed trip — equipment compatibility rules apply</div>
                </div>
              </button>
              <button onClick={() => { setManualMoveMode('job'); setShowManualMove(true); }}
                style={{display:'flex',alignItems:'center',gap:'12px',padding:'14px 16px',background:'rgba(245,197,24,0.06)',border:'1px solid rgba(245,197,24,0.25)',borderRadius:'8px',cursor:'pointer',textAlign:'left'}}>
                <span style={{fontSize:'22px'}}>🏗️</span>
                <div>
                  <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'15px',letterSpacing:'1px',color:'var(--stripe)'}}>Job Setup</div>
                  <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)'}}>Group all equipment for a job — no pairing restrictions</div>
                </div>
              </button>
            </div>
            <div style={{padding:'10px 20px 16px',borderTop:'1px solid var(--asphalt-light)'}}>
              <button onClick={() => setShowManualMove(false)} style={{width:'100%',background:'none',border:'1px solid var(--asphalt-light)',borderRadius:'5px',color:'var(--concrete-dim)',fontFamily:"'DM Mono',monospace",fontSize:'10px',padding:'7px 16px',cursor:'pointer'}}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {showManualMove === true && (() => {
        // Build location options: Garage + all backlog jobs
        const locationOpts = [
          { value: '__garage__', label: '🏠 Garage' },
          ...jobList.map(j => ({ value: j.id, label: (j.num || j.id) + (j.name ? ' — ' + j.name : '') }))
        ];
        const locStyle = { width:'100%', background:'#252525', border:'1px solid #333', borderRadius:'5px', color:'var(--white)', fontFamily:"'DM Mono',monospace", fontSize:'11px', padding:'7px 10px', boxSizing:'border-box' };
        const labelStyle = { fontFamily:"'DM Mono',monospace", fontSize:'9px', letterSpacing:'1px', color:'var(--concrete-dim)', marginBottom:'4px' };

        // Group fleet items by type (excluding already-selected)
        const EQ_TYPE_LABELS = {
          paver:'Pavers', roller:'Rollers', milling:'Milling Machines', excavator:'Excavators',
          loader:'Loaders', skid_steer:'Skid Steers', compactor:'Compactors', dump_truck:'Dump Trucks',
          lowbed:'Lowbeds', tack_truck:'Tack Trucks', tack_wagon:'Tack Wagons', rubber_machine:'Rubber Machines', water_truck:'Water Trucks',
          mtv:'MTVs', grader:'Graders',
          generator:'Generators', trailer:'Trailers', other:'Other'
        };
        const available = fleetItems.filter(eq => !manualItems.find(i => i.id === eq.id));
        const byType = {};
        available.forEach(eq => {
          const t = eq.type || 'other';
          if (!byType[t]) byType[t] = [];
          byType[t].push(eq);
        });
        const LB_PICKER_ORDER = ['paver','roller','skid_steer','excavator','mtv','compactor','water_truck'];
        const orderedEntries = LB_PICKER_ORDER.filter(t => byType[t] && byType[t].length > 0).map(t => [t, byType[t]]);

        return (
          <div onClick={() => { setShowManualMove(false); setManualToLocked(false); }}
            style={{position:'fixed',inset:0,background:'rgba(0,0,0,0.75)',zIndex:9600,display:'flex',alignItems:'center',justifyContent:'center',padding:'20px'}}>
            <div onClick={e => e.stopPropagation()}
              style={{background:'var(--asphalt-mid)',border:'1px solid rgba(245,197,24,0.3)',borderRadius:'10px',width:'100%',maxWidth:'520px',maxHeight:'88vh',display:'flex',flexDirection:'column',boxShadow:'0 20px 60px rgba(0,0,0,0.8)'}}>

              {/* Header */}
              <div style={{display:'flex',alignItems:'center',gap:'10px',padding:'14px 18px',borderBottom:'1px solid var(--asphalt-light)',flexShrink:0}}>
                <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:'18px',letterSpacing:'2px',color:'var(--stripe)',flex:1}}>🚛 {manualMoveMode === 'job' ? 'Job Setup — All Equipment' : 'Manual Lowbed Move'}</div>
                <button onClick={() => { setShowManualMove(false); setManualToLocked(false); }} style={{background:'none',border:'none',color:'var(--concrete-dim)',fontSize:'16px',cursor:'pointer'}}>✕</button>
              </div>

              <div style={{flex:1,overflowY:'auto',padding:'16px 18px',display:'flex',flexDirection:'column',gap:'14px'}}>

                {/* Date + Driver */}
                <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:'10px'}}>
                  <div>
                    <div style={labelStyle}>DATE</div>
                    <input type="date" value={manualDate} onChange={e => setManualDate(e.target.value)} style={locStyle} />
                  </div>
                  <div>
                    <div style={labelStyle}>DRIVER</div>
                    <input value={manualDriver} onChange={e => setManualDriver(e.target.value)} placeholder="Driver name" style={locStyle} />
                  </div>
                </div>

                {/* From + To */}
                <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:'10px'}}>
                  <div>
                    <div style={labelStyle}>FROM</div>
                    <select value={manualFrom} onChange={e => setManualFrom(e.target.value)} style={locStyle}>
                      <option value="">— Select location —</option>
                      {locationOpts.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </select>
                  </div>
                  <div>
                    <div style={labelStyle}>TO{manualToLocked && <span style={{color:'rgba(155,148,136,0.5)',fontWeight:400}}> — locked</span>}</div>
                    {manualToLocked ? (
                      <div style={{...locStyle, color:'#9b6fd6', opacity:0.9, cursor:'not-allowed'}}>{locationOpts.find(o=>o.value===manualTo)?.label || manualTo}</div>
                    ) : (
                      <select value={manualTo} onChange={e => setManualTo(e.target.value)} style={locStyle}>
                        <option value="">— Select location —</option>
                        {locationOpts.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                      </select>
                    )}
                  </div>
                </div>

                {/* Deadline */}
                <div>
                  <div style={labelStyle}>DEADLINE — MOVE MUST BE COMPLETE BY</div>
                  <div style={{display:'flex',alignItems:'center',gap:'10px'}}>
                    <input type="datetime-local" value={manualDeadline} onChange={e => setManualDeadline(e.target.value)}
                      style={{...locStyle, flex:1, colorScheme:'dark'}} />
                    {manualDeadline && (
                      <span style={{display:'inline-flex',alignItems:'center',gap:'5px',background:'#fff',border:'2px solid #c0392b',borderRadius:'6px',padding:'4px 10px',fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,color:'#c0392b',whiteSpace:'nowrap',flexShrink:0}}>
                        ⚠ By {new Date(manualDeadline).toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'})} {new Date(manualDeadline).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'})}
                      </span>
                    )}
                  </div>
                </div>

                {/* Equipment to haul — grouped by type */}
                <div>
                  <div style={labelStyle}>EQUIPMENT TO HAUL</div>

                  {/* Selected chips */}
                  {manualItems.length > 0 &&
                    <div style={{display:'flex',flexWrap:'wrap',gap:'5px',marginBottom:'10px',padding:'8px',background:'rgba(245,197,24,0.04)',border:'1px solid rgba(245,197,24,0.15)',borderRadius:'6px'}}>
                      {manualItems.map(item =>
                        <span key={item.id} style={{display:'inline-flex',alignItems:'center',gap:'4px',background:'rgba(245,197,24,0.12)',border:'1px solid rgba(245,197,24,0.35)',borderRadius:'10px',padding:'3px 8px',fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--stripe)'}}>
                          {EQ_ICONS[item.type]||'📦'} {item.name}
                          <button onClick={() => setManualItems(manualItems.filter(i => i.id !== item.id))} style={{background:'none',border:'none',color:'rgba(245,197,24,0.5)',cursor:'pointer',fontSize:'10px',lineHeight:1,padding:'0 0 0 2px'}}>✕</button>
                        </span>
                      )}
                    </div>}

                  {/* Grouped toggles — ordered: Pavers, Rollers, Skid Steers, Excavators, MTVs, Compactors, Water Trucks */}
                  <div style={{display:'flex',flexDirection:'column',gap:'4px'}}>
                    {orderedEntries.map(([type, items]) => {
                      const isOpen = !!manualEqOpen[type];
                      const selCount = manualItems.filter(i => i.type === type).length;
                      return (
                        <div key={type} style={{borderRadius:'6px',border:'1px solid rgba(255,255,255,0.07)',overflow:'hidden'}}>
                          {/* Type header — click to toggle */}
                          <button
                            onClick={() => setManualEqOpen(o => ({...o, [type]: !o[type]}))}
                            style={{width:'100%',minHeight:'44px',display:'flex',alignItems:'center',gap:'8px',padding:'7px 10px',background:'rgba(255,255,255,0.04)',border:'none',cursor:'pointer',textAlign:'left'}}>
                            <span style={{fontSize:'14px'}}>{EQ_ICONS[type]||'📦'}</span>
                            <span style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,color:'var(--white)',flex:1}}>
                              {EQ_TYPE_LABELS[type] || type}
                              {!isOpen && selCount > 0 && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--stripe)',fontWeight:400,marginLeft:'5px'}}>({selCount} selected)</span>}
                            </span>
                            {(isOpen || selCount === 0) && <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)'}}>{items.length}</span>}
                            <span style={{fontFamily:"'DM Mono',monospace",fontSize:'13px',color:'var(--concrete-dim)'}}>{isOpen ? '∨' : '›'}</span>
                          </button>

                          {/* Items in this type */}
                          {isOpen && (
                            <div style={{display:'flex',flexDirection:'column',gap:'2px',padding:'4px 6px 6px'}}>
                              {items.map(eq => {
                                const compat = manualMoveMode === 'job' ? { ok: true } : checkCompat(eq.type, manualItems);
                                const avail  = getEquipmentStatus(eq.id, lowbedGroups);
                                const blocked = !compat.ok || avail.status === 'in_transit' || avail.status === 'on_site';
                                const handleClick = () => {
                                  if (!compat.ok) { alert('⚠️ ' + compat.reason); return; }
                                  if (avail.status === 'in_transit') { alert('🚛 ' + eq.name + ' is currently in transit. It cannot be assigned to another move.'); return; }
                                  if (avail.status === 'on_site')    { alert('📍 ' + eq.name + ' is on site. Press Clean Out on the job card first to reassign it.'); return; }
                                  if (avail.status === 'assigned') {
                                    if (!window.confirm(eq.name + ' is already assigned to another pending move. Add it anyway?')) return;
                                  }
                                  setManualItems([...manualItems, {id:eq.id,name:eq.name,type:eq.type}]);
                                };
                                const rowBg = avail.status === 'assigned'   ? 'rgba(122,179,240,0.05)'
                                            : avail.status === 'in_transit'  ? 'rgba(201,168,0,0.06)'
                                            : avail.status === 'on_site'     ? 'rgba(155,111,214,0.06)'
                                            : 'rgba(255,255,255,0.02)';
                                const rowBorder = avail.status === 'available' ? 'rgba(255,255,255,0.04)' : avail.color + '44';
                                return (
                                  <div key={eq.id}
                                    onClick={handleClick}
                                    style={{display:'flex',alignItems:'center',gap:'8px',padding:'5px 8px',borderRadius:'4px',
                                      minHeight:'44px',
                                      cursor:blocked?'not-allowed':'pointer',
                                      opacity:(!compat.ok||avail.status==='in_transit'||avail.status==='on_site')?0.55:1,
                                      background:rowBg,border:'1px solid '+rowBorder}}
                                    onMouseEnter={e => { if(!blocked) e.currentTarget.style.background='rgba(245,197,24,0.07)'; }}
                                    onMouseLeave={e => { e.currentTarget.style.background=rowBg; }}>
                                    <div style={{flex:1}}>
                                      <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'var(--white)'}}>{eq.name}</div>
                                      <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:avail.color,marginTop:'1px'}}>
                                        {avail.status === 'available' ? '● At Garage'
                                          : avail.status === 'assigned'   ? '⚠ Assigned to pending move'
                                          : avail.status === 'in_transit' ? '🚛 In Transit'
                                          : avail.status === 'on_site'    ? '📍 On Site at job'
                                          : '● ' + avail.label}
                                      </div>
                                    </div>
                                    {!compat.ok
                                      ? <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'var(--red)'}}>⚠ incompatible</span>
                                      : blocked
                                        ? <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:avail.color}}>🚫</span>
                                        : avail.status === 'assigned'
                                          ? <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'#7ab3f0'}}>+ Add</span>
                                          : <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'rgba(126,203,143,0.6)'}}>+ Add</span>}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {orderedEntries.length === 0 &&
                      <div style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',color:'rgba(155,148,136,0.4)',padding:'10px 0',textAlign:'center'}}>All equipment already added</div>}
                  </div>
                </div>

                {/* Notes */}
                <div>
                  <div style={labelStyle}>NOTES</div>
                  <textarea value={manualNotes} onChange={e => setManualNotes(e.target.value)} rows={2} placeholder="Special instructions…"
                    style={{...locStyle, resize:'vertical'}} />
                </div>

              </div>

              {/* Footer */}
              <div style={{display:'flex',justifyContent:'space-between',padding:'12px 18px',borderTop:'1px solid var(--asphalt-light)',flexShrink:0}}>
                <button onClick={() => { setShowManualMove(false); setManualToLocked(false); }} style={{background:'none',border:'1px solid var(--asphalt-light)',borderRadius:'5px',color:'var(--concrete-dim)',fontFamily:"'DM Mono',monospace",fontSize:'10px',padding:'7px 16px',cursor:'pointer'}}>Cancel</button>
                <button onClick={saveManualMove} style={{background:'rgba(245,197,24,0.12)',border:'1px solid rgba(245,197,24,0.5)',borderRadius:'5px',color:'var(--stripe)',fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,padding:'7px 20px',cursor:'pointer'}}>Save Move</button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ── Equipment Detail Window (chip tap OR QR code scan) ── */}
      {chipModal && (() => {
        const { deviceId, chip, editName } = chipModal;
        const photo = eqPhotos[chip.id];

        // Pull fleet record for status/make/model/year
        const fleetAll = (() => { try { return JSON.parse(localStorage.getItem('dmc_fleet') || '[]'); } catch(e) { return []; } })();
        const fleetRec = fleetAll.find(e => e.id === chip.id) || {};

        // Find live GPS device via equipNameMap (deviceId → {customName, equipNum})
        const gpsDevId = Object.keys(equipNameMap).find(did => {
          const m = equipNameMap[did];
          return m && (m.customName === chip.name || m.equipNum === chip.id || m.equipNum === fleetRec.id);
        });
        const gpsDev = gpsDevId ? gpsDevices.find(d => d.device_id === gpsDevId) : null;
        const gpsStatus = gpsDev ? getDeviceStatus(gpsDev) : null;
        const gpsAddr   = gpsDev ? getDeviceAddress(gpsDev) : '';
        const gpsSeen   = gpsDev ? getDeviceUpdated(gpsDev) : '';
        const gpsStale  = gpsDev ? isDeviceStale(gpsDev) : false;

        // Status info from fleet record
        const statusColors = { down:'var(--red)', limping:'var(--orange)', operational:'#7ecb8f' };
        const statusBgs    = { down:'rgba(217,79,61,0.12)', limping:'rgba(232,129,58,0.1)', operational:'rgba(126,203,143,0.1)' };
        const fleetStatus  = fleetRec.status || 'operational';
        const fleetStatusLabel = fleetStatus === 'operational' ? 'Operational' : fleetStatus === 'limping' ? 'Limping' : 'DOWN';

        // Movement log — all entries for this equipment
        const moveLogs = (() => { try { return JSON.parse(localStorage.getItem('dmc_eq_movement_log') || '[]'); } catch(e) { return []; } })()
          .filter(e => e.equipmentName === chip.name || e.equipmentId === chip.id)
          .sort((a, b) => (b.assignedAt || b.createdAt || 0) - (a.assignedAt || a.createdAt || 0));

        // QR-ready URL for this equipment
        const qrUrl = `${location.origin}${location.pathname}?eq=${encodeURIComponent(chip.id)}`;

        const fmtDate = (ts) => {
          if (!ts) return '—';
          try { return new Date(ts).toLocaleDateString('en-US', {month:'short', day:'numeric', year:'numeric'}); } catch(e) { return '—'; }
        };
        const fmtDur = (min) => {
          if (!min) return null;
          const h = Math.floor(min / 60), m = min % 60;
          return h > 0 ? `${h}h ${m}m` : `${m}m`;
        };

        return (
          <div style={{position:'fixed',inset:0,background:'rgba(0,0,0,0.82)',zIndex:9600,display:'flex',alignItems:'stretch',justifyContent:'flex-end'}}
            onClick={e => { if (e.target === e.currentTarget) setChipModal(null); }}>

            {/* Panel — slides in from right, full height */}
            <div style={{width:'min(480px,100vw)',background:'#1e1e1e',display:'flex',flexDirection:'column',
              boxShadow:'-8px 0 40px rgba(0,0,0,0.7)',overflowY:'auto'}}>

              {/* ── Hero photo ── */}
              <div style={{position:'relative',background:'var(--asphalt)',flexShrink:0,minHeight:'220px',display:'flex',alignItems:'center',justifyContent:'center'}}>
                {photo
                  ? <img src={photo} alt={chip.name} style={{width:'100%',height:'260px',objectFit:'cover',display:'block'}} />
                  : <div style={{textAlign:'center',padding:'40px 20px',opacity:0.5}}>
                      <div style={{fontSize:'52px',marginBottom:'6px'}}>{EQ_ICONS[chip.type] || '📦'}</div>
                      <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)',letterSpacing:'1px'}}>NO PHOTO</div>
                    </div>}

                {/* Photo action buttons */}
                <div style={{position:'absolute',top:'10px',right:'10px',display:'flex',gap:'5px'}}>
                  <button onClick={() => chipPhotoRef.current?.click()}
                    style={{background:'rgba(0,0,0,0.65)',border:'1px solid rgba(90,180,245,0.5)',borderRadius:'6px',
                      color:'#5ab4f5',fontFamily:"'DM Mono',monospace",fontSize:'9px',padding:'5px 9px',cursor:'pointer'}}>
                    {photo ? '📷 Replace' : '📷 Add Photo'}
                  </button>
                  {photo && <button onClick={() => removeEqPhoto(chip.id)}
                    style={{background:'rgba(0,0,0,0.65)',border:'1px solid rgba(217,79,61,0.4)',borderRadius:'6px',
                      color:'var(--red)',fontFamily:"'DM Mono',monospace",fontSize:'9px',padding:'5px 9px',cursor:'pointer'}}>✕</button>}
                </div>

                {/* Close */}
                <button onClick={() => setChipModal(null)}
                  style={{position:'absolute',top:'10px',left:'10px',background:'rgba(0,0,0,0.65)',border:'1px solid rgba(255,255,255,0.15)',
                    borderRadius:'6px',color:'var(--white)',fontSize:'14px',padding:'5px 9px',cursor:'pointer',lineHeight:1}}>←</button>

                {/* Status dot overlay bottom-left */}
                <div style={{position:'absolute',bottom:'10px',left:'12px',display:'flex',alignItems:'center',gap:'6px',
                  background:'rgba(0,0,0,0.65)',borderRadius:'20px',padding:'4px 10px'}}>
                  <span style={{width:'8px',height:'8px',borderRadius:'50%',flexShrink:0,
                    background:statusColors[fleetStatus]||'#7ecb8f',
                    boxShadow:`0 0 6px ${statusColors[fleetStatus]||'#7ecb8f'}`}}></span>
                  <span style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',fontWeight:700,color:statusColors[fleetStatus]||'#7ecb8f'}}>
                    {fleetStatusLabel}
                  </span>
                </div>

                {/* Hidden file input */}
                <input ref={chipPhotoRef} type="file" accept="image/*" style={{display:'none'}}
                  onChange={e => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    const reader = new FileReader();
                    reader.onload = ev => saveEqPhoto(chip.id, ev.target.result);
                    reader.readAsDataURL(file);
                    e.target.value = '';
                  }} />
              </div>

              {/* ── Identity block ── */}
              <div style={{padding:'16px 18px',borderBottom:'1px solid var(--asphalt-light)'}}>
                <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',letterSpacing:'1.5px',color:'var(--concrete-dim)',marginBottom:'3px',textTransform:'uppercase'}}>
                  {(FLEET_TYPES||[]).find&&((FLEET_TYPES||[]).find(t=>t.key===chip.type)||{label:chip.type||'Equipment'}).label}
                </div>

                {/* Editable name */}
                <div style={{display:'flex',alignItems:'center',gap:'8px',marginBottom:'6px'}}>
                  <input value={editName}
                    onChange={e => setChipModal(m => ({...m, editName: e.target.value}))}
                    onBlur={() => { if (editName.trim() && editName !== chip.name) renameChip(deviceId, chip.id, editName.trim()); }}
                    onKeyDown={e => { if (e.key==='Enter') renameChip(deviceId, chip.id, editName.trim()||chip.name); }}
                    style={{flex:1,background:'transparent',border:'none',borderBottom:'1px solid rgba(245,197,24,0.3)',
                      fontFamily:"'Bebas Neue',sans-serif",fontSize:'28px',letterSpacing:'2px',color:'var(--stripe)',
                      padding:'0 0 2px',outline:'none'}} />
                </div>

                <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)',display:'flex',flexWrap:'wrap',gap:'10px'}}>
                  <span>{chip.id}</span>
                  {fleetRec.year && <span>· {fleetRec.year}</span>}
                  {fleetRec.make && <span>· {fleetRec.make} {fleetRec.model||''}</span>}
                </div>

                {fleetRec.statusNote && (
                  <div style={{marginTop:'8px',background:statusBgs[fleetStatus],border:`1px solid ${statusColors[fleetStatus]}44`,
                    borderRadius:'5px',padding:'6px 10px',fontFamily:"'DM Sans',sans-serif",fontSize:'11px',color:statusColors[fleetStatus]}}>
                    {fleetRec.statusNote}
                  </div>
                )}
              </div>

              {/* ── Live GPS / Location ── */}
              <div style={{padding:'14px 18px',borderBottom:'1px solid var(--asphalt-light)'}}>
                <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',letterSpacing:'1.5px',color:'var(--concrete-dim)',marginBottom:'10px',textTransform:'uppercase'}}>
                  📡 Live Location
                </div>
                {gpsDev ? (
                  <div style={{display:'flex',flexDirection:'column',gap:'5px'}}>
                    <div style={{display:'flex',alignItems:'center',gap:'8px'}}>
                      <span style={{fontFamily:"'DM Mono',monospace",fontSize:'10px',fontWeight:700,
                        color:gpsStale?'var(--red)':gpsStatus?.label.startsWith('Moving')?'#5ab4f5':'#7ecb8f'}}>
                        {gpsStale ? '⚠ No Signal 24h+' : gpsStatus?.label || 'Unknown'}
                      </span>
                    </div>
                    {gpsAddr && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)'}}>📍 {gpsAddr}</div>}
                    {gpsSeen && <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'rgba(155,148,136,0.6)'}}>Last seen: {gpsSeen}</div>}
                    {fleetRec.assignedJobName && (
                      <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--stripe)',marginTop:'2px'}}>
                        🏗 Assigned: {fleetRec.assignedJobName}
                      </div>
                    )}
                  </div>
                ) : (
                  <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)'}}>
                    {fleetRec.assignedJobName
                      ? <>🏗 On job: <span style={{color:'var(--stripe)'}}>{fleetRec.assignedJobName}</span></>
                      : 'No GPS device linked — link in Equipment Name Editor'}
                  </div>
                )}
              </div>

              {/* ── Movement History ── */}
              <div style={{flex:1,padding:'14px 18px',minHeight:0}}>
                <div style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',letterSpacing:'1.5px',color:'var(--concrete-dim)',marginBottom:'10px',textTransform:'uppercase'}}>
                  🚛 Movement Log ({moveLogs.length})
                </div>
                {moveLogs.length === 0 ? (
                  <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--concrete-dim)',textAlign:'center',padding:'20px 0'}}>
                    No movement records yet
                  </div>
                ) : (
                  <div style={{display:'flex',flexDirection:'column',gap:'6px'}}>
                    {moveLogs.map((log, i) => {
                      const isComplete = log.status === 'complete';
                      const isAssigned = log.status === 'assigned';
                      const statusCol = isComplete ? '#7ecb8f' : isAssigned ? 'var(--stripe)' : 'var(--concrete-dim)';
                      const dur = fmtDur(log.durationMinutes);
                      return (
                        <div key={i} style={{background:'var(--asphalt)',border:'1px solid var(--asphalt-light)',borderRadius:'7px',padding:'9px 12px'}}>
                          <div style={{display:'flex',alignItems:'flex-start',justifyContent:'space-between',gap:'8px',marginBottom:'4px'}}>
                            <div style={{fontFamily:"'DM Mono',monospace",fontSize:'9px',color:'var(--white)',fontWeight:700,lineHeight:1.3}}>
                              {log.from || 'Shop'} → {log.to || log.jobName || '—'}
                            </div>
                            <span style={{flexShrink:0,fontFamily:"'DM Mono',monospace",fontSize:'7px',fontWeight:700,
                              color:statusCol,background:`${statusCol}18`,border:`1px solid ${statusCol}44`,
                              borderRadius:'8px',padding:'2px 6px'}}>
                              {isComplete ? '✓ DONE' : isAssigned ? 'ASSIGNED' : 'OPEN'}
                            </span>
                          </div>
                          <div style={{display:'flex',flexWrap:'wrap',gap:'8px',fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'var(--concrete-dim)'}}>
                            <span>{fmtDate(log.assignedAt || log.createdAt)}</span>
                            {log.driver && <span>🧑 {log.driver}</span>}
                            {dur && <span>⏱ {dur}</span>}
                            {log.lastKnownSpeedMph != null && <span>📡 {log.lastKnownSpeedMph} mph at completion</span>}
                          </div>
                          {log.lastKnownLat && (
                            <div style={{fontFamily:"'DM Mono',monospace",fontSize:'7px',color:'rgba(155,148,136,0.5)',marginTop:'3px'}}>
                              GPS: {log.lastKnownLat.toFixed(5)}, {log.lastKnownLng?.toFixed(5)}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* ── Footer actions ── */}
              <div style={{flexShrink:0,padding:'12px 18px',borderTop:'1px solid var(--asphalt-light)',display:'flex',flexDirection:'column',gap:'7px',background:'#1a1a1a'}}>
                {/* QR link — ready for plate scanning */}
                <div style={{display:'flex',alignItems:'center',gap:'8px',background:'var(--asphalt)',border:'1px solid var(--asphalt-light)',
                  borderRadius:'6px',padding:'7px 10px'}}>
                  <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'var(--concrete-dim)',letterSpacing:'1px',flexShrink:0}}>QR LINK</span>
                  <span style={{fontFamily:"'DM Mono',monospace",fontSize:'8px',color:'var(--concrete-dim)',flex:1,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{qrUrl}</span>
                  <button onClick={() => navigator.clipboard?.writeText(qrUrl).catch(()=>{})}
                    style={{background:'none',border:'none',color:'#5ab4f5',fontFamily:"'DM Mono',monospace",fontSize:'8px',cursor:'pointer',flexShrink:0,padding:0}}>
                    Copy
                  </button>
                </div>
                {/* Remove from load — DJ and Don only */}
                {deviceId && isAdminUser && (
                  <button onClick={() => { removeFromGroup(deviceId, chip.id); setChipModal(null); }}
                    style={{width:'100%',padding:'9px',background:'rgba(217,79,61,0.07)',border:'1px solid rgba(217,79,61,0.3)',
                      borderRadius:'6px',color:'var(--red)',fontFamily:"'DM Mono',monospace",fontSize:'10px',cursor:'pointer',fontWeight:700}}>
                    🗑 Remove from load
                  </button>
                )}
              </div>
            </div>
          </div>
        );
      })()}

    </div>
  );
}

const root = ReactDOM.createRoot(document.getElementById("root"));
root.render(<App />);
