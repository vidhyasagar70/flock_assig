/**
 * responseFormatter.js
 * ─────────────────────
 * Express middleware that attaches a standardised response helper (`res.success`)
 * to every response object.
 *
 * Usage in a route:
 *   res.success(data, { statusCode: 200, meta: { page: 1 } });
 *
 * Always produces:
 * {
 *   "success": true,
 *   "data": { ... },
 *   "meta": {
 *     "timestamp": "...",
 *     "requestId": "...",
 *     ...extraMeta
 *   }
 * }
 */

'use strict';

const crypto = require('crypto');

/**
 * Attaches `res.success(data, options)` helper to every response.
 *
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
function responseFormatter(req, res, next) {
  // Generate a unique request ID (or pick it up from an upstream gateway header)
  req.requestId =
    req.headers['x-request-id'] ||
    crypto.randomUUID();

  /**
   * Send a successful, normalised JSON response.
   *
   * @param {any}    data         - Payload to include under `data`
   * @param {object} [options]
   * @param {number} [options.statusCode=200]  - HTTP status code
   * @param {object} [options.meta={}]         - Extra metadata merged into `meta`
   */
  res.success = function sendSuccess(data, { statusCode = 200, meta = {} } = {}) {
    return res.status(statusCode).json({
      success: true,
      data,
      meta: {
        timestamp: new Date().toISOString(),
        requestId: req.requestId,
        ...meta,
      },
    });
  };

  next();
}

module.exports = responseFormatter;
