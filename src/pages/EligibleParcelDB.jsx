// EligibleParcelDB.jsx
// Flow: KML upload -> verify every parcel -> save to backend -> see saved parcels on the map.
//
// Install:  npm i leaflet react-leaflet @tmcw/togeojson @turf/area
// API calls live in ./eligibleParcelApi.js (change the import path below to match your folders)

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MapContainer, TileLayer, GeoJSON, LayersControl } from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { kml as kmlToGeoJSON } from "@tmcw/togeojson";
import turfArea from "@turf/area";
import { createParcel, getAllParcels, getFilterOptions, runPool } from "../api/eligibleParcelApi";

/* ───────────────────────────── config ───────────────────────────── */
const UPLOAD_CONCURRENCY = 4; // parallel POST requests
const MAX_DB_PAGES = 20; // 20 pages x 100 = 2000 parcels drawn on the map
const ROW_CAP = 200; // table rows shown before "Show all"
const INDIA = { minLng: 68, maxLng: 98, minLat: 6, maxLat: 38 };

/* ───────────────────────────── helpers ───────────────────────────── */
const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const show = (v) => (v === null || v === undefined || v === "" ? "—" : v);

/* ── reading fields out of a KML placemark ──
   A KML field is matched by its NAME (spaces, case, _ and - are ignored):
   1) exact alias  2) name that CONTAINS the keyword  3) fallback.
   To teach it a new field name, add it to "exact" or "contains" below. */
const norm = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, "");
const tokensOf = (k) =>
  String(k).replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

// words that mean "this is a different field" (e.g. farmer_id is not farmer_name)
const isExcluded = (key, list = []) => {
  const n = norm(key);
  const toks = tokensOf(key);
  return list.some((w) => toks.includes(w) || (w.length < 3 ? n.endsWith(w) : n.includes(w)));
};

const FIELD_RULES = {
  farmer_name: {
    exact: ["farmername", "farmersname", "nameoffarmer", "farmer"],
    contains: ["farmername", "farmer"],
    fallback: ["name"], // Placemark name
    exclude: ["id", "no", "code", "age", "mobile", "phone", "contact", "number", "father", "husband", "aadhaar", "aadhar", "bank", "photo", "count", "uid"],
  },
  village: { exact: ["village", "villagename"], contains: ["village"], exclude: ["id", "no", "code"] },
  block: { exact: ["block", "blockname", "tehsil", "taluka"], contains: ["block", "tehsil", "taluka"], exclude: ["id", "no", "code"] },
  district: { exact: ["district", "districtname", "dist"], contains: ["district"], exclude: ["id", "no", "code"] },
  state: { exact: ["state", "statename"], contains: ["state"], exclude: ["id", "no", "code", "status", "statement", "estate"] },
  interviewer_name: {
    exact: ["interviewername", "interviewer", "surveyor", "surveyorname", "enumerator", "enumeratorname"],
    contains: ["interviewer", "surveyor", "enumerator"],
    exclude: ["id", "no", "code", "phone", "mobile", "contact"],
  },
  model_no: {
    exact: ["modelno", "modelnumber", "model"],
    // "treesplanted" -> F5_19_Please_select_the_trees_planted_in_the_project_area
    contains: ["model", "treesplanted"],
    exclude: ["id"],
  },
  project_code: { exact: ["projectcode", "projectid", "projectno"], contains: ["projectcode"], exclude: [] },
  submission_id: { exact: ["submissionid", "submissionno", "submission"], contains: ["submission"], exclude: ["time", "date"] },
  submission_time: {
    exact: ["submissiontime", "submissiondate", "submissiondatetime", "submittedat", "submittedon"],
    contains: ["submissiontime", "submissiondate", "submittedat", "submittedon"],
    exclude: [],
  },
  area: {
    exact: ["area", "areaha", "areainha", "areahectare", "landarea", "parcelarea", "totalarea"],
    contains: ["area"],
    exclude: ["id", "code", "unit", "type", "name", "perimeter", "no", "tree", "select", "plant"],
  },
};

function findEntry(props, rule) {
  const entries = Object.entries(props).filter(
    ([, v]) => v !== null && v !== undefined && typeof v !== "object" && String(v).trim() !== ""
  );
  const out = ([key, v]) => ({ key, value: String(v).trim() });

  for (const alias of rule.exact) {
    const hit = entries.find(([k]) => norm(k) === alias);
    if (hit) return out(hit);
  }
  for (const word of rule.contains || []) {
    const hits = entries
      .filter(([k]) => norm(k).includes(word) && !isExcluded(k, rule.exclude))
      .sort((a, b) => norm(a[0]).length - norm(b[0]).length); // closest name first
    if (hits.length) return out(hits[0]);
  }
  for (const alias of rule.fallback || []) {
    const hit = entries.find(([k]) => norm(k) === alias);
    if (hit) return out(hit);
  }
  return null;
}
const findValue = (props, rule) => findEntry(props, rule)?.value ?? "";

// Some KMLs (QGIS / ODK / Google Earth) keep the fields inside the description as an HTML table or "key: value" lines
function parseDescription(desc) {
  const out = {};
  const html = desc && typeof desc === "object" ? desc.value : desc;
  if (!html || typeof html !== "string") return out;

  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("tr").forEach((tr) => {
    const cells = tr.querySelectorAll("td,th");
    if (cells.length >= 2) {
      const k = cells[0].textContent.trim();
      const v = cells[1].textContent.trim();
      if (k && v) out[k] = v;
    }
  });
  if (!Object.keys(out).length) {
    html
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, "\n")
      .split(/\n+/)
      .forEach((line) => {
        const m = line.match(/^\s*([^:=]{1,60}?)\s*[:=]\s*(.+)$/);
        if (m) out[m[1].trim()] = m[2].trim();
      });
  }
  return out;
}

