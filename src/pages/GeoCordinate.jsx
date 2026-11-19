import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { GoogleMap, useJsApiLoader } from "@react-google-maps/api";
import * as XLSX from "xlsx";

/* ─────────────────────────────────────────────
   CONSTANTS
   ⚠️ LpdataVisualization me jo libraries/ id use hui hai, wahi yahan rakho
      (id "google-map-script" + libraries ["geometry"]) — warna Google Maps
      loader "loaded with different options" ka error dega.
───────────────────────────────────────────── */
const GOOGLE_MAPS_API_KEY = import.meta.env.VITE_GOOGLE_MAPS_API_KEY;
const GOOGLE_MAP_LIBRARIES = ["geometry"];
const INDIA_CENTER = { lat: 20.5937, lng: 78.9629 };
const MAP_CONTAINER_STYLE = { width: "100%", height: "100%" };
const MAX_MAP_ZOOM = 20;

// Google Directions: 1 request = origin + destination + max 23 waypoints = 25 points.
// Isse zyada points ho to hum route ko chunks me todte hain (chunk ka last point
// agle chunk ka first point banta hai, isliye route continuous rehta hai).
const MAX_POINTS_PER_REQUEST = 25;
const DATE_FMT = "dd-mmm-yyyy";

// Route ke har hisse ko road type ke hisaab se rang milta hai
const ROAD_COLORS = { highway: "#ef4444", named: "#2563eb", local: "#d946ef" };
const ROAD_LABELS = {
  highway: "Highway (NH / SH)",
  named: "Named road",
  local: "Local / unnamed road",
};

// "All roads" mode: local, arterial aur highway sab alag rang me saaf dikhte hain
const ROADS_STYLE = [
  { featureType: "poi", stylers: [{ visibility: "off" }] },
  { featureType: "transit", stylers: [{ visibility: "off" }] },
  { featureType: "landscape", elementType: "geometry", stylers: [{ color: "#eef1e8" }] },
  { featureType: "water", elementType: "geometry", stylers: [{ color: "#bcd7ea" }] },
  { featureType: "road.local", elementType: "geometry.fill", stylers: [{ color: "#ffffff" }] },
  { featureType: "road.local", elementType: "geometry.stroke", stylers: [{ color: "#6b7280" }, { weight: 1.2 }] },
  { featureType: "road.local", elementType: "labels.text.fill", stylers: [{ color: "#374151" }] },
  { featureType: "road.arterial", elementType: "geometry.fill", stylers: [{ color: "#fde68a" }] },
  { featureType: "road.arterial", elementType: "geometry.stroke", stylers: [{ color: "#b45309" }] },
  { featureType: "road.highway", elementType: "geometry.fill", stylers: [{ color: "#fb923c" }] },
  { featureType: "road.highway", elementType: "geometry.stroke", stylers: [{ color: "#9a3412" }] },
];

const MAP_MODES = {
  roads: { name: "All roads", mapTypeId: "roadmap", styles: ROADS_STYLE },
  roadmap: { name: "Road", mapTypeId: "roadmap", styles: [] },
  satellite: { name: "Satellite", mapTypeId: "satellite", styles: [] },
  hybrid: { name: "Hybrid", mapTypeId: "hybrid", styles: [] },
};

