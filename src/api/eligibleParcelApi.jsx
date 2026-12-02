// src/api/eligibleParcelApi.js
// All backend calls for /api/v1/eligible-land-parcels live here.
//
// Env:   VITE_API_URL=http://localhost:5000   (optional, this is the default)
// Auth:  JWT is read from localStorage key "token" (change TOKEN_KEY if yours differs)

const API_BASE = import.meta.env.VITE_API_URL || "https://datauploadingbackend-13977221722.asia-south2.run.app";
const BASE_URL = `${API_BASE}/api/v1/eligible-land-parcels`;
const TOKEN_KEY = "token";

/* ───────────────────────────── core ───────────────────────────── */
export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

const authHeaders = () => {
  const token = localStorage.getItem(TOKEN_KEY);
  return {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
};

async function request(path = "", { method = "GET", body, params } = {}) {
  let url = `${BASE_URL}${path}`;
  if (params) {
    const qs = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== "")
    ).toString();
    if (qs) url += `?${qs}`;
  }

  let res;
  try {
    res = await fetch(url, {
      method,
      headers: authHeaders(),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError("Cannot reach the server. Check your connection or the API URL.", 0);
  }

  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(json.message || `Request failed (HTTP ${res.status})`, res.status);
  return json;
}

/* ───────────────────────────── CRUD ───────────────────────────── */

// POST  /api/v1/eligible-land-parcels
// payload: { farmer_name, area, geometry (GeoJSON), village, district, block, state,
//            interviewer_name, model_no, project_code, submission_id, submission_time }
// created_by / updated_by are set by the backend from the JWT.
export const createParcel = (payload) => request("", { method: "POST", body: payload });

// GET   /api/v1/eligible-land-parcels?page=&limit=&village=&district=&block=&state=
//       &project_code=&farmer_name=&submission_id=&model_no=&is_active=&bbox=minLng,minLat,maxLng,maxLat
// returns { success, pagination: { page, limit, total, totalPages }, data: [...] }
export const getParcels = (params = {}) => request("", { params });

// GET   /api/v1/eligible-land-parcels/filter-options?state=&district=&block=&village=&project_code=
// returns { success, data: { state: [...], district: [...], block: [...], village: [...], project_code: [...] } }
// (each list is narrowed by the other selected filters)
export const getFilterOptions = (params = {}) => request("/filter-options", { params });

// GET   /api/v1/eligible-land-parcels/:id
export const getParcelById = (id) => request(`/${id}`);

// PUT   /api/v1/eligible-land-parcels/:id   (send only the fields you want to change)
export const updateParcel = (id, payload) => request(`/${id}`, { method: "PUT", body: payload });

// DELETE /api/v1/eligible-land-parcels/:id  (soft delete: is_active = false)
export const deleteParcel = (id) => request(`/${id}`, { method: "DELETE" });

/* ───────────────────────────── helpers ───────────────────────────── */

// Fetches every page one after another (100 per page) up to maxPages.
// returns { rows, total }
export async function getAllParcels({ maxPages = 20, limit = 100, ...filters } = {}) {
  const rows = [];
  let total = 0;
  for (let page = 1; page <= maxPages; page++) {
    const json = await getParcels({ ...filters, page, limit });
    rows.push(...json.data);
    total = json.pagination.total;
    if (page >= json.pagination.totalPages) break;
  }
  return { rows, total };
}

// Runs worker(item, index) for every item with at most `concurrency` running at once.
// The worker should catch its own errors (this never throws because of a single item).
export async function runPool(items, worker, concurrency = 4) {
  let cursor = 0;
  const lane = async () => {
    while (cursor < items.length) {
      const i = cursor++;
      await worker(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, lane));
}