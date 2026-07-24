/**
 * src/services/meterService.js
 * ─────────────────────────────
 * Business-logic layer for meter data.
 *
 * Data flow (cache-aside):
 *   Route → meterService → cacheService ──(fresh)──→ return MongoDB doc
 *                                       └─(stale/miss)→ authService.withSession
 *                                                         → portalClient (raw HTTP)
 *                                                         → normalise
 *                                                         → cacheService.write
 *                                                         → return
 *
 * Normalisation rules (portal → canonical):
 *  • snake_case fields → camelCase
 *  • Numeric strings  → Numbers
 *  • Missing / null   → sensible defaults
 *  • Dates            → ISO-8601 strings
 */

'use strict';

const portalClient  = require('../client/portalClient');
const authService   = require('./authService');
const cacheService  = require('./cacheService');
const Meter         = require('../models/Meter');
const logger        = require('../utils/logger');

// ─── Portal API Paths ─────────────────────────────────────────────────────
// Adjust these to match the actual legacy portal's endpoint structure.
const PORTAL_PATHS = {
  meterList:     '/api/meters',
  meterDetail:   (id) => `/api/meters/${id}`,
  meterReadings: (id) => `/api/meters/${id}/readings`,
};

// ─── Normalisation Helpers ────────────────────────────────────────────────

/**
 * Converts a raw portal meter object into the canonical shape used
 * throughout this service AND stored in MongoDB.
 *
 * @param {object} raw - Raw meter object from portal JSON
 * @returns {object|null}
 */
function normaliseMeter(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const lng = parseFloat(raw.longitude ?? raw.lng ?? raw.location?.coordinates?.[0] ?? NaN);
  const lat = parseFloat(raw.latitude  ?? raw.lat ?? raw.location?.coordinates?.[1] ?? NaN);
  const hasCoords = !isNaN(lng) && !isNaN(lat);

  return {
    // ── Identity ──────────────────────────────────────────────────────
    id:           String(raw.id ?? raw.meter_id ?? ''),
    name:         String(raw.name ?? raw.meter_name ?? ''),
    serialNumber: String(raw.serial_number ?? raw.serialNumber ?? ''),
    type:         String(raw.type ?? raw.meter_type ?? 'UNKNOWN').toUpperCase(),
    status:       String(raw.status ?? 'UNKNOWN').toUpperCase(),

    // ── Geospatial ────────────────────────────────────────────────────
    location: hasCoords
      ? {
          type:        'Point',
          coordinates: [lng, lat],   // GeoJSON: longitude first
          address:     String(raw.address ?? raw.location?.address ?? ''),
        }
      : null,

    // ── Network Hierarchy ─────────────────────────────────────────────
    hierarchy: {
      zoneId:         String(raw.zone_id        ?? raw.hierarchy?.zoneId        ?? ''),
      zoneName:       String(raw.zone_name      ?? raw.hierarchy?.zoneName      ?? ''),
      divisionId:     String(raw.division_id    ?? raw.hierarchy?.divisionId    ?? ''),
      divisionName:   String(raw.division_name  ?? raw.hierarchy?.divisionName  ?? ''),
      substationId:   String(raw.substation_id  ?? raw.hierarchy?.substationId  ?? ''),
      substationName: String(raw.substation_name ?? raw.hierarchy?.substationName ?? ''),
      feederId:       String(raw.feeder_id      ?? raw.hierarchy?.feederId      ?? ''),
      feederName:     String(raw.feeder_name    ?? raw.hierarchy?.feederName    ?? ''),
      dtcId:          String(raw.dtc_id         ?? raw.hierarchy?.dtcId         ?? ''),
      dtcName:        String(raw.dtc_name       ?? raw.hierarchy?.dtcName       ?? ''),
      siteId:         String(raw.site_id        ?? raw.hierarchy?.siteId        ?? ''),
      siteName:       String(raw.site_name      ?? raw.hierarchy?.siteName      ?? ''),
    },

    // ── Technical Specs ───────────────────────────────────────────────
    specs: {
      capacity:        parseFloat(raw.capacity ?? raw.rated_capacity ?? 0) || 0,
      unit:            String(raw.unit ?? raw.energy_unit ?? 'kWh'),
      ctRatio:         String(raw.ct_ratio ?? raw.ctRatio ?? ''),
      phase:           String(raw.phase ?? raw.phase_type ?? 'UNKNOWN').toUpperCase(),
      manufacturer:    String(raw.manufacturer ?? ''),
      model:           String(raw.model ?? raw.meter_model ?? ''),
      firmwareVersion: String(raw.firmware_version ?? raw.firmware ?? ''),
      installedAt:     toDate(raw.installed_at ?? raw.installation_date),
      warrantyExpiry:  toDate(raw.warranty_expiry ?? raw.warranty_date),
    },

    // ── Timestamps ────────────────────────────────────────────────────
    installedAt:   toIsoString(raw.installed_at ?? raw.installation_date),
    lastUpdatedAt: toIsoString(raw.updated_at   ?? raw.last_updated),
  };
}

