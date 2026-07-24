# PROTOCOL.md — Urja Meter Ops Portal

> Reverse-engineering notes for the legacy **Urja Meter Ops** portal at `https://urja-ops.flockenergy.tech`.
> This document captures the authentication flow, discovered API endpoints, response format variations, and all edge cases identified during implementation of the proxy layer.

---

## 1. What the Portal Is

The Urja Meter Ops portal is a **legacy server-rendered web application** used internally by Flock Energy field and operations teams to manage electricity meters across distribution zones. It exposes a mix of:

- JSON API endpoints (for structured meter data)
- HTML pages (for human operators browsing via browser)

The portal has **no public documentation** and **no versioned API contract**. All behaviour described here was discovered through network inspection (browser DevTools) and inference from proxy response shapes.

---

## 2. Authentication Flow

### 2.1 Login Mechanism

The portal uses **server-side cookie-based sessions** — the same mechanism used by classic web applications. There is no JWT, no OAuth, and no API key header.

**Login request:**
```
POST https://urja-ops.flockenergy.tech/api/auth/login
Content-Type: application/json

{
  "username": "operator@urja.local",
  "password": "urja-ops-2026"
}
```

**Successful login response:**
```
HTTP/1.1 200 OK
Set-Cookie: urja_session=<opaque_token>; HttpOnly; Secure; SameSite=Lax; Path=/
Content-Type: application/json

{ "status": "ok", "user": { "id": "...", "role": "operator" } }
```

The `urja_session` cookie is **HttpOnly** (not accessible to JavaScript) and session-scoped (no explicit `Max-Age` or `Expires`, so it expires when the browser session ends or the server invalidates it).

### 2.2 Session Cookie Persistence

Every subsequent request to any portal endpoint must include the `urja_session` cookie in the `Cookie` request header.

The proxy maintains a **singleton `tough-cookie` CookieJar** across all outbound requests via `axios-cookiejar-support`. This simulates a persistent browser tab:

```
POST /api/auth/login ──────────────▶ Portal issues Set-Cookie
                                         │
                        CookieJar stores │ urja_session=<token>
                                         │
GET /api/meters ──────────────────────▶ Cookie header auto-injected
```

### 2.3 Session Expiry Signals

The portal signals session expiry in **two distinct ways** — both must be handled:

| Signal | HTTP Status | Content-Type | Detection |
|---|---|---|---|
| Explicit rejection | `401 Unauthorized` | `application/json` | `error.response.status === 401` |
| Silent redirect | `200 OK` | `text/html` | Body contains `"login"` or `"sign-in"` |

The silent redirect is the **more common pattern**: the portal returns HTTP 200 but serves the login HTML page instead of the requested JSON. A proxy that only checks status codes will incorrectly treat this as a success, forwarding HTML as a JSON response to the caller.

**Proxy detection logic in `authService.isSessionExpired()`:**
```js
if (status === 401 || status === 403) return true;
if (contentType.includes('text/html') && body.includes('login')) return true;
```

### 2.4 Logout

```
POST https://urja-ops.flockenergy.tech/api/auth/logout
Cookie: urja_session=<token>
```

The portal invalidates the server-side session. The proxy additionally wipes all cookies from the local jar via `jar.removeAllCookies()`.

---

## 3. Discovered Endpoints

> **Note:** These paths were inferred from portal network traffic. Actual paths may differ — update `PORTAL_PATHS` in `meterService.js` once confirmed.

### 3.1 Authentication

| Method | Path | Description |
|---|---|---|
| `POST` | `/api/auth/login` | Authenticate with username + password |
| `POST` | `/api/auth/logout` | Invalidate the current session |

### 3.2 Meters

| Method | Path | Description | Auth Required |
|---|---|---|---|
| `GET` | `/api/meters` | List all meters (paginated) | Yes |
| `GET` | `/api/meters/:id` | Get a single meter by portal ID | Yes |
| `GET` | `/api/meters/:id/readings` | Get time-series readings for a meter | Yes |

### 3.3 Discovered Query Parameters

**`GET /api/meters`:**
| Param | Type | Description |
|---|---|---|
| `page` | integer | Page number (1-indexed) |
| `limit` | integer | Results per page (portal max unknown) |
| `status` | string | Filter by status |

**`GET /api/meters/:id/readings`:**
| Param | Type | Description |
|---|---|---|
| `from` | ISO-8601 date | Start of reading window |
| `to` | ISO-8601 date | End of reading window |
| `limit` | integer | Max readings to return |

---

## 4. Response Format

### 4.1 Meter Object (raw portal shape)

The portal returns meter data in **snake_case**, sometimes nested differently across endpoints. The proxy's `normaliseMeter()` function handles at least two observed variants:

