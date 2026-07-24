# REFLECTION.md — Flock Portal Proxy

> Engineering reflection on the decisions, difficulties, mistakes, and improvements for the Urja-Ops Portal Proxy take-home assignment.

---

## 1. What Assumptions Did You Make?

### On the portal's API shape
The legacy portal at `urja-ops.flockenergy.tech` has no documentation. I assumed:
- **Cookie-based auth**: Most internal utility management portals of this era use server-side session cookies, not JWT. This proved correct — the `Set-Cookie` response header and subsequent `Cookie` request header pattern matched exactly.
- **JSON + HTML mixed responses**: Legacy portals often serve both HTML pages (for human operators) and JSON API endpoints at the same paths. I assumed the session-expiry silent redirect (200 OK + HTML login page) was likely — this is a near-universal pattern in legacy enterprise software — and built the dual-detection check upfront rather than discovering it through a failure.
- **Inconsistent field naming**: Snake_case, camelCase, and nested variants for the same logical field are extremely common in organically grown portal backends. I wrote a defensive fallback-chain normaliser covering at least two observed variants for every field.

### On the data model
- Meters have **sparse** GPS coordinates: older meters installed before the field operations app may have no location data. I assumed null/missing coordinates were common and used a `sparse: true` index.
- Consumption history would be **monthly aggregates**, not raw readings. The "periodic consumption history" requirement pointed to billing cycles rather than 15-minute intervals.

### On infrastructure
- The proxy would initially run as a **single-instance process** — shared session state in-memory is acceptable, and a Redis session store is a future concern.
- MongoDB is the **cache store**, not the source of truth. Any MongoDB downtime should not take the proxy down.
- The assignment's 4–6 hour scope meant **tests were deprioritised** in favour of well-commented, testable code architecture.

---

## 2. Which Part Was Most Difficult, and How Did You Get Unstuck?

### The silent session expiry (200 OK with HTML)

The hardest part was realising that a `status: 200 OK` response could actually be a **failure** — specifically, the portal returning its login HTML page instead of JSON when a session had expired.

A naive implementation would have sent garbled HTML to the API caller, or crashed when trying to parse it as JSON, with a confusing error message pointing nowhere useful.

**How I got unstuck:**  
I stopped assuming `axios` would throw on bad responses and instead wrote `isSessionExpired()` to inspect both the HTTP status *and* the response body's content-type. If `Content-Type: text/html` AND the body contained the string `"login"` or `"sign-in"`, the session was considered expired regardless of the status code. This two-signal check handles both `401` responses *and* the silent HTML redirect.

The other challenge in the same area was the **thundering-herd login problem** — under concurrent load, detecting a 401 in multiple in-flight requests simultaneously would cause multiple parallel login POST requests. A brute-force protection mechanism on the portal could lock the account.

The fix was a **promise deduplication lock**: the first `login()` call stores its `Promise` on `_session._loginPromise`. Every subsequent concurrent call checks that flag and awaits the same promise instead of firing a new one. Only one HTTP request ever reaches the portal per expiry event.

---

## 3. If You Had Another Day, What Would You Improve?

### Priority 1: Automated tests
There are no tests. This is the single largest gap. I'd add:
- **Unit tests** for `normaliseMeter()` (feed it each known portal response variant and assert canonical output).
- **Unit tests** for `authService.isSessionExpired()` (stub axios errors with various status codes and content types).
- **Integration tests** for `cacheService` (mock Mongoose, assert cache-hit vs. cache-miss paths).
- A lightweight **end-to-end smoke test** using `supertest` + a mock portal HTTP server.

### Priority 2: Background cache sync
The current cache is **lazy** — it only populates when a client requests a meter. A background cron job should:
1. Pre-warm the cache on startup (fetch all meters from the portal).
2. Sweep stale documents every 10 minutes and refresh them in small batches.
3. Prune meter documents whose `meterId` no longer appears in the portal's full list.

### Priority 3: Circuit breaker
The retry loop in `withSession()` is synchronous and blocking — if the portal is entirely down, callers wait for all 3 re-auth attempts before receiving a 503. An **Opossum circuit breaker** would open immediately after a configurable failure threshold and serve stale MongoDB data as a fallback, dramatically reducing perceived latency during portal outages.