/**
 * Converts a raw portal meter-reading object into the clean canonical shape.
 *
 * @param {object} raw
 * @returns {object|null}
 */
function normaliseReading(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    meterId:    String(raw.meter_id ?? raw.meterId ?? ''),
    timestamp:  toIsoString(raw.timestamp ?? raw.reading_time ?? raw.recorded_at),
    value:      parseFloat(raw.value ?? raw.reading_value ?? 0) || 0,
    unit:       String(raw.unit ?? 'kWh'),
    quality:    String(raw.quality ?? raw.data_quality ?? 'UNKNOWN').toUpperCase(),
    isEstimated: Boolean(raw.is_estimated ?? raw.estimated ?? false),
  };
}

// ─── Date Utils ───────────────────────────────────────────────────────────

function toIsoString(value) {
  if (!value) return null;
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

function toDate(value) {
  if (!value) return null;
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : d;
}

// ─── Service Methods ──────────────────────────────────────────────────────

/**
 * List meters — cache-aside.
 * Serves from MongoDB when fresh; falls back to portal on miss/stale.
 *
 * @param {{ page?, limit?, status?, type? }} [filters]
 * @returns {Promise<{ meters: object[], total: number, page: number, limit: number, fromCache: boolean }>}
 */
async function listMeters(filters = {}) {
  const { page = 1, limit = 50, status, type } = filters;

  return cacheService.getCachedMeterList(
    { page, limit, status, type },
    async () => {
      // Portal fetcher — only called on cache miss/stale
      logger.debug('[meterService] Fetching meter list from portal', { page, limit, status, type });

      const params = { page, limit };
      if (status) params.status = status;
      if (type)   params.type   = type;

      const response = await authService.withSession(() =>
        portalClient.get(PORTAL_PATHS.meterList, params)
      );

      const raw       = response.data;
      const rawMeters = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.data)   ? raw.data
        : Array.isArray(raw?.meters) ? raw.meters
        : [];

      const meters = rawMeters.map(normaliseMeter).filter(Boolean);
      logger.info(`[meterService] Fetched ${meters.length} meters from portal`);

      return {
        meters,
        total: raw?.total ?? raw?.count ?? meters.length,
        page:  raw?.page  ?? page,
        limit: raw?.limit ?? limit,
      };
    }
  );
}

/**
 * Get a single meter by ID — cache-aside.
 *
 * @param {string} meterId
 * @returns {Promise<object>} Normalised meter
 */
async function getMeterById(meterId) {
  if (!meterId) {
    throw Object.assign(new Error('meterId is required'), {
      statusCode: 400, code: 'VALIDATION_ERROR',
    });
  }

  return cacheService.getCachedMeter(meterId, async () => {
    logger.debug('[meterService] Fetching meter from portal', { meterId });

    const response = await authService.withSession(() =>
      portalClient.get(PORTAL_PATHS.meterDetail(meterId))
    );

    const raw    = response.data?.data ?? response.data;
    const meter  = normaliseMeter(raw);

    if (!meter || !meter.id) {
      const err = new Error(`Meter ${meterId} not found or could not be parsed`);
      err.code       = 'NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    return meter;
  });
}

/**
 * Fetch the latest readings for a given meter.
 * Readings are NOT individually cached (they are time-series; we always fetch live).
 *
 * @param {string} meterId
 * @param {{ from?, to?, limit? }} [filters]
 * @returns {Promise<{ readings: object[], meterId: string, count: number }>}
 */
async function getMeterReadings(meterId, filters = {}) {
  if (!meterId) {
    throw Object.assign(new Error('meterId is required'), {
      statusCode: 400, code: 'VALIDATION_ERROR',
    });
  }

  const { from, to, limit = 100 } = filters;
  const params = { limit };
  if (from) params.from = from;
  if (to)   params.to   = to;

  logger.debug('[meterService] Fetching readings from portal', { meterId, ...params });

  const response = await authService.withSession(() =>
    portalClient.get(PORTAL_PATHS.meterReadings(meterId), params)
  );

  const raw         = response.data;
  const rawReadings = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.data)     ? raw.data
    : Array.isArray(raw?.readings) ? raw.readings
    : [];

  const readings = rawReadings.map(normaliseReading).filter(Boolean);
  return { readings, meterId, count: readings.length };
}

