/**
 * src/services/cacheService.js
 * ─────────────────────────────
 * Thin caching layer between meterService and the MongoDB Meter collection.
 *
 * Strategy: Cache-Aside (Lazy + Write-Through)
 * ─────────────────────────────────────────────
 *  1. On READ:
 *     a. Look up the meter in MongoDB.
 *     b. If found AND fresh (cachedAt within TTL)  → return cached doc.
 *     c. If missing OR stale                        → fetch from portal,
 *        upsert into MongoDB, return fresh data.
 *
 *  2. On WRITE (portal refresh):
 *     • Always upsert into MongoDB after a successful portal fetch.
 *
 * TTL is configured via CACHE_TTL_SECONDS (default 900 s / 15 min).
 * This is a soft TTL — stale documents are refreshed, never auto-deleted.
 * The Meter.isStale virtual computes freshness from `cachedAt`.
 *
 * Exported functions
 * ──────────────────
 *  getCachedMeter(meterId)               — cache-aside single meter
 *  getCachedMeterList(filters)           — cache-aside list (bulk)
 *  invalidate(meterId)                   — force-mark a meter as stale
 *  invalidateAll()                       — force-mark ALL meters as stale
 *  writeMeterToCache(normalisedMeter)    — explicit write (used by background sync)
 *  getStats()                            — operational stats snapshot
 */

'use strict';

require('dotenv').config();

const Meter       = require('../models/Meter');
const logger      = require('../utils/logger');

// ─── Configuration ─────────────────────────────────────────────────────────
const TTL_MS = (parseInt(process.env.CACHE_TTL_SECONDS, 10) || 900) * 1_000;

// ─── In-process counters (reset on server restart) ────────────────────────
const _stats = {
  hits:        0,   // Served from cache (fresh)
  misses:      0,   // Not in cache at all
  staleHits:   0,   // Found in cache but stale → re-fetched from portal
  writes:      0,   // Documents written/upserted to cache
  errors:      0,   // Cache read/write errors
};

// ─── Helpers ───────────────────────────────────────────────────────────────

/**
 * Returns true if the document's cachedAt is within the TTL window.
 *
 * @param {import('mongoose').Document | null} doc
 * @returns {boolean}
 */
function isFresh(doc) {
  if (!doc || !doc.cachedAt) return false;
  return Date.now() - doc.cachedAt.getTime() <= TTL_MS;
}

/**
 * Converts a cached Mongo document to the same clean shape
 * that meterService.normaliseMeter() would produce, so callers
 * get identical objects regardless of the data source.
 *
 * @param {import('mongoose').Document} doc
 * @returns {object}
 */
function docToClean(doc) {
  const obj = doc.toObject({ virtuals: true });
  return {
    id:           obj.meterId,
    name:         obj.name,
    serialNumber: obj.serialNumber,
    type:         obj.type,
    status:       obj.status,
    location:     obj.location
      ? {
          type:        obj.location.type,
          coordinates: obj.location.coordinates,
          address:     obj.location.address,
        }
      : null,
    hierarchy:    obj.hierarchy,
    specs:        obj.specs,
    consumptionHistory: obj.consumptionHistory,
    installedAt:  obj.specs?.installedAt?.toISOString() ?? null,
    lastUpdatedAt: obj.updatedAt?.toISOString() ?? null,
    // Cache metadata
    _cache: {
      cachedAt:     obj.cachedAt?.toISOString() ?? null,
      cacheVersion: obj.cacheVersion,
      isStale:      obj.isStale,
      source:       obj.cacheSource,
    },
  };
}

// ─── Core: single-meter cache-aside ───────────────────────────────────────

/**
 * Retrieve a single meter, using MongoDB as the cache.
 * Calls `portalFetcher` only when the cache is cold or stale.
 *
 * @param {string}   meterId
 * @param {() => Promise<object>} portalFetcher
 *   Async function that fetches + normalises the meter from the portal.
 *   Should return a normalisedMeter object (same shape as normaliseMeter()).
 * @returns {Promise<object>} Clean meter object
 */
async function getCachedMeter(meterId, portalFetcher) {
  if (!meterId) {
    const err = new Error('meterId is required');
    err.code = 'VALIDATION_ERROR';
    err.statusCode = 400;
    throw err;
  }

  let doc = null;

  try {
    doc = await Meter.findOne({ meterId });
  } catch (dbErr) {
    // DB unavailable — fall through to portal
    _stats.errors++;
    logger.warn('[cacheService] DB read error — falling through to portal', { message: dbErr.message });
  }

  if (doc && isFresh(doc)) {
    _stats.hits++;
    logger.debug('[cacheService] CACHE HIT', { meterId });
    return docToClean(doc);
  }

  if (doc) {
    _stats.staleHits++;
    logger.debug('[cacheService] CACHE STALE — refreshing from portal', { meterId });
  } else {
    _stats.misses++;
    logger.debug('[cacheService] CACHE MISS — fetching from portal', { meterId });
  }

  // Fetch fresh data from portal
  const normalised = await portalFetcher();

  // Write back to cache (best-effort — don't fail if Mongo is down)
  try {
    await writeMeterToCache(normalised);
  } catch (writeErr) {
    _stats.errors++;
    logger.warn('[cacheService] Failed to write meter to cache', {
      meterId,
      message: writeErr.message,
    });
  }

  return normalised;
}

