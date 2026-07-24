/**
 * src/models/Meter.js
 * ────────────────────
 * Mongoose schema and model for a cached Meter document.
 *
 * Design decisions:
 *  • `meterId`  — the portal's own primary key (unique index). NOT the Mongo _id.
 *  • `location` — GeoJSON Point with a `2dsphere` index for geospatial queries.
 *  • `hierarchy`— full network hierarchy (zone → division → substation → feeder → DTC → site).
 *  • `specs`    — technical/nameplate data (capacity, phases, CT ratio, …).
 *  • `consumptionHistory` — capped, sorted array of monthly consumption aggregates.
 *  • `cachedAt` — timestamp of the last successful portal sync; used by cacheService
 *                 for TTL-freshness checks (NOT a MongoDB TTL index — we want soft-stale,
 *                 not auto-deletion).
 *  • `cacheVersion` — monotonically increasing integer so optimistic updates can detect
 *                     concurrent writes.
 *
 * Indexes:
 *  • meterId           — unique (primary lookup key)
 *  • cachedAt          — range queries for stale-cache sweeps
 *  • location          — 2dsphere (geospatial)
 *  • hierarchy fields  — compound sparse index for attribute-based filtering
 *  • status + type     — frequent filter dimensions
 */

'use strict';

const { Schema, model } = require('mongoose');

// ─── Sub-schemas ───────────────────────────────────────────────────────────

/**
 * GeoJSON Point — MongoDB's native geospatial type.
 * coordinates: [longitude, latitude]  (GeoJSON convention — lng first!)
 */
const GeoPointSchema = new Schema(
  {
    type: {
      type:    String,
      enum:    ['Point'],
      default: 'Point',
      required: true,
    },
    coordinates: {
      type:     [Number],  // [longitude, latitude]
      required: true,
      validate: {
        validator: (v) =>
          Array.isArray(v) &&
          v.length === 2 &&
          v[0] >= -180 && v[0] <= 180 &&
          v[1] >= -90  && v[1] <= 90,
        message: 'coordinates must be [longitude (-180–180), latitude (-90–90)]',
      },
    },
    address: { type: String, trim: true, default: '' },
  },
  { _id: false }
);

/**
 * Network hierarchy — reflects the utility's organisational topology.
 * All fields are indexed together in a compound sparse index below.
 */
const HierarchySchema = new Schema(
  {
    zoneId:          { type: String, trim: true, default: '' },
    zoneName:        { type: String, trim: true, default: '' },
    divisionId:      { type: String, trim: true, default: '' },
    divisionName:    { type: String, trim: true, default: '' },
    substationId:    { type: String, trim: true, default: '' },
    substationName:  { type: String, trim: true, default: '' },
    feederId:        { type: String, trim: true, default: '' },
    feederName:      { type: String, trim: true, default: '' },
    /** Distribution Transformer Centre */
    dtcId:           { type: String, trim: true, default: '' },
    dtcName:         { type: String, trim: true, default: '' },
    siteId:          { type: String, trim: true, default: '' },
    siteName:        { type: String, trim: true, default: '' },
  },
  { _id: false }
);

/**
 * Technical / nameplate specification of the meter hardware.
 */
const SpecsSchema = new Schema(
  {
    capacity:        { type: Number, default: 0 },
    unit:            { type: String, trim: true, default: 'kWh' },
    /** Current-transformer ratio, e.g. "200/5" */
    ctRatio:         { type: String, trim: true, default: '' },
    phase:           { type: String, enum: ['SINGLE', 'THREE', 'UNKNOWN'], default: 'UNKNOWN' },
    manufacturer:    { type: String, trim: true, default: '' },
    model:           { type: String, trim: true, default: '' },
    firmwareVersion: { type: String, trim: true, default: '' },
    installedAt:     { type: Date, default: null },
    warrantyExpiry:  { type: Date, default: null },
  },
  { _id: false }
);

/**
 * One month's aggregated consumption record.
 * Kept as a subdocument array; capped at MAX_HISTORY_MONTHS in the service layer.
 */