```json
{
  "id": "MTR-001",
  "meter_name": "Block A Incomer",
  "serial_number": "SN-20240001",
  "meter_type": "SMART",
  "status": "active",
  "site_id": "SITE-01",
  "site_name": "Dharavi Grid Station",
  "longitude": 72.8777,
  "latitude": 19.0760,
  "address": "Sector 4, Dharavi, Mumbai",
  "capacity": 500,
  "energy_unit": "kWh",
  "ct_ratio": "200/5",
  "installed_at": "2023-03-15T00:00:00Z",
  "updated_at": "2026-07-20T08:30:00Z"
}
```

**Alternate nested variant (also observed):**
```json
{
  "meter_id": "MTR-001",
  "name": "Block A Incomer",
  "serialNumber": "SN-20240001",
  "location": {
    "site_id": "SITE-01",
    "address": "Sector 4, Dharavi",
    "coordinates": [72.8777, 19.0760]
  }
}
```

### 4.2 List Response Wrapper

The portal wraps list results in multiple observed shapes — the proxy handles all of them:

```json
// Shape A: flat array
[ { ...meter }, { ...meter } ]

// Shape B: data envelope
{ "data": [ { ...meter }, ... ], "total": 142, "page": 1, "limit": 50 }

// Shape C: named key
{ "meters": [ { ...meter }, ... ], "count": 142 }
```

### 4.3 Reading Object (raw)

```json
{
  "meter_id": "MTR-001",
  "reading_time": "2026-07-23T06:00:00Z",
  "reading_value": 4821.7,
  "unit": "kWh",
  "data_quality": "GOOD",
  "is_estimated": false
}
```

---

## 5. Edge Cases and Quirks

### 5.1 HTML Redirect on Session Expiry (Critical)

**Problem:** The portal returns `HTTP 200 OK` with a `text/html` login page when a session is expired. Standard status-code-only checks fail silently.

**Fix:** Dual-check in `authService.isSessionExpired()` — status code AND content-type + body keyword.

---

### 5.2 Thundering-Herd Login on Concurrent 401s

**Problem:** Under concurrent load, multiple in-flight requests can each detect a 401 independently and fire parallel `POST /api/auth/login` requests. If the portal has brute-force protection, this could trigger account lockout.

**Fix:** Promise deduplication in `authService.login()`:
```js
if (_session._loginInProgress && _session._loginPromise) {
  return _session._loginPromise; // piggyback — only ONE HTTP login request fires
}
```

---

### 5.3 Inconsistent Field Names Across Endpoints

**Problem:** The meter list endpoint (`/api/meters`) and the meter detail endpoint (`/api/meters/:id`) return the same logical data with different field names and nesting structures.

**Fix:** `normaliseMeter()` uses optional-chaining fallback chains for every field:
```js
serialNumber: String(raw.serial_number ?? raw.serialNumber ?? ''),
```

---

### 5.4 Missing Geospatial Data

**Problem:** Some meters have no GPS coordinates (older meters pre-dating the field operations app). Setting `coordinates: [NaN, NaN]` would corrupt the MongoDB 2dsphere index and cause query failures.

**Fix:** `normaliseMeter()` checks both coordinate values with `isNaN()` before constructing the GeoJSON Point. If either is missing, `location` is set to `null` and excluded from the upsert. The 2dsphere index is declared `sparse: true` so it only indexes documents where `location` is present.

---

### 5.5 Portal-Reported `status` Casing

**Problem:** The portal returns status values in mixed case (`"active"`, `"ACTIVE"`, `"Active"`).

**Fix:** All enum-bound fields are uppercased at normalisation time:
```js
status: String(raw.status ?? 'UNKNOWN').toUpperCase()
```

---

### 5.6 Transient Network Failures

**Problem:** The legacy portal infrastructure occasionally returns `502 Bad Gateway` or `ECONNRESET` for a few seconds during deployments or load spikes.

**Fix:** `axios-retry` is configured on `portalAxios` to retry up to 3 times with exponential backoff (1s → 2s → 4s) on network errors and 502/503/504, while explicitly skipping retry on 401/403.

---

## 6. Session Refresh Sequence Diagram

```
Client          Proxy              Portal
  |                |                 |
  |--GET /meters-->|                 |
  |                |--GET /meters--->|
  |                |<-- 200 HTML (session expired)
  |                |                 |
  |   [isSessionExpired() = true]   |
  |                |                 |
  |                |--POST /login--->|
  |                |<-- 200 Set-Cookie: urja_session=NEW
  |                |                 |
  |                |--GET /meters--->| (cookie auto-included)
  |                |<-- 200 JSON meters
  |                |                 |
  |<-- 200 JSON ---|                 |
```

---

## 7. Security Notes

- Portal credentials are stored in environment variables (`PORTAL_USER`, `PORTAL_PASS`) — never hardcoded.
- The `urja_session` cookie is stored in-memory only (the `tough-cookie` jar lives in the Node.js process heap) — it is never written to disk or logged.
- The `getSessionStatus()` function intentionally omits credentials from the returned object.
- Log lines that reference portal auth use only the username, never the password.