// ─── Core: list cache-aside ────────────────────────────────────────────────

/**
 * Cache-aside for the meter list.
 *
 * Strategy: if any meters exist in the DB with a fresh cachedAt, serve the
 * filtered set from Mongo directly. Otherwise fetch the full list from the
 * portal and upsert everything into the cache.
 *
 * @param {object}   filters            - Filter params passed from the route
 * @param {() => Promise<object>} portalFetcher
 *   Async function that fetches the list from the portal.
 *   Must return `{ meters: NormalisedMeter[], total, page, limit }`.
 * @returns {Promise<{ meters: object[], total: number, page: number, limit: number, fromCache: boolean }>}
 */
async function getCachedMeterList(filters = {}, portalFetcher) {
  const { page = 1, limit = 50, status, type } = filters;

  // Build a Mongo query from the filters
  const query = {};
  if (status) query.status = status.toUpperCase();
  if (type)   query.type   = type.toUpperCase();

  // Check whether we have at least one fresh document for this filter set
  let hasFreshData = false;
  try {
    const freshCutoff = new Date(Date.now() - TTL_MS);
    const freshCount = await Meter.countDocuments({
      ...query,
      cachedAt: { $gte: freshCutoff },
    });
    hasFreshData = freshCount > 0;
  } catch (dbErr) {
    _stats.errors++;
    logger.warn('[cacheService] DB freshness check failed', { message: dbErr.message });
  }

  if (hasFreshData) {
    _stats.hits++;
    logger.debug('[cacheService] LIST CACHE HIT', filters);

    const skip  = (page - 1) * limit;
    const [docs, total] = await Promise.all([
      Meter.find(query).sort({ name: 1 }).skip(skip).limit(limit).lean({ virtuals: true }),
      Meter.countDocuments(query),
    ]);

    return {
      meters:    docs.map(docToClean),
      total,
      page,
      limit,
      fromCache: true,
    };
  }

  // Cache is cold/stale — fetch from portal
  _stats.misses++;
  logger.debug('[cacheService] LIST CACHE MISS — fetching from portal', filters);

  const result = await portalFetcher();

  // Upsert all fetched meters into MongoDB in parallel (bulk)
  if (result.meters?.length) {
    await Promise.allSettled(result.meters.map((m) => writeMeterToCache(m)));
  }

  return { ...result, fromCache: false };
}

// ─── Write-through ─────────────────────────────────────────────────────────

/**
 * Write (upsert) a single normalised meter into the MongoDB cache.
 *
 * @param {object} normalisedMeter - Output of meterService.normaliseMeter()
 * @returns {Promise<import('mongoose').Document>}
 */
async function writeMeterToCache(normalisedMeter) {
  const doc = await Meter.upsertFromPortal(normalisedMeter);
  _stats.writes++;
  logger.debug('[cacheService] Wrote meter to cache', { meterId: normalisedMeter.id });
  return doc;
}

// ─── Cache Invalidation ────────────────────────────────────────────────────

/**
 * Force-expire a single meter's cache entry by zeroing its cachedAt.
 * The next request for this meter will trigger a portal re-fetch.
 *
 * @param {string} meterId
 * @returns {Promise<void>}
 */
async function invalidate(meterId) {
  await Meter.updateOne({ meterId }, { $set: { cachedAt: null } });
  logger.info('[cacheService] Invalidated cache for meter', { meterId });
}

/**
 * Force-expire ALL meter cache entries.
 * Use cautiously — triggers full portal re-fetch on next access.
 *
 * @returns {Promise<{ modifiedCount: number }>}
 */
async function invalidateAll() {
  const result = await Meter.updateMany({}, { $set: { cachedAt: null } });
  logger.info('[cacheService] Invalidated entire meter cache', {
    modifiedCount: result.modifiedCount,
  });
  return { modifiedCount: result.modifiedCount };
}

// ─── Stats ─────────────────────────────────────────────────────────────────

/**
 * Returns in-process cache statistics (since last server start).
 * @returns {object}
 */
function getStats() {
  const total = _stats.hits + _stats.misses + _stats.staleHits;
  return {
    ..._stats,
    totalRequests: total,
    hitRate:       total > 0 ? ((_stats.hits / total) * 100).toFixed(1) + '%' : 'n/a',
    ttlSeconds:    TTL_MS / 1_000,
  };
}

// ─── Exports ───────────────────────────────────────────────────────────────
module.exports = {
  getCachedMeter,
  getCachedMeterList,
  writeMeterToCache,
  invalidate,
  invalidateAll,
  getStats,
  isFresh,        // exported for testing
};