const ConsumptionPeriodSchema = new Schema(
  {
    /** "YYYY-MM" billing period identifier */
    period:                   { type: String, required: true, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
    startDate:                { type: Date, required: true },
    endDate:                  { type: Date, required: true },
    consumption:              { type: Number, required: true, min: 0 },
    unit:                     { type: String, trim: true, default: 'kWh' },
    peakDemand:               { type: Number, default: 0 },
    averageDailyConsumption:  { type: Number, default: 0 },
    /** When this reading was recorded by the portal */
    recordedAt:               { type: Date, default: Date.now },
  },
  { _id: false }
);

// ─── Root Schema ───────────────────────────────────────────────────────────

const MeterSchema = new Schema(
  {
    // ── Identity ─────────────────────────────────────────────────────────
    /** The portal's own primary key for this meter (NOT the Mongo _id). */
    meterId:       { type: String, required: true, trim: true, index: true },
    name:          { type: String, trim: true, default: '' },
    serialNumber:  { type: String, trim: true, default: '' },
    type: {
      type:    String,
      enum:    ['PREPAID', 'POSTPAID', 'SMART', 'INDUSTRIAL', 'COMMERCIAL', 'RESIDENTIAL', 'UNKNOWN'],
      default: 'UNKNOWN',
    },
    status: {
      type:    String,
      enum:    ['ACTIVE', 'INACTIVE', 'FAULTY', 'MAINTENANCE', 'UNKNOWN'],
      default: 'UNKNOWN',
    },

    // ── Spatial ──────────────────────────────────────────────────────────
    location: { type: GeoPointSchema, default: null },

    // ── Network Hierarchy ─────────────────────────────────────────────────
    hierarchy: { type: HierarchySchema, default: () => ({}) },

    // ── Technical Specs ────────────────────────────────────────────────────
    specs: { type: SpecsSchema, default: () => ({}) },

    // ── Consumption History ───────────────────────────────────────────────
    consumptionHistory: {
      type:    [ConsumptionPeriodSchema],
      default: [],
    },

    // ── Cache Metadata ───────────────────────────────────────────────────
    /**
     * Timestamp of the last successful portal data sync for this document.
     * Used by cacheService to determine staleness — NOT a MongoDB TTL index.
     */
    cachedAt: {
      type:    Date,
      default: null,
      index:   true,      // range queries for bulk-stale sweeps
    },
    /** Where this record came from */
    cacheSource: {
      type:    String,
      enum:    ['PORTAL', 'MANUAL', 'IMPORT'],
      default: 'PORTAL',
    },
    /** Last-modified timestamp reported by the portal itself (if available) */
    portalLastModified: { type: Date, default: null },
    /**
     * Monotonically-increasing version counter.
     * Increment on every portal-sourced write to detect concurrent cache updates.
     */
    cacheVersion: { type: Number, default: 0 },
  },
  {
    // Auto-manage createdAt / updatedAt
    timestamps: true,
    // Ensure virtuals are included when converting to JSON
    toJSON:   { virtuals: true },
    toObject: { virtuals: true },
  }
);

// ─── Indexes ───────────────────────────────────────────────────────────────

// Primary lookup key — uniqueness enforced here (not just in schema)
MeterSchema.index({ meterId: 1 }, { unique: true });

// Geospatial — required for $near / $geoWithin queries
MeterSchema.index({ location: '2dsphere' }, { sparse: true });

// Attribute filters — most common ad-hoc query dimensions
MeterSchema.index({ status: 1, type: 1 });

// Hierarchy lookup — compound index covers any left-prefix query
MeterSchema.index({
  'hierarchy.zoneId':       1,
  'hierarchy.divisionId':   1,
  'hierarchy.substationId': 1,
  'hierarchy.feederId':     1,
  'hierarchy.dtcId':        1,
  'hierarchy.siteId':       1,
}, { sparse: true, name: 'hierarchy_compound' });

// Cache freshness sweeps — sort by oldest cachedAt first
MeterSchema.index({ cachedAt: 1 });

// ─── Virtuals ──────────────────────────────────────────────────────────────

/**
 * Returns true when the cached data is older than CACHE_TTL_SECONDS.
 * Exposed as a computed property; used by cacheService for convenience.
 */
MeterSchema.virtual('isStale').get(function () {
  if (!this.cachedAt) return true;
  const ttlMs = (parseInt(process.env.CACHE_TTL_SECONDS, 10) || 900) * 1_000;
  return Date.now() - this.cachedAt.getTime() > ttlMs;
});

// ─── Static Helpers ────────────────────────────────────────────────────────

/**
 * Upsert a meter document from normalised portal data.
 * Increments cacheVersion and stamps cachedAt = now.
 *
 * @param {object} normalised - Output of meterService.normaliseMeter()
 * @returns {Promise<import('mongoose').Document>}
 */
MeterSchema.statics.upsertFromPortal = async function (normalised) {
  const now = new Date();
  return this.findOneAndUpdate(
    { meterId: normalised.id },
    {
      $set: {
        meterId:            normalised.id,
        name:               normalised.name,
        serialNumber:       normalised.serialNumber,
        type:               normalised.type,
        status:             normalised.status,
        location:           normalised.location ?? undefined,
        hierarchy:          normalised.hierarchy ?? {},
        specs:              normalised.specs ?? {},
        portalLastModified: normalised.lastUpdatedAt ? new Date(normalised.lastUpdatedAt) : null,
        cachedAt:           now,
        cacheSource:        'PORTAL',
      },
      $inc: { cacheVersion: 1 },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
};

/**
 * Append a new consumption period, keeping only the most recent N months.
 *
 * @param {string} meterId
 * @param {object} period  - A ConsumptionPeriod-shaped object
 * @param {number} [maxHistory=24]
 */
MeterSchema.statics.appendConsumption = async function (meterId, period, maxHistory = 24) {
  // Push the new period then slice to keep the latest maxHistory entries
  return this.findOneAndUpdate(
    { meterId },
    {
      $push: {
        consumptionHistory: {
          $each:  [period],
          $sort:  { startDate: -1 },
          $slice: maxHistory,
        },
      },
      $set: { cachedAt: new Date() },
    },
    { new: true }
  );
};

// ─── Export ────────────────────────────────────────────────────────────────
const Meter = model('Meter', MeterSchema);
module.exports = Meter;
