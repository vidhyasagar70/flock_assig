/**
 * src/routes/meters.js
 * ─────────────────────
 * Pure routing layer — declares paths and HTTP verbs only.
 * All handler logic lives in src/controllers/meterController.js
 *
 * Routes:
 *   GET  /api/meters                        — List meters (cache-aside, paginated)
 *   GET  /api/meters/search                 — Geo + attribute search on local cache
 *   GET  /api/meters/cache/stats            — Cache hit/miss statistics
 *   POST /api/meters/cache/invalidate       — Force-expire one meter's cache
 *   POST /api/meters/cache/invalidate-all   — Force-expire entire cache
 *   GET  /api/meters/:id                    — Single meter (cache-aside)
 *   GET  /api/meters/:id/readings           — Live readings from portal
 *
 * IMPORTANT: static paths (/search, /cache/*) MUST be declared before the
 * dynamic /:id route so Express does not treat "search" or "cache" as an ID.
 */

'use strict';

const { Router } = require('express');
const ctrl       = require('../controllers/meterController');

const router = Router();

// ── Static paths first (before /:id) ─────────────────────────────────────
router.get( '/cache/stats',          ctrl.getCacheStats);
router.post('/cache/invalidate',     ctrl.invalidateCache);
router.post('/cache/invalidate-all', ctrl.invalidateAllCache);
router.get( '/search',               ctrl.searchMeters);

// ── Root + dynamic ────────────────────────────────────────────────────────
router.get('/',              ctrl.listMeters);
router.get('/:id',           ctrl.getMeterById);
router.get('/:id/readings',  ctrl.getMeterReadings);

module.exports = router;
