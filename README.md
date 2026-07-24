# Flock Portal Proxy

> A production-ready **Node.js / Express** REST API that acts as a clean, resilient proxy over the legacy **Urja Meter Ops** energy management portal (`https://urja-ops.flockenergy.tech`).
>
> **Interactive API docs:** [`http://localhost:3000/docs`](http://localhost:3000/docs)  
> **Protocol notes:** [`PROTOCOL.md`](./PROTOCOL.md)  
> **Engineering reflection:** [`REFLECTION.md`](./REFLECTION.md)

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-brightgreen)](https://nodejs.org)
[![Express](https://img.shields.io/badge/Express-4.x-blue)](https://expressjs.com)
[![MongoDB](https://img.shields.io/badge/MongoDB-Mongoose%208-green)](https://mongoosejs.com)
[![OpenAPI](https://img.shields.io/badge/OpenAPI-3.0.3-orange)](./openapi.json)

---

## Table of Contents

1. [Architecture](#architecture)
2. [Quickstart — Docker Compose](#quickstart--docker-compose)
3. [Quickstart — Local (No Docker)](#quickstart--local-no-docker)
4. [Environment Variables](#environment-variables)
5. [API Reference](#api-reference)
6. [Sample curl Commands](#sample-curl-commands)
7. [Project Structure](#project-structure)
8. [Mongoose Schema](#mongoose-schema)
9. [Caching Strategy](#caching-strategy)
10. [Resilience Features](#resilience-features)

---

## Architecture

```
┌──────────────────────────────────────────────────────────────────────────┐
│                        CLIENT  (curl / frontend)                          │
└─────────────────────────────┬────────────────────────────────────────────┘
                              │ HTTP / JSON
                              ▼
┌──────────────────────────────────────────────────────────────────────────┐
│                    EXPRESS  (Port 3000)                                    │
│                                                                            │
│  ┌──────────────┐   ┌─────────────────┐   ┌───────────────────────────┐  │
│  │ routes/      │──▶│  controllers/   │──▶│  services/                │  │
│  │ auth.js      │   │  authCtrl       │   │  authService              │  │
│  │ meters.js    │   │  meterCtrl      │   │  meterService             │  │
│  └──────────────┘   └─────────────────┘   │  cacheService             │  │
│                                            └───────┬───────────────────┘  │
│  ┌──────────────┐                                  │                       │
│  │ config/      │   ┌───────────────────────────┐  │  cache MISS/STALE     │
│  │ env.js       │   │  models/                  │◀─┘                       │
│  │ (envalid)    │   │  Meter.js (Mongoose)       │  cache HIT ──────────▶  │
│  └──────────────┘   │  • 2dsphere index          │                         │
│                      │  • hierarchy compound idx  │                         │
│                      │  • cachedAt TTL field       │                         │
│                      └───────────────────────────┘                         │
│                                                                            │
│  ┌─────────────────────────────────────────────────────────────────────┐  │
│  │  client/portalClient.js                                              │  │
│  │  • axios + tough-cookie CookieJar (persistent session)              │  │
│  │  • axios-retry (3× exponential backoff, skip 401/403)               │  │
│  └──────────────────────────────┬──────────────────────────────────────┘  │
└─────────────────────────────────┼──────────────────────────────────────────┘
                                  │ HTTPS + Cookie
                                  ▼
                   ┌────────────────────────────┐
                   │   Urja Meter Ops Portal     │
                   │   urja-ops.flockenergy.tech │
                   └────────────────────────────┘
```

### Data Flow

| Scenario | Path |
|---|---|
| **Cache HIT** (fresh within TTL) | Client → Route → Controller → Service → cacheService → **MongoDB** → Response |
| **Cache MISS / STALE** | … → cacheService → authService.withSession → portalClient → **Portal** → upsert MongoDB → Response |
| **Session expired** | portalClient detects 401 or HTML-redirect → authService re-auths → retry (≤3×) |
| **MongoDB down** | cacheService catches DB error → falls through to portal transparently |
| **Portal transient error** | axios-retry fires up to 3× with exponential backoff before surfacing 503 |

---

## Quickstart — Docker Compose

**Prerequisites:** Docker Desktop (or Docker Engine + Compose plugin)

```bash
# 1. Clone and enter the project
cd flock

# 2. Create your local .env from the example
copy .env.example .env       # Windows
# cp .env.example .env       # macOS / Linux

# 3. Spin up MongoDB + proxy in one command
docker compose up --build

# 4. Verify
curl http://localhost:3000/health

# Open Swagger UI
start http://localhost:3000/docs   # Windows
# open http://localhost:3000/docs  # macOS
```

To run in the background:
```bash
docker compose up -d --build

# Tail logs
docker compose logs -f proxy

# Stop everything
docker compose down
```

---

## Quickstart — Local (No Docker)

**Prerequisites:** Node.js ≥ 18, MongoDB ≥ 6 on `localhost:27017`

```bash
# 1. Install dependencies
npm install

# 2. Configure environment
copy .env.example .env   # then edit PORTAL_URL / PORTAL_USER / PORTAL_PASS if needed

# 3. Start with hot-reload
npm run dev

# Or production mode
npm start
```

**Expected startup output:**
```
🚀 Flock Portal Proxy listening on http://localhost:3000
   Portal  : https://urja-ops.flockenergy.tech
   Docs    : http://localhost:3000/docs
   Env     : development
[db] MongoDB connected → mongodb://***:***@localhost:27017/flock_portal
✅ Initial portal session established
```

---

## Environment Variables

All variables are **validated at startup** by `envalid`. A missing required variable causes an immediate, readable error before the server binds to any port.

| Variable | Default | Required | Description |
|---|---|---|---|
| `PORT` | `3000` | No | Express listen port |
| `NODE_ENV` | `development` | No | `development` or `production` |
| `MONGO_URI` | `mongodb://localhost:27017/flock_portal` | No | Mongoose connection string |
| `PORTAL_URL` | — | **Yes** | Base URL of the Urja-Ops portal |
| `PORTAL_USER` | — | **Yes** | Portal login username / email |
| `PORTAL_PASS` | — | **Yes** | Portal login password |
| `SESSION_RETRY_LIMIT` | `3` | No | Max re-auth attempts before 503 |
| `PORTAL_TIMEOUT_MS` | `10000` | No | Per-request timeout to portal (ms) |
| `CACHE_TTL_SECONDS` | `900` | No | Cache freshness window (default 15 min) |
| `LOG_LEVEL` | `info` | No | `debug`, `info`, `warn`, `error` |

> **Security:** `.env` is listed in `.gitignore` and must never be committed.

---

## API Reference

Full interactive documentation is available at **[`GET /docs`](http://localhost:3000/docs)** (Swagger UI) and the raw spec at **[`GET /openapi.json`](http://localhost:3000/openapi.json)**.

### Response Envelope

Every endpoint — success or error — returns the same shape:

```json
{
  "success": true,
  "data": { ... },
  "meta": { "timestamp": "2026-07-23T16:00:00.000Z", "requestId": "uuid-v4" }
}
```

### Error Codes

| Code | HTTP | Meaning |
|---|---|---|
| `AUTH_FAILED` | 401 | Portal credentials rejected |
| `SESSION_EXPIRED` | 401 | Portal session timed out |
| `SESSION_REFRESH_EXHAUSTED` | 503 | Re-auth retries exhausted |
| `NOT_FOUND` | 404 | Meter or route not found |
| `VALIDATION_ERROR` | 400 | Bad request parameter |
| `PORTAL_UNAVAILABLE` | 502 | Portal unreachable |

### Endpoints

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | Server + DB + session status |
| `GET` | `/docs` | Interactive Swagger UI |
| `GET` | `/openapi.json` | Raw OpenAPI 3.0.3 spec |
| `POST` | `/api/auth/login` | Trigger fresh portal login |
| `POST` | `/api/auth/logout` | Clear portal session |
| `GET` | `/api/auth/status` | Current session state |
| `GET` | `/api/meters` | List meters (cache-aside) |
| `GET` | `/api/meters/search` | Geo + attribute search on cache |
| `GET` | `/api/meters/:id` | Single meter (cache-aside) |
| `GET` | `/api/meters/:id/readings` | Live readings from portal |
| `GET` | `/api/meters/cache/stats` | Hit/miss statistics |
| `POST` | `/api/meters/cache/invalidate` | Force-expire one meter |
| `POST` | `/api/meters/cache/invalidate-all` | Force-expire entire cache |

---

## Sample curl Commands

```bash
BASE=http://localhost:3000

# ── Health & docs ─────────────────────────────────────────────────────────
curl $BASE/health
# Open /docs in browser for Swagger UI

# ── Auth ──────────────────────────────────────────────────────────────────
curl -X POST $BASE/api/auth/login
curl       $BASE/api/auth/status
curl -X POST $BASE/api/auth/logout

# ── List meters ───────────────────────────────────────────────────────────
curl "$BASE/api/meters?status=ACTIVE&page=1&limit=20"

# ── Single meter ──────────────────────────────────────────────────────────
curl "$BASE/api/meters/MTR-001"

# ── Readings ──────────────────────────────────────────────────────────────
curl "$BASE/api/meters/MTR-001/readings?limit=50"
curl "$BASE/api/meters/MTR-001/readings?from=2026-06-01&to=2026-07-01"

# ── Attribute search ──────────────────────────────────────────────────────
curl "$BASE/api/meters/search?status=ACTIVE&type=SMART&feederId=F-004"
curl "$BASE/api/meters/search?substationId=SS-12&page=2&limit=25"

# ── Proximity search (2 km radius) ───────────────────────────────────────
curl "$BASE/api/meters/search?lng=72.8777&lat=19.0760&maxDistanceKm=2"

# ── Bounding-box search ───────────────────────────────────────────────────
curl "$BASE/api/meters/search?minLng=72.80&minLat=19.00&maxLng=72.95&maxLat=19.15"

# ── Cache admin ───────────────────────────────────────────────────────────
curl $BASE/api/meters/cache/stats

curl -X POST $BASE/api/meters/cache/invalidate \
  -H "Content-Type: application/json" \
  -d '{"meterId":"MTR-001"}'

curl -X POST $BASE/api/meters/cache/invalidate-all
```

---

## Project Structure

```
flock/
├── src/
│   ├── config/
│   │   └── env.js                  # envalid environment validation (single source of truth)
│   ├── client/
│   │   └── portalClient.js         # axios + tough-cookie + axios-retry
│   ├── controllers/
│   │   ├── authController.js       # login / logout / status handlers
│   │   └── meterController.js      # list / search / detail / readings / cache handlers
│   ├── db/
│   │   └── connection.js           # Mongoose connect / disconnect / getStatus
│   ├── middleware/
│   │   ├── errorHandler.js         # Centralised 4-arg error handler + 404 handler
│   │   └── responseFormatter.js    # Injects res.success() + requestId
│   ├── models/
│   │   └── Meter.js                # Mongoose schema with geo, hierarchy, specs, cache meta
│   ├── routes/
│   │   ├── auth.js                 # Thin routing → authController
│   │   └── meters.js               # Thin routing → meterController
│   ├── services/
│   │   ├── authService.js          # Login, withSession(), session refresh
│   │   ├── cacheService.js         # Cache-aside: reads, writes, invalidation, stats
│   │   └── meterService.js         # Normalisation + portal fetch + MongoDB search
│   ├── utils/
│   │   └── logger.js               # Winston (colourised dev / JSON prod)
│   └── index.js                    # Express setup, Swagger UI, graceful shutdown
├── openapi.json                    # OpenAPI 3.0.3 spec
├── Dockerfile                      # Multi-stage alpine build
├── docker-compose.yml              # MongoDB + proxy services
├── .env                            # Runtime config (gitignored)
├── .env.example                    # Template — copy this
├── .gitignore
├── PROTOCOL.md                     # Portal reverse-engineering notes
├── REFLECTION.md                   # Engineering reflection
└── package.json
```

---

## Mongoose Schema

```
Meter {
  meterId        String  (unique index)      portal's own PK — not Mongo _id
  name, serialNumber, type, status

  location (GeoJSON Point — 2dsphere index, sparse)
    { type: "Point", coordinates: [lng, lat], address }

  hierarchy (compound sparse index — left-prefix queries)
    zoneId/Name · divisionId/Name · substationId/Name
    feederId/Name · dtcId/Name · siteId/Name

  specs
    capacity, unit, ctRatio, phase (SINGLE|THREE)
    manufacturer, model, firmwareVersion
    installedAt, warrantyExpiry

  consumptionHistory (capped at 24 months via $push/$slice)
    [{ period:"YYYY-MM", startDate, endDate,
       consumption, unit, peakDemand, averageDailyConsumption }]

  cachedAt      Date   (index)   last successful portal sync
  cacheSource   Enum   PORTAL | MANUAL | IMPORT
  cacheVersion  Number           increments on every portal upsert
  isStale       Virtual Boolean  computed: cachedAt vs CACHE_TTL_SECONDS

  createdAt, updatedAt  (Mongoose timestamps)
}
```

---

## Caching Strategy

**Pattern:** Cache-Aside (Lazy Read) + Write-Through

```
Request
  │
  └─ Meter in MongoDB?
       ├─ No  → Fetch portal → upsert MongoDB → return
       └─ Yes → cachedAt within TTL?
                  ├─ Yes → return cached doc  (fast path)
                  └─ No  → Fetch portal → upsert MongoDB → return
```

- **Soft TTL** — stale docs refresh in-place; nothing auto-deletes.
- **MongoDB outage** — cacheService catches errors and falls through to portal.
- **Invalidation** — `POST /api/meters/cache/invalidate` sets `cachedAt = null`.
- **Metrics** — `GET /api/meters/cache/stats` returns hits, misses, staleHits, writes, hitRate.

---

## Resilience Features

| Feature | Implementation |
|---|---|
| Session auto-refresh | `authService.withSession()` re-auths and retries on 401/HTML-redirect |
| Thundering-herd prevention | Login Promise deduplication — one HTTP login per expiry event |
| Transient retry | `axios-retry`: 3× exponential backoff on ECONNRESET / 502 / 503 / 504 |
| MongoDB fallback | Cache errors fall through to portal; service never crashes |
| Startup validation | `envalid` fails fast if required env vars are missing |
| Graceful shutdown | SIGTERM/SIGINT → portal logout → MongoDB disconnect → server.close() |