/* ─────────────────────────────────────────────
   XLSX PARSING HELPERS
   Ye parser raw "Travel Plan" jaisi sheet ko seedha padh leta hai:
   - title rows aur repeated header rows skip
   - merged Date cells forward-fill
   - Geo-coordinates cell me newline / ° / comma / ek se zyada pairs
   - baaki saare columns har point ke saath "attrs" me save (popup ke liye)
   Simple sheet (name, lat, lng columns) bhi chalti hai.
───────────────────────────────────────────── */
const normKey = (k) => String(k ?? "").toLowerCase().replace(/[^a-z]/g, "");
const cleanLabel = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
const cleanCell = (v) =>
  String(v ?? "").replace(/[ \t\u00a0]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
const NUM_RE = /-?\d+(?:\.\d+)?/g;

const GEO_NAMES = [
  "geocoordinates", "geocoordinate", "coordinates", "coordinate",
  "latlng", "latlong", "geolocation", "gps", "location",
];
const LAT_NAMES = ["lat", "latitude"];
const LNG_NAMES = ["lng", "lon", "long", "longitude"];
// popup / list me point ka naam isi priority se chuna jata hai
const NAME_NAMES = [
  "tovillage", "village", "name", "parcelid", "parcel", "label", "title",
  "plot", "plotnum", "site", "place", "stop", "farmername",
];

function isValidLatLng(lat, lng) {
  return (
    Number.isFinite(lat) && Number.isFinite(lng) &&
    Math.abs(lat) <= 90 && Math.abs(lng) <= 180
  );
}

// pehle 40 rows me header row dhoondo (title rows upar ho sakti hain)
function detectHeader(rows) {
  for (let r = 0; r < Math.min(rows.length, 40); r++) {
    const norm = (rows[r] || []).map(normKey);
    const geo = norm.findIndex((k) => GEO_NAMES.includes(k));
    const lat = norm.findIndex((k) => LAT_NAMES.includes(k));
    const lng = norm.findIndex((k) => LNG_NAMES.includes(k));
    const useLL = lat >= 0 && lng >= 0;
    if (useLL || geo >= 0) return { r, geo: useLL ? -1 : geo, lat, lng };
  }
  return null;
}

function extractPoints(rows) {
  const h = detectHeader(rows);
  if (!h) {
    return {
      points: [],
      skipped: 0,
      note: "Header row nahi mila. 'Geo-coordinates' (ya 'lat' aur 'lng') naam ka column chahiye.",
    };
  }

  const labels = (rows[h.r] || []).map(cleanLabel);
  const coordCols = new Set([h.geo, h.lat, h.lng].filter((i) => i >= 0));
  const fieldCols = labels.map((_, i) => i).filter((i) => labels[i] && !coordCols.has(i));
  const dateCols = fieldCols.filter((i) => normKey(labels[i]) === "date");

  let nameCol = null;
  for (const n of NAME_NAMES) {
    const i = fieldCols.find((c) => normKey(labels[c]) === n);
    if (i !== undefined) { nameCol = i; break; }
  }

  const points = [];
  let skipped = 0;
  const lastFill = {};

  for (let r = h.r + 1; r < rows.length; r++) {
    const row = rows[r] || [];

    // title / almost-empty row (jaise "Travel Plan-cum-Route Map…") — skip
    const filled = row.filter((c) => cleanLabel(c) !== "").length;
    if (filled <= 1) continue;

    // sheet me dobara aayi header row — skip
    if (h.geo >= 0 && GEO_NAMES.includes(normKey(row[h.geo]))) continue;

    // merged Date cell: sirf pehli row me value hoti hai, baaki me forward-fill
    dateCols.forEach((c) => {
      if (cleanLabel(row[c]) !== "") lastFill[c] = row[c];
      else if (lastFill[c] !== undefined) row[c] = lastFill[c];
    });

    // coordinates nikalo
    let pairs = [];
    if (h.geo >= 0) {
      const raw = cleanLabel(row[h.geo]);
      if (!raw) continue; // lunch / hotel jaisi rows jinme location nahi
      const nums = (raw.match(NUM_RE) || []).map(parseFloat);
      for (let i = 0; i + 1 < nums.length; i += 2) pairs.push([nums[i], nums[i + 1]]);
      if (nums.length % 2 === 1 || !pairs.length) skipped += 1;
    } else {
      const rawLat = cleanLabel(row[h.lat]);
      const rawLng = cleanLabel(row[h.lng]);
      if (!rawLat && !rawLng) continue;
      pairs = [[parseFloat(rawLat), parseFloat(rawLng)]];
    }

    const attrs = fieldCols
      .map((c) => [labels[c], cleanCell(row[c])])
      .filter(([, v]) => v !== "");
    const baseName = nameCol !== null ? cleanCell(row[nameCol]).replace(/\n/g, " ") : "";

    pairs.forEach(([a, b], i) => {
      let lat = a;
      let lng = b;
      // lat/lng ulte likhe hon to swap
      if (!isValidLatLng(lat, lng) && isValidLatLng(lng, lat)) [lat, lng] = [lng, lat];
      if (!isValidLatLng(lat, lng)) {
        skipped += 1;
        return;
      }
      const part = pairs.length > 1 ? `${i + 1}/${pairs.length}` : "";
      const name = baseName || `Point ${points.length + 1}`;
      points.push({
        lat,
        lng,
        name: part ? `${name} (plot ${part})` : name,
        part,
        attrs,
        row: r + 1, // approx Excel row (blank rows hataye gaye to thoda alag ho sakta hai)
      });
    });
  }

  const note =
    h.geo >= 0
      ? `Geo column: "${labels[h.geo]}" · har point ke saath ${fieldCols.length} fields`
      : `Columns: ${labels[h.lat]} / ${labels[h.lng]} · har point ke saath ${fieldCols.length} fields`;

  return { points, skipped, note };
}

/* ─────────────────────────────────────────────
   DIRECTIONS HELPERS
───────────────────────────────────────────── */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function requestRoute(service, request, retries = 2) {
  return new Promise((resolve, reject) => {
    service.route(request, async (result, status) => {
      if (status === "OK") return resolve(result);
      if (status === "OVER_QUERY_LIMIT" && retries > 0) {
        await sleep(1200);
        try {
          return resolve(await requestRoute(service, request, retries - 1));
        } catch (e) {
          return reject(e);
        }
      }
      reject(status);
    });
  });
}

/**
 * First point → last point road route, beech ke saare points waypoints.
 * optimize = true  → har chunk ke andar waypoints ko shortest order me lagata hai
 *                    (start aur end point fixed rehte hain)
 * optimize = false → sheet ke order (row 1 → last row) me hi chalta hai
 */
async function buildRoute(points, optimize, onProgress) {
  const service = new window.google.maps.DirectionsService();
  const n = points.length;
  const totalChunks = Math.ceil((n - 1) / (MAX_POINTS_PER_REQUEST - 1));

  const order = [0];
  const legs = []; // legs[i] = order[i] → order[i+1], har leg ke andar road segments
  let lastRoad = "";
  let distance = 0;
  let duration = 0;

  let start = 0;
  let chunkNo = 0;

  while (start < n - 1) {
    const end = Math.min(start + MAX_POINTS_PER_REQUEST - 1, n - 1);
    const midIdx = [];
    for (let i = start + 1; i < end; i++) midIdx.push(i);

    chunkNo += 1;
    onProgress?.(chunkNo, totalChunks);

    let res;
    try {
      res = await requestRoute(service, {
        origin: { lat: points[start].lat, lng: points[start].lng },
        destination: { lat: points[end].lat, lng: points[end].lng },
        waypoints: midIdx.map((i) => ({
          location: { lat: points[i].lat, lng: points[i].lng },
          stopover: true,
        })),
        optimizeWaypoints: optimize && midIdx.length > 1,
        travelMode: window.google.maps.TravelMode.DRIVING,
      });
    } catch (status) {
      throw new Error(
        `Route nahi ban paya (part ${chunkNo}/${totalChunks}, rows ${points[start].row}–${points[end].row}): ${status}`
      );
    }

    const route = res.routes[0];
    const wpOrder =
      route.waypoint_order && route.waypoint_order.length
        ? route.waypoint_order
        : midIdx.map((_, i) => i);

    wpOrder.forEach((w) => order.push(midIdx[w]));
    order.push(end);

    route.legs.forEach((l) => {
      const segments = [];
      l.steps.forEach((st) => {
        const road = extractRoad(st.instructions || st.html_instructions) || lastRoad || "Unnamed road";
        lastRoad = road;
        const stepPath = st.path || [];
        const prev = segments[segments.length - 1];
        if (prev && prev.road === road) {
          prev.meters += st.distance.value;
          prev.path.push(...stepPath);
        } else {
          segments.push({
            road,
            cls: classifyRoad(road),
            meters: st.distance.value,
            path: [...stepPath],
          });
        }
      });
      legs.push({ meters: l.distance.value, seconds: l.duration.value, segments });
      distance += l.distance.value;
      duration += l.duration.value;
    });

    start = end;
    if (start < n - 1) await sleep(250); // rate-limit se bachne ke liye
  }

  return { order, legs, distance, duration };
}

const fmtKm = (m) => `${(m / 1000).toLocaleString("en-IN", { maximumFractionDigits: 1 })} km`;
const fmtTime = (s) => {
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return h ? `${h} hr ${m} min` : `${m} min`;
};

const fmtDist = (m) => (m < 1000 ? `${Math.round(m)} m` : fmtKm(m));
const escapeHtml = (t) =>
  String(t).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Directions ki instruction ("Turn <b>left</b> onto <b>NH 16</b>") se road ka naam nikalna
function extractRoad(html) {
  const m = String(html || "").match(/\b(?:on|onto|via)\s+<b>([^<]+)<\/b>/i);
  return m ? m[1].trim() : "";
}

function classifyRoad(name) {
  if (!name || /unnamed|untitled/i.test(name)) return "local";
  if (/^(NH|SH|AH|MDR)\s*-?\s*\d+|national highway|state highway|expressway|bypass/i.test(name)) {
    return "highway";
  }
  return "named";
}

// Popup me fields in sections me group hote hain (order yahi rahega)
const POP_GROUPS = [
  { title: "Visit plan", test: /^(date|sequenceofvisit|sequence|time|from|distancetravel|distance|traveltime)$/ },
  { title: "Site & farmer", test: /village|block|district|state|tehsil|panchayat|farmer|year|area|plantation|crop|fcf/ },
  { title: "Activity & remarks", test: /activity|remark|note/ },
];

// Marker par click karne par popup — us point ka poora data, bina scroll ke
function popupHtml(p, pos, total, width, maxH) {
  const groups = new Map();
  (p.attrs || []).forEach(([k, v]) => {
    // jo value pehle se title me dikh rahi hai (village ka naam) use dobara mat dikhao
    if (v === p.name || p.name.startsWith(`${v} (plot`)) return;
    const nk = normKey(k);
    const g = POP_GROUPS.find((x) => x.test.test(nk));
    const title = g ? g.title : "Other details";
    if (!groups.has(title)) groups.set(title, []);
    groups.get(title).push([k, v]);
  });

  const order = [...POP_GROUPS.map((g) => g.title), "Other details"];
  const cols = width >= 560 ? 4 : width >= 440 ? 3 : 2;
  const sections = order
    .filter((t) => groups.has(t))
    .map((t) => {
      const items = groups
        .get(t)
        .map(([k, v]) => {
          // chhoti value 1 column, medium 2 columns, lambi / multi-line poori row
          const wide =
            v.length > 40 || v.includes("\n") || /farmername|activity|remark/.test(normKey(k));
          const mid = !wide && v.length > 17;
          return (
            `<div class="gc-f${wide ? " gc-f-wide" : mid ? " gc-f-mid" : ""}">` +
            `<span class="gc-f-k">${escapeHtml(k)}</span>` +
            `<span class="gc-f-v">${escapeHtml(v)}</span></div>`
          );
        })
        .join("");
      return (
        `<div class="gc-sec"><div class="gc-sec-t">${escapeHtml(t)}</div>` +
        `<div class="gc-grid" style="grid-template-columns:repeat(${cols},minmax(0,1fr))">${items}</div></div>`
      );
    })
    .join("");

  const color = pos === 0 ? "#16a34a" : pos === total - 1 && total > 1 ? "#dc2626" : "#2563eb";
  const mapsUrl = `https://www.google.com/maps?q=${p.lat},${p.lng}`;

  return (
    `<div class="gc-pop" style="width:${width}px;max-height:${maxH}px">` +
    `<div class="gc-pop-head">` +
    `<span class="gc-pop-badge" style="background:${color}">${pos + 1}</span>` +
    `<div><div class="gc-pop-title">${escapeHtml(p.name)}</div>` +
    `<div class="gc-pop-coord">Stop ${pos + 1} of ${total} · ${p.lat.toFixed(6)}, ${p.lng.toFixed(6)}</div></div>` +
    `</div>` +
    sections +
    `<div class="gc-pop-foot"><a href="${mapsUrl}" target="_blank" rel="noopener noreferrer">Open in Google Maps ↗</a></div>` +
    `</div>`
  );
}

function RoadsList({ route, points, order, onSegment }) {
  return (
    <div className="gc-list gc-roads">
      {route.legs.map((leg, i) => {
        const a = points[order[i]];
        const b = points[order[i + 1]];
        return (
          <details key={i} className="gc-leg-block" open={i === 0}>
            <summary>
              <span className="gc-leg-title">
                {i + 1}. {a.name} → {b.name}
              </span>
              <span className="gc-leg">
                {fmtKm(leg.meters)} · {fmtTime(leg.seconds)}
              </span>
            </summary>
            <ul className="gc-seg-list">
              {leg.segments.map((seg, j) => (
                <li key={j} className="gc-seg" onClick={() => onSegment(seg)}>
                  <span className="gc-seg-bar" style={{ background: ROAD_COLORS[seg.cls] }} />
                  <span className="gc-seg-name">
                    {seg.road}
                    <small>{ROAD_LABELS[seg.cls]}</small>
                  </span>
                  <span className="gc-leg">{fmtDist(seg.meters)}</span>
                </li>
              ))}
            </ul>
          </details>
        );
      })}
    </div>
  );
}

/* ─────────────────────────────────────────────
   MAIN COMPONENT
───────────────────────────────────────────── */
export default function GeoCordinate() {
  const { isLoaded, loadError } = useJsApiLoader({
    id: "google-map-script",
    googleMapsApiKey: GOOGLE_MAPS_API_KEY,
    libraries: GOOGLE_MAP_LIBRARIES,
  });

  const mapRef = useRef(null);
  const markersRef = useRef([]);
  const polylinesRef = useRef([]);
  const infoRef = useRef(null);
  const mapTypeRef = useRef("roads");
  const fileInputRef = useRef(null);

  const [fileName, setFileName] = useState("");
  const [points, setPoints] = useState([]);
  const [parseInfo, setParseInfo] = useState({ skipped: 0, note: "" });
  const [optimize, setOptimize] = useState(true);
  const [mapType, setMapType] = useState("roads");
  const [listTab, setListTab] = useState("stops");

  // Layout ki height ab 100vh par fixed nahi — page ke upar ke header aur neeche ke
  // footer ko dekh kar dynamically nikalti hai, taaki footer se overlap na ho.
  const layoutRef = useRef(null);
  const [fit, setFit] = useState({ height: null, pad: 0 });

  useEffect(() => {
    const footer = document.querySelector("footer");

    const calc = () => {
      const el = layoutRef.current;
      if (!el) return;

      // mobile / narrow screen: single column, natural height
      if (window.innerWidth <= 900) {
        setFit({ height: null, pad: 0 });
        return;
      }

      // footer fixed/sticky ho to wo content ke upar baithta hai — uski height minus karo
      const pos = footer ? getComputedStyle(footer).position : "static";
      const overlay = pos === "fixed" || pos === "sticky";
      const footerH = footer && overlay ? footer.offsetHeight : 0;

      const top = el.getBoundingClientRect().top + window.scrollY;
      const height = Math.max(640, Math.floor(window.innerHeight - top - footerH - 20));
      setFit({ height, pad: footerH });
    };

    calc();
    window.addEventListener("resize", calc);
    const ro = footer && typeof ResizeObserver !== "undefined" ? new ResizeObserver(calc) : null;
    if (ro) ro.observe(footer);

    return () => {
      window.removeEventListener("resize", calc);
      if (ro) ro.disconnect();
    };
  }, []);
  const [route, setRoute] = useState(null); // { order, path, legs, distance, duration }
  const [routing, setRouting] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [activeIdx, setActiveIdx] = useState(null);

  /* ── File upload ── */
  const handleFile = useCallback(async (file) => {
    if (!file) return;
    setError("");
    setRoute(null);
    setActiveIdx(null);
    setFileName(file.name);

    try {
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: "array", cellDates: true, dateNF: DATE_FMT });

      // jis sheet me coordinates mile wahi use hogi (pehli sheet pehle dekhi jati hai)
      let found = null;
      for (const sheetName of wb.SheetNames) {
        const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], {
          header: 1,
          raw: false,
          defval: "",
          blankrows: false,
          dateNF: DATE_FMT,
        });
        const res = extractPoints(rows);
        if (!found) found = res;
        if (res.points.length) {
          found = wb.SheetNames.length > 1 ? { ...res, note: `Sheet "${sheetName}" · ${res.note}` } : res;
          break;
        }
      }
      const { points: pts, skipped, note } = found;

      setPoints(pts);
      setParseInfo({ skipped, note });

      if (pts.length < 2) {
        setError(note || "Route ke liye kam se kam 2 valid coordinates chahiye.");
      }
    } catch (e) {
      console.error(e);
      setPoints([]);
      setError("File read nahi ho payi. .xlsx / .xls / .csv file upload karo.");
    }
  }, []);

  /* ── Route banana ── */
  const generateRoute = useCallback(async () => {
    if (points.length < 2 || !window.google) return;
    setRouting(true);
    setError("");
    setProgress("");
    try {
      const result = await buildRoute(points, optimize, (i, total) =>
        setProgress(total > 1 ? `Route ban raha hai… ${i}/${total}` : "Route ban raha hai…")
      );
      setRoute(result);
      setListTab("roads");
    } catch (e) {
      console.error(e);
      setRoute(null);
      setError(
        e?.message ||
          "Route nahi ban paya. Google Cloud me Directions API enable hai ya nahi check karo."
      );
    } finally {
      setRouting(false);
      setProgress("");
    }
  }, [points, optimize]);

  // Visiting order — route ban gaya to optimized order, warna sheet order
  const visitOrder = useMemo(
    () => (route ? route.order : points.map((_, i) => i)),
    [route, points]
  );

  // Highway / named / local road me kitne km chala
  const roadStats = useMemo(() => {
    const st = { highway: 0, named: 0, local: 0 };
    route?.legs?.forEach((l) => l.segments.forEach((seg) => { st[seg.cls] += seg.meters; }));
    return st;
  }, [route]);

  /* ── Point ka popup (marker click ya list click) ── */
  const openPopup = useCallback(
    (pos) => {
      const map = mapRef.current;
      const marker = markersRef.current[pos];
      const p = points[visitOrder[pos]];
      if (!map || !marker || !p || !window.google) return;
      if (!infoRef.current) infoRef.current = new window.google.maps.InfoWindow();

      // popup ki size map ke size ke hisaab se — bada, par map se bahar nahi
      const div = map.getDiv();
      const width = Math.max(260, Math.min(620, div.clientWidth - 90));
      const maxH = Math.max(260, div.clientHeight - 60);
      infoRef.current.setOptions({ maxWidth: width + 40 });
      infoRef.current.setContent(popupHtml(p, pos, visitOrder.length, width, maxH));
      infoRef.current.open({ map, anchor: marker });
    },
    [points, visitOrder]
  );
  const openPopupRef = useRef(openPopup);
  openPopupRef.current = openPopup;

  /* ── Markers ── */
  useEffect(() => {
    markersRef.current.forEach((m) => m.setMap(null));
    markersRef.current = [];

    if (infoRef.current) infoRef.current.close();

    const map = mapRef.current;
    if (!map || !window.google || !points.length) return;

    const gm = window.google.maps;
    const last = visitOrder.length - 1;

    visitOrder.forEach((pi, pos) => {
      const p = points[pi];
      const isFirst = pos === 0;
      const isLast = pos === last && last > 0;
      const color = isFirst ? "#16a34a" : isLast ? "#dc2626" : "#2563eb";

      const marker = new gm.Marker({
        map,
        position: { lat: p.lat, lng: p.lng },
        title: `${pos + 1}. ${p.name} (row ${p.row})`,
        label: { text: String(pos + 1), color: "#fff", fontSize: "11px", fontWeight: "700" },
        icon: {
          path: gm.SymbolPath.CIRCLE,
          scale: isFirst || isLast ? 13 : 10,
          fillColor: color,
          fillOpacity: 1,
          strokeColor: "#fff",
          strokeWeight: 2,
        },
        zIndex: isFirst || isLast ? 999 : pos,
      });
      marker.addListener("click", () => {
        setActiveIdx(pos);
        openPopupRef.current(pos);
      });
      markersRef.current.push(marker);
    });

    const bounds = new gm.LatLngBounds();
    points.forEach((p) => bounds.extend({ lat: p.lat, lng: p.lng }));
    if (!bounds.isEmpty()) {
      map.fitBounds(bounds, 60);
      gm.event.addListenerOnce(map, "bounds_changed", () => {
        if (map.getZoom() > 17) map.setZoom(17);
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [points, visitOrder]);

  /* ── Route: har road segment alag rang me, click par road ka naam ── */
  useEffect(() => {
    polylinesRef.current.forEach((pl) => pl.setMap(null));
    polylinesRef.current = [];
    if (infoRef.current) infoRef.current.close();

    const map = mapRef.current;
    if (!map || !window.google || !route?.legs?.length) return;
    const gm = window.google.maps;
    if (!infoRef.current) infoRef.current = new gm.InfoWindow();

    const all = route.legs.flatMap((l) => l.segments);

    // safed casing — taaki route har map type par (satellite par bhi) saaf dikhe
    polylinesRef.current.push(
      new gm.Polyline({
        map,
        path: all.flatMap((seg) => seg.path),
        strokeColor: "#ffffff",
        strokeOpacity: 0.9,
        strokeWeight: 9,
        zIndex: 1,
        clickable: false,
      })
    );

    all.forEach((seg) => {
      const pl = new gm.Polyline({
        map,
        path: seg.path,
        strokeColor: ROAD_COLORS[seg.cls],
        strokeOpacity: 1,
        strokeWeight: 5,
        zIndex: 2,
      });
      pl.addListener("click", (e) => {
        infoRef.current.setContent(
          `<div style="color:#111;font:13px Arial,sans-serif"><strong>${escapeHtml(seg.road)}</strong><br>${ROAD_LABELS[seg.cls]}<br>${fmtDist(seg.meters)}</div>`
        );
        infoRef.current.setPosition(e.latLng);
        infoRef.current.open(map);
      });
      polylinesRef.current.push(pl);
    });
  }, [route]);

  /* ── Map type toggle ── */
  useEffect(() => {
    mapTypeRef.current = mapType;
    const cfg = MAP_MODES[mapType];
    if (mapRef.current) {
      mapRef.current.setMapTypeId(cfg.mapTypeId);
      mapRef.current.setOptions({ styles: cfg.styles });
    }
  }, [mapType]);

  /* ── Row click → map pe zoom ── */
  const focusStop = useCallback(
    (pos) => {
      setActiveIdx(pos);
      const p = points[visitOrder[pos]];
      const map = mapRef.current;
      if (!p || !map) return;
      map.panTo({ lat: p.lat, lng: p.lng });
      map.setZoom(Math.max(map.getZoom() || 0, 17));
      openPopup(pos);
    },
    [points, visitOrder, openPopup]
  );

  // Road list me segment par click → map us segment par zoom
  const focusSegment = useCallback((seg) => {
    const map = mapRef.current;
    if (!map || !window.google || !seg.path.length) return;
    const bounds = new window.google.maps.LatLngBounds();
    seg.path.forEach((pt) => bounds.extend(pt));
    map.fitBounds(bounds, 80);
  }, []);

  const onLoad = useCallback((map) => {
    mapRef.current = map;
    const cfg = MAP_MODES[mapTypeRef.current];
    map.setMapTypeId(cfg.mapTypeId);
    map.setOptions({ styles: cfg.styles });
  }, []);

  const onUnmount = useCallback(() => {
    markersRef.current.forEach((m) => m.setMap(null));
    markersRef.current = [];
    polylinesRef.current.forEach((pl) => pl.setMap(null));
    polylinesRef.current = [];
    mapRef.current = null;
  }, []);

  const reset = () => {
    setPoints([]);
    setRoute(null);
    setFileName("");
    setError("");
    setActiveIdx(null);
    setListTab("stops");
    setParseInfo({ skipped: 0, note: "" });
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  /* ─────────────── RENDER ─────────────── */
  
return (
  <div className="gc-root" style={{ paddingBottom: 20 + fit.pad }}>
    <style>{CSS}</style>

    <header className="gc-head">
      <div>
        <h1 className="gc-title">Route Planner</h1>
        <p className="gc-sub">
          Upload an Excel file containing coordinates to generate a road route connecting the first point to the last.
        </p>
      </div>
    </header>

    <div className="gc-layout" ref={layoutRef} style={fit.height ? { height: fit.height } : undefined}>
      {/* ── LEFT PANEL ── */}
      <aside className="gc-panel">
        <div className="gc-card">
          <label className="gc-drop">
            <input
              ref={fileInputRef}
              type="file"
              accept=".xlsx,.xls,.csv"
              onChange={(e) => handleFile(e.target.files?.[0])}
              hidden
            />
            <span className="gc-drop-main">
              {fileName ? fileName : "Choose an XLSX / CSV file"}
            </span>
            <span className="gc-drop-hint">
              Required columns: <code>Geo-coordinates</code> (or <code>lat</code> + <code>lng</code>)
            </span>
          </label>

          {points.length > 0 && (
            <p className="gc-meta">
              {points.length} valid locations found
              {parseInfo.skipped > 0 && ` · ${parseInfo.skipped} rows skipped due to invalid coordinates`}
              {parseInfo.note && <><br /><span className="gc-muted">{parseInfo.note}</span></>}
            </p>
          )}

          <label className="gc-check">
            <input
              type="checkbox"
              checked={optimize}
              onChange={(e) => setOptimize(e.target.checked)}
            />
            <span>
              Optimize stop sequence
              <small>
                Keep the starting and ending points fixed while optimizing the order of intermediate stops. Disable this option to follow the original row order in the uploaded file.
              </small>
            </span>
          </label>

          <div className="gc-actions">
            <button
              className="gc-btn gc-btn-primary"
              disabled={points.length < 2 || routing || !isLoaded}
              onClick={generateRoute}
            >
              {routing ? progress || "Generating route…" : "Generate Route"}
            </button>
            <button className="gc-btn" onClick={reset} disabled={!points.length && !fileName}>
              Reset
            </button>
          </div>

          {error && <p className="gc-error">{error}</p>}
        </div>

        {route && (
          <div className="gc-stats">
            <div>
              <span className="gc-stat-val">{fmtKm(route.distance)}</span>
              <span className="gc-stat-lbl">Total Distance</span>
            </div>
            <div>
              <span className="gc-stat-val">{fmtTime(route.duration)}</span>
              <span className="gc-stat-lbl">Estimated Driving Time</span>
            </div>
            <div>
              <span className="gc-stat-val">{points.length}</span>
              <span className="gc-stat-lbl">Total Stops</span>
            </div>
          </div>
        )}

        {route && (
          <div className="gc-card gc-road-stats">
            {Object.keys(ROAD_COLORS).map((k) => (
              <div key={k} className="gc-rs-row">
                <i style={{ background: ROAD_COLORS[k] }} />
                <span>{ROAD_LABELS[k]}</span>
                <strong>{fmtKm(roadStats[k])}</strong>
              </div>
            ))}
          </div>
        )}

        {points.length > 0 && (
          <div className="gc-card gc-list-card">
            <div className="gc-tabs">
              <button
                className={`gc-tab ${listTab === "stops" || !route ? "gc-tab-on" : ""}`}
                onClick={() => setListTab("stops")}
              >
                {route ? "Route Sequence" : "Uploaded Locations"}
              </button>
              {route && (
                <button
                  className={`gc-tab ${listTab === "roads" ? "gc-tab-on" : ""}`}
                  onClick={() => setListTab("roads")}
                >
                  Road Details
                </button>
              )}
            </div>
            {listTab === "roads" && route ? (
              <RoadsList
                route={route}
                points={points}
                order={route.order}
                onSegment={focusSegment}
              />
            ) : (
              <ol className="gc-list">
                {visitOrder.map((pi, pos) => {
                  const p = points[pi];
                  const leg = route?.legs?.[pos];
                  const isFirst = pos === 0;
                  const isLast = pos === visitOrder.length - 1;
                  return (
                    <li
                      key={`${pi}-${pos}`}
                      className={`gc-stop ${activeIdx === pos ? "gc-stop-active" : ""}`}
                      onClick={() => focusStop(pos)}
                    >
                      <span
                        className="gc-badge"
                        style={{
                          background: isFirst ? "#16a34a" : isLast ? "#dc2626" : "#2563eb",
                        }}
                      >
                        {pos + 1}
                      </span>
                      <span className="gc-stop-body">
                        <strong>{p.name}</strong>
                        <small>
                          {p.lat.toFixed(6)}, {p.lng.toFixed(6)} · Row {p.row}
                        </small>
                      </span>
                      {leg && !isLast && (
                        <span className="gc-leg">{fmtKm(leg.meters)}</span>
                      )}
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        )}
      </aside>

      {/* ── MAP ── */}
      <section className="gc-map-wrap">
        <div className="gc-map-bar">
          {Object.entries(MAP_MODES).map(([key, mode]) => (
            <button
              key={key}
              className={`gc-chip ${mapType === key ? "gc-chip-on" : ""}`}
              onClick={() => setMapType(key)}
            >
              {mode.name}
            </button>
          ))}
        </div>

        {route && (
          <div className="gc-legend">
            {Object.keys(ROAD_COLORS).map((k) => (
              <span key={k}>
                <i style={{ background: ROAD_COLORS[k] }} />
                {ROAD_LABELS[k]}
              </span>
            ))}
          </div>
        )}

        {loadError ? (
          <div className="gc-map-msg">
            Unable to load Google Maps. Please check your API key and network connection.
          </div>
        ) : !isLoaded ? (
          <div className="gc-map-msg">Loading map…</div>
        ) : (
          <GoogleMap
            mapContainerStyle={MAP_CONTAINER_STYLE}
            center={INDIA_CENTER}
            zoom={5}
            mapTypeId={MAP_MODES[mapType].mapTypeId}
            onLoad={onLoad}
            onUnmount={onUnmount}
            options={{
              maxZoom: MAX_MAP_ZOOM,
              styles: MAP_MODES[mapType].styles,
              streetViewControl: false,
              mapTypeControl: false,
              fullscreenControl: true,
            }}
          />
        )}
      </section>
    </div>
  </div>
);

}

/* ─────────────────────────────────────────────
   STYLES (is page tak limited, "gc-" prefix)
───────────────────────────────────────────── */
const CSS = `
.gc-root{position:relative;isolation:isolate;width:100%;max-width:100%;overflow-x:clip;background:#12121f;color:#e6e8ef;padding:20px;box-sizing:border-box;font-family:inherit}
.gc-head{margin-bottom:16px}
.gc-title{margin:0;font-size:22px;font-weight:700}
.gc-sub{margin:4px 0 0;color:#9aa3b5;font-size:14px}
.gc-layout{display:grid;grid-template-columns:clamp(320px,30vw,400px) minmax(0,1fr);gap:16px;height:clamp(640px,80vh,860px);min-height:640px}
.gc-panel{display:flex;flex-direction:column;gap:12px;min-height:0;min-width:0;overflow-y:auto;padding-right:4px}
.gc-panel>*{flex-shrink:0}
.gc-panel>.gc-list-card{flex:1 0 260px}
.gc-card{background:#1a1a2e;border:1px solid #2a2a45;border-radius:10px;padding:14px}
.gc-drop{display:flex;flex-direction:column;gap:4px;padding:16px;border:1.5px dashed #3b3b60;border-radius:8px;cursor:pointer;text-align:center;transition:border-color .15s,background .15s}
.gc-drop:hover{border-color:#00e5a0;background:#1f1f38}
.gc-drop-main{font-weight:600;word-break:break-all}
.gc-drop-hint{font-size:12px;color:#9aa3b5}
.gc-drop-hint code{background:#26264a;padding:1px 5px;border-radius:4px}
.gc-meta{margin:10px 0 0;font-size:13px}
.gc-muted{color:#9aa3b5;font-size:12px}
.gc-check{display:flex;gap:10px;margin-top:12px;font-size:14px;cursor:pointer;align-items:flex-start}
.gc-check input{margin-top:3px;accent-color:#00e5a0}
.gc-check small{display:block;color:#9aa3b5;font-size:12px;margin-top:2px;line-height:1.4}
.gc-actions{display:flex;gap:8px;margin-top:14px}
.gc-btn{padding:9px 14px;border-radius:8px;border:1px solid #3b3b60;background:#22223d;color:#e6e8ef;cursor:pointer;font-size:14px}
.gc-btn:hover:not(:disabled){border-color:#00e5a0}
.gc-btn:disabled{opacity:.45;cursor:not-allowed}
.gc-btn:focus-visible,.gc-chip:focus-visible,.gc-stop:focus-visible{outline:2px solid #00e5a0;outline-offset:2px}
.gc-btn-primary{flex:1;background:#00e5a0;border-color:#00e5a0;color:#06281e;font-weight:700}
.gc-error{margin:12px 0 0;padding:9px 11px;background:#3a1620;border:1px solid #7a2a3c;border-radius:8px;color:#ffb4c0;font-size:13px}
.gc-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.gc-stats>div{background:#1a1a2e;border:1px solid #2a2a45;border-radius:10px;padding:10px 12px;display:flex;flex-direction:column}
.gc-stat-val{font-size:17px;font-weight:700;color:#00e5a0}
.gc-stat-lbl{font-size:12px;color:#9aa3b5}
.gc-list-card{flex:1;min-height:0;display:flex;flex-direction:column;padding:0;overflow:hidden}
.gc-list-head{padding:10px 14px;font-weight:600;border-bottom:1px solid #2a2a45}
.gc-list{list-style:none;margin:0;padding:6px;overflow:auto;flex:1}
.gc-stop{display:flex;align-items:center;gap:10px;padding:8px;border-radius:8px;cursor:pointer}
.gc-stop:hover{background:#22223d}
.gc-stop-active{background:#26264a}
.gc-badge{flex:none;width:24px;height:24px;border-radius:50%;color:#fff;font-size:11px;font-weight:700;display:grid;place-items:center}
.gc-stop-body{flex:1;min-width:0;display:flex;flex-direction:column}
.gc-stop-body strong{font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gc-stop-body small{color:#9aa3b5;font-size:11px}
.gc-leg{flex:none;font-size:12px;color:#00e5a0}
.gc-map-wrap{position:relative;min-width:0;height:100%;border-radius:10px;overflow:hidden;border:1px solid #2a2a45;min-height:400px}
.gc-map-bar{position:absolute;z-index:5;top:10px;left:10px;display:flex;gap:6px}
.gc-chip{padding:6px 12px;border-radius:999px;border:1px solid #3b3b60;background:rgba(26,26,46,.92);color:#e6e8ef;font-size:13px;cursor:pointer}
.gc-chip-on{background:#00e5a0;border-color:#00e5a0;color:#06281e;font-weight:600}
.gc-map-msg{height:100%;display:grid;place-items:center;color:#9aa3b5}
.gc-tabs{display:flex;gap:4px;padding:6px;border-bottom:1px solid #2a2a45}
.gc-tab{flex:1;padding:7px;border-radius:7px;border:0;background:transparent;color:#9aa3b5;font-size:13px;cursor:pointer}
.gc-tab:hover{color:#e6e8ef}
.gc-tab-on{background:#26264a;color:#e6e8ef;font-weight:600}
.gc-tab:focus-visible,.gc-seg:focus-visible{outline:2px solid #00e5a0;outline-offset:2px}
.gc-list-card{min-height:240px}
.gc-road-stats{display:flex;flex-direction:column;gap:7px;padding:10px 14px}
.gc-rs-row{display:flex;align-items:center;gap:10px;font-size:13px}
.gc-rs-row i,.gc-legend i{display:inline-block;width:18px;height:5px;border-radius:3px;flex:none}
.gc-rs-row span{flex:1}
.gc-legend{position:absolute;z-index:5;left:10px;bottom:28px;background:rgba(26,26,46,.94);border:1px solid #3b3b60;border-radius:8px;padding:8px 10px;display:flex;flex-direction:column;gap:5px;font-size:12px;color:#e6e8ef}
.gc-legend span{display:flex;align-items:center;gap:8px}
.gc-leg-block{border-bottom:1px solid #2a2a45}
.gc-leg-block summary{cursor:pointer;padding:9px 8px;display:flex;justify-content:space-between;gap:8px;font-size:13px;font-weight:600;list-style:none}
.gc-leg-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gc-seg-list{list-style:none;margin:0;padding:0 4px 8px}
.gc-seg{display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:6px;cursor:pointer}
.gc-seg:hover{background:#22223d}
.gc-seg-bar{flex:none;width:4px;height:28px;border-radius:2px}
.gc-seg-name{flex:1;min-width:0;display:flex;flex-direction:column;font-size:13px}
.gc-seg-name small{color:#9aa3b5;font-size:11px}
.gc-pop{box-sizing:border-box;font:13px/1.4 "Segoe UI",Arial,sans-serif;color:#111827;padding:0 6px 2px 2px;overflow:auto}
.gc-pop-head{display:flex;align-items:center;gap:12px;padding:0 30px 8px 0;border-bottom:2px solid #e5e7eb;margin-bottom:8px}
.gc-pop-badge{flex:none;min-width:34px;height:34px;border-radius:17px;color:#fff;font-weight:700;font-size:14px;display:grid;place-items:center;padding:0 6px}
.gc-pop-title{font-size:17px;font-weight:700;line-height:1.25;color:#0f172a}
.gc-pop-coord{font-size:12px;color:#64748b;margin-top:1px;font-variant-numeric:tabular-nums}
.gc-sec{margin-bottom:7px}
.gc-sec-t{font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#2563eb;margin-bottom:4px}
.gc-grid{display:grid;grid-auto-flow:row dense;gap:5px 7px}
.gc-f{display:flex;flex-direction:column;min-width:0;background:#f8fafc;border:1px solid #e8edf3;border-radius:7px;padding:3px 9px}
.gc-f-mid{grid-column:span 2}
.gc-f-wide{grid-column:1/-1}
.gc-f-k{font-size:10.5px;line-height:1.3;color:#64748b;font-weight:600}
.gc-f-v{font-size:13px;color:#111827;font-weight:500;white-space:pre-line;word-break:break-word}
.gc-pop-foot{border-top:1px solid #e5e7eb;padding-top:5px;text-align:right}
.gc-pop-foot a{color:#2563eb;font-size:12px;font-weight:600;text-decoration:none}
.gc-pop-foot a:hover{text-decoration:underline}
.gm-style .gm-style-iw-c{max-height:none!important;border-radius:14px!important}
.gm-style .gm-style-iw-d{max-height:none!important;overflow:visible!important}
@media (max-width:900px){
  .gc-layout{grid-template-columns:minmax(0,1fr);height:auto;min-height:0}
  .gc-panel{overflow-y:visible;padding-right:0}
  .gc-map-wrap{height:60vh}
  .gc-panel>.gc-list-card{flex:0 0 auto;max-height:340px}
}
`;