const parseNumber = (v) => {
  const n = parseFloat(String(v ?? "").replace(/,/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
};

// KML area -> hectares (guesses the unit from the field name: acre / sq m, otherwise hectare)
const areaToHa = (entry) => {
  const n = parseNumber(entry?.value);
  if (!n) return null;
  const key = entry.key.toLowerCase();
  if (/acre/.test(key)) return n * 0.404686;
  if (/(sqm|sq_m|sq\.?\s?m|square|m2|m²)/.test(key)) return n / 10000;
  return n;
};

// seconds, milliseconds or any date text -> milliseconds
const parseTime = (v) => {
  const t = String(v ?? "").trim();
  if (!t) return null;
  if (/^\d+(\.\d+)?$/.test(t)) {
    const n = Number(t);
    return Math.round(n < 1e11 ? n * 1000 : n);
  }
  const d = Date.parse(t);
  return Number.isNaN(d) ? null : d;
};

const FIELD_COLS = [
  ["farmer_name", "Farmer name"],
  ["village", "Village"],
  ["block", "Block"],
  ["district", "District"],
  ["state", "State"],
  ["interviewer_name", "Interviewer"],
  ["model_no", "Model no."],
  ["project_code", "Project code"],
  ["submission_id", "Submission ID"],
];

// filters shown above the map (they filter the SAVED parcels)
const FILTERS = [
  ["state", "State"],
  ["district", "District"],
  ["block", "Block"],
  ["village", "Village"],
  ["project_code", "Project code"],
];
const EMPTY_FILTERS = { state: "", district: "", block: "", village: "", project_code: "" };

const IGNORED_KEYS = /^(description|styleurl|visibility|tessellate|extrude|altitudemode|stroke.*|fill.*|icon|snippet|timestamp|begin|end|open|drawOrder|gx_.*)$/i;

const areaFromKml = (row, src) => src === "kml" && row.areaKml > 0;
const areaOf = (row, src) => (areaFromKml(row, src) ? row.areaKml : row.areaCalc);

const stripZ = (c) => {
  if (!c.length) return c;
  return Array.isArray(c[0]) ? c.map(stripZ) : [c[0], c[1]];
};

function normalizeGeometry(geom) {
  const warnings = [];
  if (!geom) return { geometry: null, error: "No geometry", warnings };
  let g = geom;

  if (g.type === "GeometryCollection") {
    const parts = (g.geometries || []).filter(Boolean);
    const onlyPolys = parts.length && parts.every((p) => p.type === "Polygon" || p.type === "MultiPolygon");
    if (!onlyPolys) return { geometry: null, error: "Mixed geometry – only polygons are allowed", warnings };
    g = {
      type: "MultiPolygon",
      coordinates: parts.flatMap((p) => (p.type === "Polygon" ? [p.coordinates] : p.coordinates)),
    };
  }
  if (g.type !== "Polygon" && g.type !== "MultiPolygon") {
    return { geometry: null, error: `${g.type} is not allowed – only Polygon / MultiPolygon`, warnings };
  }

  let autoClosed = false;
  const close = (ring) => {
    const a = ring[0];
    const b = ring[ring.length - 1];
    if (a && b && (a[0] !== b[0] || a[1] !== b[1])) {
      autoClosed = true;
      return [...ring, a];
    }
    return ring;
  };
  const coords = stripZ(g.coordinates);
  const closed = g.type === "Polygon" ? coords.map(close) : coords.map((poly) => poly.map(close));
  if (autoClosed) warnings.push("Ring was not closed – closed automatically");

  return { geometry: { type: g.type, coordinates: closed }, warnings };
}

function geometryIssues(geometry) {
  const errors = [];
  const warnings = [];
  const rings = geometry.type === "Polygon" ? geometry.coordinates : geometry.coordinates.flat();
  if (!rings.length) return { errors: ["Empty geometry"], warnings };

  let outsideIndia = false;
  for (const ring of rings) {
    if (ring.length < 4) return { errors: ["A ring has fewer than 4 points"], warnings };
    for (const [x, y] of ring) {
      if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 180 || Math.abs(y) > 90) {
        return { errors: ["Coordinates are outside the lat/lng range"], warnings };
      }
      if (x < INDIA.minLng || x > INDIA.maxLng || y < INDIA.minLat || y > INDIA.maxLat) outsideIndia = true;
    }
  }
  if (outsideIndia) warnings.push("Located outside India – check lat/lng order");
  return { errors, warnings };
}

function makeRow(feature, index) {
  const props = { ...parseDescription(feature.properties?.description), ...(feature.properties || {}) };
  const { geometry, error, warnings: gw } = normalizeGeometry(feature.geometry);
  const geoErrors = [];
  const geoWarnings = [...gw];
  let areaCalc = null;

  if (error) {
    geoErrors.push(error);
  } else {
    const issues = geometryIssues(geometry);
    geoErrors.push(...issues.errors);
    geoWarnings.push(...issues.warnings);
    if (!issues.errors.length) {
      const m2 = turfArea({ type: "Feature", properties: {}, geometry });
      areaCalc = m2 / 10000;
      if (!(areaCalc > 0)) geoErrors.push("Area is zero");
      else if (areaCalc > 1000) geoWarnings.push(`Very large parcel (${areaCalc.toFixed(1)} ha)`);
    }
  }

  const fields = {};
  FIELD_COLS.forEach(([k]) => {
    fields[k] = findValue(props, FIELD_RULES[k]);
  });

  return {
    key: `${index}-${Math.random().toString(36).slice(2, 8)}`,
    n: index + 1,
    geometry,
    areaCalc, // calculated from the shape (ha)
    areaKml: areaToHa(findEntry(props, FIELD_RULES.area)), // read from the KML field (ha)
    subTime: parseTime(findValue(props, FIELD_RULES.submission_time)),
    rawKeys: Object.keys(props).filter((k) => !IGNORED_KEYS.test(k)),
    geoErrors,
    geoWarnings,
    include: geoErrors.length === 0,
    status: "pending", // pending | uploading | success | failed
    message: "",
    savedId: null,
    fields,
  };
}

// DB column sizes: model_no is VARCHAR(100), the rest VARCHAR(255). Change here if you widen a column.
const MAX_LEN = { model_no: 100, default: 255 };

const evaluate = (row) => {
  const errors = [...row.geoErrors];
  FIELD_COLS.forEach(([k, label]) => {
    const max = MAX_LEN[k] || MAX_LEN.default;
    const len = (row.fields[k] || "").length;
    if (len > max) errors.push(`${label} is too long (${len}/${max} characters)`);
  });
  if (!row.fields.farmer_name.trim()) errors.push("Farmer name is required");
  return { errors, warnings: row.geoWarnings };
};

const statusCode = (row, ev) => (ev.errors.length ? "e" : !row.include ? "x" : ev.warnings.length ? "w" : "o");

/* ───────────────────────── map styles & popups ───────────────────────── */
const SAVED_STYLE = { color: "#18A058", weight: 2, fillColor: "#18A058", fillOpacity: 0.3 };
const PREVIEW_STYLES = {
  o: { color: "#FF8A1F", weight: 2, dashArray: "6 4", fillColor: "#FF8A1F", fillOpacity: 0.3 },
  w: { color: "#E5B800", weight: 2, dashArray: "6 4", fillColor: "#E5B800", fillOpacity: 0.3 },
  e: { color: "#E5392B", weight: 2, dashArray: "6 4", fillColor: "#E5392B", fillOpacity: 0.3 },
  x: { color: "#8A9690", weight: 1, dashArray: "2 4", fillColor: "#8A9690", fillOpacity: 0.12 },
};
const previewStyle = (f) => PREVIEW_STYLES[f.properties._c] || PREVIEW_STYLES.o;
const savedPoint = (_f, latlng) => L.circleMarker(latlng, { radius: 6, ...SAVED_STYLE, fillOpacity: 0.7 });

const popupHtml = (title, entries, note) =>
  `<div class="epdb-pop"><strong>${esc(show(title) === "—" ? "Unnamed parcel" : title)}</strong>` +
  (note ? `<p>${esc(note)}</p>` : "") +
  `<dl>${entries.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(show(v))}</dd>`).join("")}</dl></div>`;

const fmtTime = (ms) => (ms ? new Date(Number(ms)).toLocaleString("en-IN") : "—");

const savedPopup = (p) =>
  popupHtml(p.farmer_name, [
    ["ID", p.id],
    ["Area (ha)", p.area],
    ["Village", p.village],
    ["Block", p.block],
    ["District", p.district],
    ["State", p.state],
    ["Interviewer", p.interviewer_name],
    ["Model no.", p.model_no],
    ["Project code", p.project_code],
    ["Submission ID", p.submission_id],
    ["Submitted", fmtTime(p.submission_time)],
    ["Created by", p.created_by],
    ["Updated", fmtTime(p.updated_at)],
  ]);

/* ───────────────────────────── component ───────────────────────────── */
export default function EligibleParcelDB() {
  const [defaults, setDefaults] = useState({
    state: "",
    district: "",
    block: "",
    village: "",
    interviewer_name: "",
    model_no: "",
    project_code: "",
  });
  const [batchId, setBatchId] = useState(
    () => `KML-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${Date.now().toString().slice(-5)}`
  );
  const [fileName, setFileName] = useState("");
  const [areaSource, setAreaSource] = useState("kml"); // kml = use KML area when present, calc = always from shape
  const [kmlFields, setKmlFields] = useState([]);
  const [parseError, setParseError] = useState("");
  const [rows, setRows] = useState([]);
  const [showAll, setShowAll] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0 });

  const [saved, setSaved] = useState({ rows: [], total: 0, version: 0, loading: false, error: "" });
  const [showPreview, setShowPreview] = useState(true);
  const [showSaved, setShowSaved] = useState(true);
  const [map, setMap] = useState(null);
  const [fitToken, setFitToken] = useState(0);
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [filterOptions, setFilterOptions] = useState({});
  const [optionsError, setOptionsError] = useState("");

  const savedReq = useRef(0); // ignore slow, outdated responses
  const optionsReq = useRef(0);
  const zoomAfterFilter = useRef(false);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const live = useRef({});
  live.current = { defaults, batchId, areaSource };
  const fileInputRef = useRef(null);
  const mapSectionRef = useRef(null);

  /* ── evaluation of every row (errors / warnings) ── */
  const evaluated = useMemo(() => rows.map((row) => ({ row, ...evaluate(row) })), [rows]);

  const summary = useMemo(() => {
    const s = { total: rows.length, ready: 0, warn: 0, err: 0, saved: 0, failed: 0 };
    evaluated.forEach(({ row, errors, warnings }) => {
      if (row.status === "success") s.saved++;
      else if (row.status === "failed") s.failed++;
      if (errors.length) s.err++;
      else if (warnings.length) s.warn++;
      if (row.include && !errors.length && row.status !== "success") s.ready++;
    });
    return s;
  }, [evaluated, rows.length]);

  // how many parcels got each value from the KML
  const coverage = useMemo(() => {
    const list = FIELD_COLS.map(([k, label]) => ({ label, n: rows.filter((r) => r.fields[k]).length }));
    list.push({ label: "Area", n: rows.filter((r) => r.areaKml > 0).length });
    list.push({ label: "Submitted", n: rows.filter((r) => r.subTime).length });
    return list;
  }, [rows]);

  /* ── map data ── */
  const previewFC = useMemo(() => {
    const features = evaluated
      .filter(({ row }) => row.status !== "success" && row.geometry)
      .map((e) => ({
        type: "Feature",
        geometry: e.row.geometry,
        properties: { _key: e.row.key, _c: statusCode(e.row, e) },
      }));
    return { type: "FeatureCollection", features };
  }, [evaluated]);

  const previewKey = `p-${fitToken}-${previewFC.features.map((f) => f.properties._c).join("")}`;

  const savedFC = useMemo(
    () => ({
      type: "FeatureCollection",
      features: saved.rows
        .filter((r) => r.geometry)
        .map(({ geometry, ...props }) => ({ type: "Feature", geometry, properties: props })),
    }),
    [saved.rows]
  );

  const fitTo = useCallback(
    (fc) => {
      if (!map || !fc.features.length) return;
      const b = L.geoJSON(fc).getBounds();
      if (b.isValid()) map.fitBounds(b, { padding: [30, 30], maxZoom: 18 });
    },
    [map]
  );

  // zoom to preview right after a KML is parsed
  useEffect(() => {
    if (fitToken > 0) fitTo(previewFC);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitToken, map]);

  // zoom to saved parcels when they load (nothing waiting in preview) or when a filter was just changed
  useEffect(() => {
    const force = zoomAfterFilter.current;
    zoomAfterFilter.current = false;
    if (savedFC.features.length && (force || !previewFC.features.length)) fitTo(savedFC);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedFC, map]);

  /* ── load saved parcels from backend ── */
  const loadSaved = useCallback(async () => {
    const id = ++savedReq.current;
    setSaved((s) => ({ ...s, loading: true, error: "" }));
    try {
      const { rows: all, total } = await getAllParcels({ maxPages: MAX_DB_PAGES, ...filters });
      if (id !== savedReq.current) return;
      setSaved((s) => ({ rows: all, total, version: s.version + 1, loading: false, error: "" }));
    } catch (e) {
      if (id !== savedReq.current) return;
      setSaved((s) => ({ ...s, loading: false, error: e.message }));
    }
  }, [filters]);

  useEffect(() => {
    loadSaved();
  }, [loadSaved]);

  /* ── dropdown values for the filters ── */
  const loadOptions = useCallback(async () => {
    const id = ++optionsReq.current;
    try {
      const json = await getFilterOptions(filters);
      if (id !== optionsReq.current) return;
      setFilterOptions(json.data || {});
      setOptionsError("");
    } catch (e) {
      if (id !== optionsReq.current) return;
      setOptionsError(`Filter lists could not be loaded: ${e.message}. Make sure the latest backend (GET /filter-options) is deployed.`);
    }
  }, [filters]);

  useEffect(() => {
    loadOptions();
  }, [loadOptions]);

  const setFilter = (k) => (e) => {
    zoomAfterFilter.current = true;
    setFilters((f) => ({ ...f, [k]: e.target.value }));
  };
  const clearFilters = () => {
    zoomAfterFilter.current = true;
    setFilters(EMPTY_FILTERS);
  };
  const activeFilterCount = Object.values(filters).filter(Boolean).length;

  /* ── KML parsing ── */
  const handleFile = async (file) => {
    setParseError("");
    if (!file) return;
    if (!/\.kml$/i.test(file.name)) {
      setParseError("Choose a .kml file. For .kmz, unzip it and use the .kml inside.");
      return;
    }
    try {
      const text = await file.text();
      const doc = new DOMParser().parseFromString(text, "text/xml");
      if (doc.querySelector("parsererror")) throw new Error("This file is not valid KML.");
      const feats = kmlToGeoJSON(doc).features.filter((f) => f.geometry);
      if (!feats.length) throw new Error("No placemarks with a shape were found in this file.");
      const built = feats.map((f, i) => makeRow(f, i));
      setRows(built);
      setKmlFields([...new Set(built.flatMap((r) => r.rawKeys))].slice(0, 40));
      setFileName(file.name);
      setShowAll(false);
      setFitToken((t) => t + 1);
    } catch (e) {
      setParseError(e.message);
      setRows([]);
      setFileName("");
      setKmlFields([]);
    }
  };

  const clearAll = () => {
    setRows([]);
    setFileName("");
    setKmlFields([]);
    setParseError("");
    setProgress({ done: 0, total: 0 });
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  /* ── row editing ── */
  const patchRow = (key, patch) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const setField = (key, field, value) =>
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, fields: { ...r.fields, [field]: value } } : r)));
  const removeRow = (key) => setRows((rs) => rs.filter((r) => r.key !== key));

  const selectableRows = evaluated.filter((e) => !e.errors.length && e.row.status !== "success");
  const allSelected = selectableRows.length > 0 && selectableRows.every((e) => e.row.include);
  const toggleAll = () => {
    const ok = new Set(selectableRows.map((e) => e.row.key));
    setRows((rs) => rs.map((r) => (ok.has(r.key) ? { ...r, include: !allSelected } : r)));
  };

  const zoomToRow = (row) => {
    if (!map || !row.geometry) return;
    map.fitBounds(L.geoJSON(row.geometry).getBounds(), { padding: [40, 40], maxZoom: 19 });
    mapSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  /* ── upload ── */
  const buildPayload = (row) => {
    const f = row.fields;
    return {
      farmer_name: f.farmer_name.trim(),
      area: Number(areaOf(row, areaSource).toFixed(4)),
      geometry: row.geometry,
      village: f.village || defaults.village || null,
      district: f.district || defaults.district || null,
      block: f.block || defaults.block || null,
      state: f.state || defaults.state || null,
      interviewer_name: f.interviewer_name || defaults.interviewer_name || null,
      model_no: f.model_no || defaults.model_no || null,
      project_code: f.project_code || defaults.project_code || null,
      submission_id: f.submission_id || `${batchId}-${row.n}`,
      submission_time: row.subTime || Date.now(),
    };
  };

  const uploadAll = async () => {
    const queue = evaluated
      .filter((e) => e.row.include && !e.errors.length && e.row.status !== "success")
      .map((e) => e.row);
    if (!queue.length) return;

    setUploading(true);
    setProgress({ done: 0, total: queue.length });

    await runPool(
      queue,
      async (row) => {
        patchRow(row.key, { status: "uploading", message: "" });
        try {
          const json = await createParcel(buildPayload(row));
          patchRow(row.key, { status: "success", savedId: json.data?.id ?? null, message: "" });
        } catch (e) {
          patchRow(row.key, { status: "failed", message: e.message });
        }
        setProgress((p) => ({ ...p, done: p.done + 1 }));
      },
      UPLOAD_CONCURRENCY
    );
    setUploading(false);
    await loadSaved();
    loadOptions();
  };

  /* ── popups for preview parcels read the latest row data ── */
  const onEachPreview = (feature, layer) => {
    layer.bindPopup(
      () => {
        const row = rowsRef.current.find((r) => r.key === feature.properties._key);
        if (!row) return "";
        const { defaults: d, batchId: bid, areaSource: src } = live.current;
        const ev = evaluate(row);
        const f = row.fields;
        const area = areaOf(row, src);
        const note = ev.errors.length ? `Problem: ${ev.errors.join("; ")}` : "Not saved yet – preview from KML";
        return popupHtml(
          f.farmer_name,
          [
            ["Row", row.n],
            ["Area (ha)", area ? area.toFixed(4) : null],
            ["Village", f.village || d.village],
            ["Block", f.block || d.block],
            ["District", f.district || d.district],
            ["State", f.state || d.state],
            ["Interviewer", f.interviewer_name || d.interviewer_name],
            ["Model no.", f.model_no || d.model_no],
            ["Project code", f.project_code || d.project_code],
            ["Submission ID", f.submission_id || `${bid}-${row.n}`],
            ["Submitted", row.subTime ? fmtTime(row.subTime) : "Now (on save)"],
          ],
          note
        );
      },
      { maxWidth: 320 }
    );
  };

  const onEachSaved = (feature, layer) => layer.bindPopup(savedPopup(feature.properties), { maxWidth: 320 });

  const visible = showAll ? evaluated : evaluated.slice(0, ROW_CAP);
  const setDefault = (k) => (e) => setDefaults((d) => ({ ...d, [k]: e.target.value }));

  /* ───────────────────────────── render ───────────────────────────── */
  return (
    <div className="epdb">
      <style>{CSS}</style>

      <header className="epdb-head">
        <h1>Eligible land parcels</h1>
        <p>Upload a KML file, check each parcel, save the good ones, then see them on the map.</p>
      </header>

      {/* ───── Step 1 ───── */}
      <section className="epdb-sec">
        <h2>
          <span className="epdb-step">1</span>Upload KML
        </h2>

        <label
          className={`epdb-drop ${dragOver ? "is-over" : ""}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            handleFile(e.dataTransfer.files?.[0]);
          }}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept=".kml"
            onChange={(e) => handleFile(e.target.files?.[0])}
          />
          <strong>{fileName || "Drop a .kml file here, or click to choose one"}</strong>
          <span>
            {fileName
              ? `${rows.length} parcel${rows.length === 1 ? "" : "s"} found`
              : "Each placemark becomes one parcel. Farmer name, village, district, block, state, area… are read from the KML fields."}
          </span>
        </label>
        {parseError && <p className="epdb-alert is-err">{parseError}</p>}
        {kmlFields.length > 0 && <p className="epdb-hint epdb-found">Fields found in this KML: {kmlFields.join(", ")}</p>}

        <details className="epdb-defaults" open={!rows.length}>
          <summary>Values to use when the KML does not have them</summary>
          <div className="epdb-grid">
            {[
              ["state", "State"],
              ["district", "District"],
              ["block", "Block"],
              ["village", "Village"],
              ["interviewer_name", "Interviewer name"],
              ["model_no", "Model no."],
              ["project_code", "Project code"],
            ].map(([k, label]) => (
              <label key={k}>
                {label}
                <input value={defaults[k]} onChange={setDefault(k)} />
              </label>
            ))}
            <label>
              Batch ID (parcels become ID-1, ID-2…)
              <input value={batchId} onChange={(e) => setBatchId(e.target.value)} />
            </label>
            <label>
              Area to save
              <select value={areaSource} onChange={(e) => setAreaSource(e.target.value)}>
                <option value="kml">Use KML area if present, else calculate</option>
                <option value="calc">Always calculate from the shape</option>
              </select>
            </label>
          </div>
        </details>
      </section>

      {/* ───── Step 2 ───── */}
      <section className="epdb-sec">
        <h2>
          <span className="epdb-step">2</span>Check parcels
        </h2>

        {!rows.length ? (
          <p className="epdb-empty">Upload a KML file in step 1 and the parcels will be listed here for checking.</p>
        ) : (
          <>
            <div className="epdb-sumrow">
              <span className="epdb-chip">{summary.total} parcels</span>
              <span className="epdb-chip is-ok">{summary.ready} ready to save</span>
              {summary.warn > 0 && <span className="epdb-chip is-warn">{summary.warn} with warnings</span>}
              {summary.err > 0 && <span className="epdb-chip is-err">{summary.err} with problems (skipped)</span>}
              {summary.saved > 0 && <span className="epdb-chip is-done">{summary.saved} saved</span>}
              {summary.failed > 0 && <span className="epdb-chip is-err">{summary.failed} failed</span>}
            </div>
            <div className="epdb-sumrow">
              <span className="epdb-hint">Read from KML:</span>
              {coverage.map((c) => (
                <span key={c.label} className={`epdb-chip ${c.n === rows.length ? "is-ok" : c.n ? "is-warn" : ""}`}>
                  {c.label} {c.n}/{rows.length}
                </span>
              ))}
            </div>

            <div className="epdb-tablewrap">
              <table>
                <thead>
                  <tr>
                    <th>
                      <input
                        type="checkbox"
                        checked={allSelected}
                        onChange={toggleAll}
                        aria-label="Select all valid parcels"
                      />
                    </th>
                    <th>#</th>
                    {FIELD_COLS.map(([k, label]) => (
                      <th key={k}>{label}</th>
                    ))}
                    <th>Submitted</th>
                    <th className="num">Area (ha)</th>
                    <th>Result</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {visible.map(({ row, errors, warnings }) => {
                    const locked = row.status === "success" || row.status === "uploading";
                    return (
                      <tr key={row.key} className={errors.length ? "is-bad" : ""}>
                        <td>
                          <input
                            type="checkbox"
                            checked={row.include && !errors.length}
                            disabled={!!errors.length || locked}
                            onChange={(e) => patchRow(row.key, { include: e.target.checked })}
                            aria-label={`Include row ${row.n}`}
                          />
                        </td>
                        <td>{row.n}</td>
                        {FIELD_COLS.map(([k]) => (
                          <td key={k}>
                            <input
                              className="epdb-cell"
                              value={row.fields[k]}
                              disabled={locked}
                              placeholder={
                                k === "farmer_name" ? "Required" : k === "submission_id" ? `${batchId}-${row.n}` : defaults[k] || "—"
                              }
                              onChange={(e) => setField(row.key, k, e.target.value)}
                            />
                          </td>
                        ))}
                        <td className="epdb-time">{row.subTime ? fmtTime(row.subTime) : "Now"}</td>
                        <td className="num">
                          {areaOf(row, areaSource) ? areaOf(row, areaSource).toFixed(4) : "—"}
                          <small className="epdb-src">{areaFromKml(row, areaSource) ? "from KML" : "calculated"}</small>
                        </td>
                        <td className="epdb-result">
                          {row.status === "success" && <span className="epdb-tag is-done">Saved (ID {row.savedId})</span>}
                          {row.status === "uploading" && <span className="epdb-tag">Saving…</span>}
                          {row.status === "failed" && <span className="epdb-tag is-err">Failed: {row.message}</span>}
                          {row.status === "pending" && (
                            <>
                              {errors.map((m) => (
                                <span key={m} className="epdb-tag is-err">
                                  {m}
                                </span>
                              ))}
                              {warnings.map((m) => (
                                <span key={m} className="epdb-tag is-warn">
                                  {m}
                                </span>
                              ))}
                              {!errors.length && !warnings.length && <span className="epdb-tag is-ok">Looks good</span>}
                            </>
                          )}
                        </td>
                        <td className="epdb-actions">
                          <button type="button" className="epdb-link" disabled={!row.geometry} onClick={() => zoomToRow(row)}>
                            Show on map
                          </button>
                          <button type="button" className="epdb-link" disabled={locked} onClick={() => removeRow(row.key)}>
                            Remove
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {rows.length > ROW_CAP && (
              <button type="button" className="epdb-link" onClick={() => setShowAll((v) => !v)}>
                {showAll ? `Show first ${ROW_CAP} only` : `Show all ${rows.length} rows`}
              </button>
            )}

            {uploading && (
              <div className="epdb-progress" role="progressbar" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done}>
                <div style={{ width: `${(progress.done / Math.max(progress.total, 1)) * 100}%` }} />
                <span>
                  Saving {progress.done} of {progress.total}
                </span>
              </div>
            )}

            <div className="epdb-bar">
              <button type="button" className="epdb-btn is-primary" disabled={uploading || summary.ready === 0} onClick={uploadAll}>
                {uploading ? "Saving…" : summary.failed > 0 && summary.ready > 0 ? `Retry ${summary.ready} parcels` : `Save ${summary.ready} parcels`}
              </button>
              <button type="button" className="epdb-btn" disabled={uploading} onClick={clearAll}>
                {summary.saved > 0 && summary.ready === 0 ? "Upload another file" : "Clear"}
              </button>
              <span className="epdb-hint">Parcels with problems are skipped. Area is calculated from the shape, in hectares.</span>
            </div>
          </>
        )}
      </section>

      {/* ───── Step 3 ───── */}
      <section className="epdb-sec" ref={mapSectionRef}>
        <h2>
          <span className="epdb-step">3</span>See parcels on the map
        </h2>

        <div className="epdb-filters" role="group" aria-label="Filter saved parcels">
          {FILTERS.map(([k, label]) => {
            const opts = [...new Set([...(filterOptions[k] || []), ...(filters[k] ? [filters[k]] : [])])];
            return (
              <label key={k}>
                {label}
                <select value={filters[k]} onChange={setFilter(k)}>
                  <option value="">All</option>
                  {opts.map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                </select>
              </label>
            );
          })}
          <button type="button" className="epdb-btn" disabled={!activeFilterCount} onClick={clearFilters}>
            {activeFilterCount ? `Clear filters (${activeFilterCount})` : "Clear filters"}
          </button>
        </div>
        {optionsError && <p className="epdb-alert is-warn">{optionsError}</p>}

        <div className="epdb-bar is-tight">
          <label className="epdb-check">
            <input type="checkbox" checked={showSaved} onChange={(e) => setShowSaved(e.target.checked)} />
            <i className="sw is-saved" />
            Saved parcels ({saved.rows.length}
            {saved.total > saved.rows.length ? ` of ${saved.total}` : ""})
          </label>
          <label className="epdb-check">
            <input type="checkbox" checked={showPreview} onChange={(e) => setShowPreview(e.target.checked)} />
            <i className="sw is-prev" />
            KML preview ({previewFC.features.length})
          </label>
          <button
            type="button"
            className="epdb-btn"
            disabled={saved.loading}
            onClick={() => {
              loadSaved();
              loadOptions();
            }}
          >
            {saved.loading ? "Loading…" : "Refresh saved"}
          </button>
          <button type="button" className="epdb-btn" onClick={() => fitTo(savedFC.features.length ? savedFC : previewFC)}>
            Zoom to all
          </button>
        </div>
        {saved.error && <p className="epdb-alert is-err">Could not load saved parcels: {saved.error}</p>}
        {!saved.loading && !saved.error && saved.rows.length === 0 && activeFilterCount > 0 && (
          <p className="epdb-alert is-warn">No saved parcels match these filters.</p>
        )}
        {saved.total > saved.rows.length && (
          <p className="epdb-alert is-warn">
            Showing the latest {saved.rows.length} of {saved.total} saved parcels.
          </p>
        )}

        <div className="epdb-map">
          <MapContainer ref={setMap} center={[22.5, 79]} zoom={5} scrollWheelZoom style={{ height: "100%", width: "100%" }}>
            <LayersControl position="topright">
              <LayersControl.BaseLayer checked name="Satellite">
                <TileLayer
                  attribution="Tiles © Esri"
                  url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
                  maxZoom={19}
                />
              </LayersControl.BaseLayer>
              <LayersControl.BaseLayer name="Street">
                <TileLayer
                  attribution="© OpenStreetMap contributors"
                  url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
                  maxZoom={19}
                />
              </LayersControl.BaseLayer>
            </LayersControl>

            {showSaved && savedFC.features.length > 0 && (
              <GeoJSON
                key={`s-${saved.version}`}
                data={savedFC}
                style={() => SAVED_STYLE}
                pointToLayer={savedPoint}
                onEachFeature={onEachSaved}
              />
            )}
            {showPreview && previewFC.features.length > 0 && (
              <GeoJSON key={previewKey} data={previewFC} style={previewStyle} onEachFeature={onEachPreview} />
            )}
          </MapContainer>
        </div>

        <p className="epdb-legend">
          <i className="sw is-saved" /> Saved
          <i className="sw is-prev" /> Ready in KML
          <i className="sw is-warn" /> Has warning
          <i className="sw is-err" /> Has problem
          <i className="sw is-off" /> Not selected
          <span>Click any parcel to see its details.</span>
        </p>
      </section>
    </div>
  );
}

/* ───────────────────────────── styles ───────────────────────────── */
const CSS = `
@import url('https://fonts.googleapis.com/css2?family=Figtree:wght@400;500;600;700&display=swap');
.epdb{--ink:#15231c;--muted:#5b6b62;--line:#d5ded8;--bg:#f2f5f3;--panel:#fff;--leaf:#1f6b45;--leaf-soft:#e3f1e9;
  --amber:#8a5200;--amber-soft:#fff1d6;--red:#a8261d;--red-soft:#fde7e4;--orange:#c96a12;
  font-family:'Figtree',system-ui,sans-serif;color:var(--ink);background:var(--bg);padding:24px;min-height:100vh;box-sizing:border-box}
.epdb *{box-sizing:border-box}
.epdb-head{max-width:1280px;margin:0 auto 20px}
.epdb-head h1{font-size:28px;line-height:1.15;margin:0 0 6px;font-weight:700;letter-spacing:-.01em}
.epdb-head p{margin:0;color:var(--muted);font-size:15px}
.epdb-sec{max-width:1280px;margin:0 auto 20px;background:var(--panel);border:1px solid var(--line);border-left:4px solid var(--leaf);border-radius:6px;padding:20px 22px}
.epdb-sec h2{display:flex;align-items:center;gap:10px;margin:0 0 14px;font-size:18px;font-weight:650}
.epdb-step{display:inline-grid;place-items:center;width:26px;height:26px;border-radius:50%;background:var(--leaf);color:#fff;font-size:13px;font-weight:700}
.epdb-drop{display:flex;flex-direction:column;gap:4px;align-items:center;justify-content:center;text-align:center;padding:26px 16px;border:2px dashed var(--line);border-radius:6px;cursor:pointer;background:#fafcfb;transition:border-color .15s,background .15s}
.epdb-drop:hover,.epdb-drop.is-over,.epdb-drop:focus-within{border-color:var(--leaf);background:var(--leaf-soft)}
.epdb-drop input{position:absolute;opacity:0;width:1px;height:1px}
.epdb-drop span{color:var(--muted);font-size:14px}
.epdb-defaults{margin-top:14px}
.epdb-defaults summary{cursor:pointer;font-weight:600;font-size:14px;color:var(--leaf)}
.epdb-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;margin-top:12px}
.epdb-grid label{display:flex;flex-direction:column;gap:4px;font-size:13px;color:var(--muted)}
.epdb input[type=text],.epdb-grid input,.epdb-grid select,.epdb-filters select,.epdb-cell{font:inherit;color:var(--ink);padding:7px 9px;border:1px solid var(--line);border-radius:4px;background:#fff;width:100%}
.epdb-cell{padding:5px 7px;font-size:14px;min-width:130px}
.epdb input:focus-visible,.epdb button:focus-visible,.epdb summary:focus-visible{outline:2px solid var(--leaf);outline-offset:2px}
.epdb-cell:disabled{background:#f4f6f5;color:var(--muted)}
.epdb-empty{margin:0;color:var(--muted)}
.epdb-sumrow{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px}
.epdb-chip{padding:4px 10px;border-radius:99px;background:#eef2ef;font-size:13px;font-weight:600}
.epdb-chip.is-ok{background:var(--leaf-soft);color:var(--leaf)}
.epdb-chip.is-warn{background:var(--amber-soft);color:var(--amber)}
.epdb-chip.is-err{background:var(--red-soft);color:var(--red)}
.epdb-chip.is-done{background:var(--leaf);color:#fff}
.epdb-tablewrap{overflow:auto;max-height:460px;border:1px solid var(--line);border-radius:6px}
.epdb table{border-collapse:collapse;width:100%;font-size:14px}
.epdb th{position:sticky;top:0;background:#f6f8f7;text-align:left;font-weight:600;padding:9px 10px;border-bottom:1px solid var(--line);white-space:nowrap;z-index:1}
.epdb td{padding:6px 10px;border-bottom:1px solid #eaf0ec;vertical-align:top}
.epdb tr.is-bad td{background:#fffafa}
.epdb .num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.epdb-result{min-width:220px}
.epdb-tag{display:inline-block;margin:0 6px 4px 0;padding:2px 8px;border-radius:4px;background:#eef2ef;font-size:12.5px;font-weight:500}
.epdb-tag.is-ok{background:var(--leaf-soft);color:var(--leaf)}
.epdb-tag.is-warn{background:var(--amber-soft);color:var(--amber)}
.epdb-tag.is-err{background:var(--red-soft);color:var(--red)}
.epdb-tag.is-done{background:var(--leaf);color:#fff}
.epdb-actions{white-space:nowrap}
.epdb-link{background:none;border:0;padding:4px 6px;font:inherit;font-size:13px;font-weight:600;color:var(--leaf);cursor:pointer;text-decoration:underline;text-underline-offset:2px}
.epdb-link:disabled{color:#9aa7a0;cursor:not-allowed;text-decoration:none}
.epdb-bar{display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin-top:14px}
.epdb-bar.is-tight{margin-top:0;margin-bottom:12px;gap:16px}
.epdb-btn{font:inherit;font-weight:600;font-size:14px;padding:9px 16px;border-radius:5px;border:1px solid var(--line);background:#fff;color:var(--ink);cursor:pointer}
.epdb-btn:hover:not(:disabled){border-color:var(--leaf)}
.epdb-btn.is-primary{background:var(--leaf);border-color:var(--leaf);color:#fff}
.epdb-btn.is-primary:hover:not(:disabled){background:#185a3a}
.epdb-btn:disabled{opacity:.5;cursor:not-allowed}
.epdb-filters{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;align-items:end;margin-bottom:14px}
.epdb-filters label{display:flex;flex-direction:column;gap:4px;font-size:13px;color:var(--muted)}
.epdb-hint{font-size:13px;color:var(--muted)}
.epdb-found{margin:10px 0 0;word-break:break-word}
.epdb-src{display:block;font-size:11px;color:var(--muted);font-weight:500}
.epdb-time{white-space:nowrap;font-size:13px;color:var(--muted)}
.epdb-alert{margin:10px 0 0;padding:9px 12px;border-radius:5px;font-size:14px}
.epdb-alert.is-err{background:var(--red-soft);color:var(--red)}
.epdb-alert.is-warn{background:var(--amber-soft);color:var(--amber)}
.epdb-progress{position:relative;margin-top:14px;height:26px;border-radius:5px;background:#eaf0ec;overflow:hidden}
.epdb-progress div{height:100%;background:var(--leaf-soft);border-right:3px solid var(--leaf);transition:width .2s}
.epdb-progress span{position:absolute;inset:0;display:grid;place-items:center;font-size:13px;font-weight:600}
.epdb-check{display:inline-flex;align-items:center;gap:8px;font-size:14px;font-weight:500;cursor:pointer}
.epdb-map{height:600px;border:1px solid var(--line);border-radius:6px;overflow:hidden}
.epdb-legend{display:flex;flex-wrap:wrap;align-items:center;gap:6px 14px;margin:10px 0 0;font-size:13px;color:var(--muted)}
.epdb-legend span{margin-left:auto}
.epdb .sw{display:inline-block;width:14px;height:14px;border-radius:3px;margin-right:4px;border:2px solid;vertical-align:-2px}
.epdb .sw.is-saved{background:#18a05855;border-color:#18a058}
.epdb .sw.is-prev{background:#ff8a1f55;border-color:#ff8a1f;border-style:dashed}
.epdb .sw.is-warn{background:#e5b80055;border-color:#e5b800;border-style:dashed}
.epdb .sw.is-err{background:#e5392b55;border-color:#e5392b;border-style:dashed}
.epdb .sw.is-off{background:#8a969022;border-color:#8a9690;border-style:dotted}
.epdb-pop{font-family:'Figtree',system-ui,sans-serif;font-size:13px;min-width:220px}
.epdb-pop strong{font-size:15px;display:block;margin-bottom:4px}
.epdb-pop p{margin:0 0 6px;color:#8a5200}
.epdb-pop dl{display:grid;grid-template-columns:auto 1fr;gap:3px 12px;margin:0}
.epdb-pop dt{color:#5b6b62}
.epdb-pop dd{margin:0;font-weight:600;word-break:break-word}
@media (max-width:640px){.epdb{padding:12px}.epdb-sec{padding:16px}.epdb-map{height:460px}.epdb-legend span{margin-left:0}}
`;