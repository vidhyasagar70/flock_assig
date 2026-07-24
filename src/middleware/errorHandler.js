/**
 * errorHandler.js
 * ───────────────
 * Centralised Express error-handling middleware.
 *
 * Must be registered LAST in the middleware chain (after all routes).
 * Works together with `express-async-errors` so that async route handlers
 * automatically forward thrown errors here without explicit try/catch.
 *
 * Produces a consistent error envelope:
 * {
 *   "success": false,
 *   "error": {
 *     "code":       "SESSION_EXPIRED",
 *     "message":    "Human-readable explanation",
 *     "statusCode": 401
 *   },
 *   "meta": {
 *     "timestamp": "...",
 *     "requestId": "..."
 *   }
 * }
 */

'use strict';

const logger = require('../utils/logger');

// Map our internal error codes to HTTP status codes
const STATUS_CODE_MAP = {
  AUTH_FAILED:               401,
  SESSION_EXPIRED:           401,
  SESSION_REFRESH_EXHAUSTED: 503,
  NOT_FOUND:                 404,
  VALIDATION_ERROR:          400,
  FORBIDDEN:                 403,
  PORTAL_UNAVAILABLE:        502,
};

/**
 * Express 4-argument error handler.
 * (The `_next` parameter must be present for Express to recognise this as an error handler.)
 *
 * @param {Error}                          err
 * @param {import('express').Request}      req
 * @param {import('express').Response}     res
 * @param {import('express').NextFunction} _next
 */
// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, _next) {
  // Determine HTTP status code
  const statusCode =
    err.statusCode ||
    STATUS_CODE_MAP[err.code] ||
    (err.response?.status) ||   // axios error
    500;

  // Classify error code
  const code = err.code || (statusCode >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR');

  // Log — only stack-trace for server errors
  if (statusCode >= 500) {
    logger.error('[errorHandler] Unhandled error', {
      requestId: req.requestId,
      method: req.method,
      path: req.path,
      statusCode,
      code,
      message: err.message,
      stack: err.stack,
    });
  } else {
    logger.warn('[errorHandler] Client / upstream error', {
      requestId: req.requestId,
      method: req.method,
      path: req.path,
      statusCode,
      code,
      message: err.message,
    });
  }

  // Never leak stack traces or internal details to the client in production
  const isDev = process.env.NODE_ENV !== 'production';

  return res.status(statusCode).json({
    success: false,
    error: {
      code,
      message:    err.message || 'An unexpected error occurred',
      statusCode,
      ...(isDev && err.stack ? { stack: err.stack } : {}),
    },
    meta: {
      timestamp: new Date().toISOString(),
      requestId: req.requestId || null,
    },
  });
}

/**
 * 404 handler — place between routes and errorHandler.
 *
 * @param {import('express').Request}      req
 * @param {import('express').Response}     res
 * @param {import('express').NextFunction} next
 */
function notFoundHandler(req, res, next) {
  const err = new Error(`Route not found: ${req.method} ${req.originalUrl}`);
  err.code = 'NOT_FOUND';
  err.statusCode = 404;
  next(err);
}

module.exports = { errorHandler, notFoundHandler };