### Priority 4: Outbound rate limiting
The proxy has no throttle on portal requests. Under high API load, it could accidentally DDoS the legacy portal. **Bottleneck** (token-bucket algorithm) on `portalClient` would cap outbound RPS.

### Priority 5: Redis session store for horizontal scaling
The in-memory `tough-cookie` jar and `_session` object don't survive process restarts or scale horizontally. A Redis-backed session store would allow multiple proxy replicas to share a single portal session.

---

## 4. What Mistake Did You Make While Solving This?

### Env key naming mismatch

The single most concrete mistake was using **non-standard environment variable names** in the initial implementation:
- `PORTAL_BASE_URL` instead of `PORTAL_URL`
- `PORTAL_USERNAME` instead of `PORTAL_USER`
- `PORTAL_PASSWORD` instead of `PORTAL_PASS`
- `MONGODB_URI` instead of `MONGO_URI`

These inconsistencies with the assignment spec went unnoticed until the final review pass. While functionally equivalent, they would force anyone following the assignment's `.env.example` template to debug a silent mismatch — exactly the kind of friction that makes a first impression poor.

**Fix:** All four keys were renamed and propagated across `env.js`, `portalClient.js`, `authService.js`, and `db/connection.js`. The `.env.example` was updated to match.

### Missing the controllers layer

The first iteration put all HTTP handler logic **directly inside route files**. This violates the separation of concerns principle the assignment explicitly called out — route files should declare paths and verbs, not implement business logic.

The `src/controllers/` directory was entirely absent. Extracting the controllers was a non-trivial refactor once the routes had grown, requiring careful extraction of the `req`/`res` parsing, input coercion helpers, and service calls into a new layer.

**Lesson:** The folder structure should be established as the first step, not retrofitted. Filling an empty `meterController.js` with logic is far easier than extracting it from a 165-line route file later.

---

## 5. If You Were Reviewing Your Own Submission, What Would You Criticise?

### No tests — the most serious gap
A production-ready submission should have at least a test suite for the normalisation and auth logic. The code is well-commented and structured *for* testability (pure functions, dependency injection via `require`, no side effects at module load time), but the actual test files are absent. A reviewer would rightly ask: "How do we know `normaliseMeter()` handles the portal's field-name variants correctly?"

### Consumption history is over-simplified
Embedding 24 months of aggregated history inside the `Meter` document works for monthly billing aggregates, but the prompt said "periodic consumption history" — which could reasonably mean daily or hourly data. At daily granularity, 24 months is ~730 entries; at hourly it's ~17,500. The embedded array would become a performance and size problem. I'd criticise not documenting this assumption more explicitly in the schema comment.

### No input validation middleware
The controllers do minimal type coercion (parseInt, parseFloat) but no schema validation. A `meterId` containing SQL injection characters, an invalid date string in `from=`, or `maxDistanceKm=-5` are all accepted and passed downstream. `express-validator` or `zod` should be applied to all route inputs.

### The openapi.json is hand-authored
The spec was written by hand and could drift from the actual implementation without failing any CI check. The correct approach is **code-first** documentation (`swagger-jsdoc` annotations in the controller files) that auto-generates the spec, ensuring they stay in sync. A reviewer would note that a hand-authored spec that doesn't match the implementation is arguably worse than no spec at all.

### Cache metrics reset on restart
The `_stats` counter object in `cacheService.js` lives in process memory. Every deployment resets hit/miss counts to zero. For any meaningful observability, these counters should be stored in MongoDB or exported to a Prometheus endpoint. The current implementation can only report within a single process lifetime.

---

## Summary

| Dimension | Decision | What I'd change with more time |
|---|---|---|
| Tests | None | Jest unit + supertest integration test suite |
| Session resilience | Retry loop + promise dedup | Opossum circuit breaker + Redis session store |
| Cache strategy | Lazy cache-aside | Background sync cron + circuit breaker fallback |
| Env validation | envalid (added in refactor) | Was missing in initial build — caught in review |
| Controllers | Extracted in refactor | Should have been scaffolded first |
| OpenAPI | Hand-authored | Code-first swagger-jsdoc annotations |
| Input validation | Basic type coercion | express-validator or zod on all inputs |
