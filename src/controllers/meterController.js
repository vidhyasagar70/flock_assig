/**
 * src/controllers/meterController.js
 * ─────────────────────────────────────
 * HTTP request handlers for all meter-related endpoints.
 *
 * Separation of concerns:
 *  • routes/meters.js    — path + verb declarations only.
 *  • meterController     — req/res parsing, input coercion, response shaping.
 *  • meterService        — business logic, portal fetching, data normalisation.
 *  • cacheService        — MongoDB cache-aside reads/writes/invalidation.
 *
 * All handlers are async; express-async-errors forwards thrown errors to the
 * central error handler without explicit try/catch blocks here.
 */

'use strict';

const meterService = require('../services/meterService');
const cacheService = require('../services/cacheService');

// ─── Helpers ───────────────────────────────────────────────────────────────

/**
 * Safely parse an integer query param.
 * Returns undefined (so service defaults kick in) when param is absent.
 *
 * @param {string|undefined} value
 * @returns {number|undefined}
 */
function parseIntParam(value) {
  if (value === undefined || value === '') return undefined;
  const n = parseInt(value, 10);
  return isNaN(n) ? undefined : n;
}

/**
 * Safely parse a float query param.
 * Returns undefined when param is absent or not a valid number.
 *
 * @param {string|undefined} value
 * @returns {number|undefined}
 */
function parseFloatParam(value) {
  if (value === undefined || value === '') return undefined;
  const n = parseFloat(value);
  return isNaN(n) ? undefined : n;
}

// ─── Handlers ─────────────────────────────────────────────────────────────

/**
 * GET /api/meters
 * Lists meters using cache-aside; falls back to portal on miss/stale.
 * Query params: page, limit, status, type
 */
async function listMeters(req, res) {
  const { status, type } = req.query;
  const page  = parseIntParam(req.query.page);
  const limit = parseIntParam(req.query.limit);

  const result = await meterService.listMeters({ page, limit, status, type });

  res.success(result, {
    meta: {
      page:      result.page,
      limit:     result.limit,
      total:     result.total,
      fromCache: result.fromCache,
    },
  });
}

/**
 * GET /api/meters/search
 * Geo + attribute filter entirely against the local MongoDB cache.
 *
 * Supported query params (all optional, all combinable):
 *   status, type
 *   zoneId, divisionId, substationId, feederId, dtcId, siteId
 *   lng, lat, maxDistanceKm          — proximity ($near)
 *   minLng, minLat, maxLng, maxLat   — bounding box ($geoWithin)
 *   page, limit
 */
async function searchMeters(req, res) {
  const {
    status, type,
    zoneId, divisionId, substationId, feederId, dtcId, siteId,
  } = req.query;

  const filters = {
    status, type,
    zoneId, divisionId, substationId, feederId, dtcId, siteId,
    lng:           parseFloatParam(req.query.lng),
    lat:           parseFloatParam(req.query.lat),
    maxDistanceKm: parseFloatParam(req.query.maxDistanceKm),
    minLng:        parseFloatParam(req.query.minLng),
    minLat:        parseFloatParam(req.query.minLat),
    maxLng:        parseFloatParam(req.query.maxLng),
    maxLat:        parseFloatParam(req.query.maxLat),
    page:          parseIntParam(req.query.page),
    limit:         parseIntParam(req.query.limit),
  };

  const result = await meterService.searchCachedMeters(filters);

  res.success(result, {
    meta: {
      page:      result.page,
      limit:     result.limit,
      total:     result.total,
      fromCache: result.fromCache,
    },
  });
}

/**
 * GET /api/meters/:id
 * Returns a single meter, served from cache when fresh.
 */
async function getMeterById(req, res) {
  const meter = await meterService.getMeterById(req.params.id);
  res.success(meter, {
    meta: { fromCache: meter._cache?.isStale === false },
  });
}

/**
 * GET /api/meters/:id/readings
 * Returns live readings directly from the portal (never cached).
 * Query params: from (ISO date), to (ISO date), limit
 */
async function getMeterReadings(req, res) {
  const { from, to } = req.query;
  const limit = parseIntParam(req.query.limit);

  const result = await meterService.getMeterReadings(req.params.id, { from, to, limit });

  res.success(result, { meta: { count: result.count } });
}

/**
 * GET /api/meters/cache/stats
 * Returns in-process cache hit/miss/stale counters and the configured TTL.
 */
function getCacheStats(req, res) {
  res.success(cacheService.getStats());
}

/**
 * POST /api/meters/cache/invalidate
 * Body: { "meterId": "MTR-001" }
 * Force-marks a single meter's cachedAt as null so the next read re-fetches from portal.
 */
async function invalidateCache(req, res) {
  const { meterId } = req.body;

  if (!meterId || typeof meterId !== 'string' || meterId.trim() === '') {
    const err       = new Error('Request body must include a non-empty "meterId" string');
    err.code        = 'VALIDATION_ERROR';
    err.statusCode  = 400;
    throw err;
  }

  await cacheService.invalidate(meterId.trim());
  res.success({ meterId: meterId.trim(), invalidated: true });
}

/**
 * POST /api/meters/cache/invalidate-all
 * Force-marks every meter's cache as stale. Use with care.
 */
async function invalidateAllCache(req, res) {
  const result = await cacheService.invalidateAll();
  res.success({ ...result, message: 'All meter caches invalidated' });
}

module.exports = {
  listMeters,
  searchMeters,
  getMeterById,
  getMeterReadings,
  getCacheStats,
  invalidateCache,
  invalidateAllCache,
};