// ─── Search / Filter (MongoDB) ────────────────────────────────────────────

/**
 * Attribute + geospatial search entirely against the local MongoDB cache.
 *
 * Supported filters:
 *   status, type                         — enum equality
 *   hierarchy.*                          — any hierarchy field equality
 *   near: { lng, lat, maxDistanceKm }    — $near geo query
 *   within: { minLng, minLat, maxLng, maxLat } — $geoWithin box
 *   page, limit                          — pagination
 *
 * @param {object} filters
 * @returns {Promise<{ meters: object[], total: number, page: number, limit: number, fromCache: boolean }>}
 */
async function searchCachedMeters(filters = {}) {
  const {
    status, type,
    // Hierarchy
    zoneId, divisionId, substationId, feederId, dtcId, siteId,
    // Geo — near
    lng, lat, maxDistanceKm,
    // Geo — bounding box
    minLng, minLat, maxLng, maxLat,
    // Pagination
    page = 1, limit = 50,
  } = filters;

  const query = {};

  // ── Attribute filters ────────────────────────────────────────────────────
  if (status)       query.status = status.toUpperCase();
  if (type)         query.type   = type.toUpperCase();
  if (zoneId)       query['hierarchy.zoneId']       = zoneId;
  if (divisionId)   query['hierarchy.divisionId']   = divisionId;
  if (substationId) query['hierarchy.substationId'] = substationId;
  if (feederId)     query['hierarchy.feederId']     = feederId;
  if (dtcId)        query['hierarchy.dtcId']        = dtcId;
  if (siteId)       query['hierarchy.siteId']       = siteId;

  // ── Geospatial filters ───────────────────────────────────────────────────
  const hasNear = lng !== undefined && lat !== undefined;
  const hasBox  = minLng !== undefined && minLat !== undefined &&
                  maxLng !== undefined && maxLat !== undefined;

  if (hasNear) {
    const maxDistM = (parseFloat(maxDistanceKm) || 5) * 1_000;
    query.location = {
      $near: {
        $geometry: { type: 'Point', coordinates: [parseFloat(lng), parseFloat(lat)] },
        $maxDistance: maxDistM,
      },
    };
  } else if (hasBox) {
    query.location = {
      $geoWithin: {
        $box: [
          [parseFloat(minLng), parseFloat(minLat)],
          [parseFloat(maxLng), parseFloat(maxLat)],
        ],
      },
    };
  }

  const skip = (page - 1) * limit;

  // $near returns results sorted by distance — can't use .sort() on top of it
  const findQuery = hasNear
    ? Meter.find(query).skip(skip).limit(limit)
    : Meter.find(query).sort({ name: 1 }).skip(skip).limit(limit);

  const [docs, total] = await Promise.all([
    findQuery.lean({ virtuals: true }),
    hasNear
      ? Meter.countDocuments(query)          // $near supports countDocuments
      : Meter.countDocuments(query),
  ]);

  return {
    meters:    docs.map(docToClean),
    total,
    page,
    limit,
    fromCache: true,
  };
}

// ─── Helpers used by searchCachedMeters ──────────────────────────────────

/**
 * Re-uses cacheService.docToClean logic without circular import.
 * (Lean objects returned from .lean() don't have toObject(), so we shape manually.)
 */
function docToClean(obj) {
  return {
    id:           obj.meterId,
    name:         obj.name,
    serialNumber: obj.serialNumber,
    type:         obj.type,
    status:       obj.status,
    location:     obj.location ?? null,
    hierarchy:    obj.hierarchy ?? {},
    specs:        obj.specs ?? {},
    consumptionHistory: obj.consumptionHistory ?? [],
    lastUpdatedAt: obj.updatedAt?.toISOString?.() ?? null,
    _cache: {
      cachedAt:     obj.cachedAt?.toISOString?.() ?? null,
      cacheVersion: obj.cacheVersion,
      source:       obj.cacheSource,
    },
  };
}

// ─── Exports ───────────────────────────────────────────────────────────────
module.exports = {
  listMeters,
  getMeterById,
  getMeterReadings,
  searchCachedMeters,
  normaliseMeter,       // exported so cacheService tests can use it directly
};
