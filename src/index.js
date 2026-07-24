/**
 * src/index.js
 * ─────────────
 * Express server entry point for the Urja-Ops Portal Proxy.
 *
 * Boot sequence:
 *  1. Load & validate environment (src/config/env.js — fails fast if misconfigured)
 *  2. Create Express app and register middleware
 *  3. Mount Swagger UI at GET /docs
 *  4. Mount API route modules
 *  5. Register 404 + global error handler
 *  6. Bind to PORT, then connect MongoDB and pre-warm portal session (non-blocking)
 */

'use strict';

// ─── Environment (must be first — validates all vars before any other module loads)
const env = require('./config/env');

// ─── Patch async route errors → Express error handler (no try/catch in routes needed)
require('express-async-errors');

const express      = require('express');
const swaggerUi    = require('swagger-ui-express');
const openApiSpec  = require('../openapi.json');
const logger       = require('./utils/logger');
const authService  = require('./services/authService');
const db           = require('./db/connection');

// Middleware
const responseFormatter                  = require('./middleware/responseFormatter');
const { errorHandler, notFoundHandler }  = require('./middleware/errorHandler');

// Routes
const authRoutes  = require('./routes/auth');
const meterRoutes = require('./routes/meters');

// ─── App Setup ─────────────────────────────────────────────────────────────
const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// Attach res.success() helper + generate requestId on every inbound request
app.use(responseFormatter);

// ─── API Documentation ─────────────────────────────────────────────────────
// Interactive Swagger UI
app.use(
  '/docs',
  swaggerUi.serve,
  swaggerUi.setup(openApiSpec, {
    customCss:       '.swagger-ui .topbar { display: none }',
    customSiteTitle: 'Flock Portal Proxy — API Docs',
  })
);

// Raw OpenAPI spec download
app.get('/openapi.json', (req, res) => res.json(openApiSpec));

// ─── System Endpoints ──────────────────────────────────────────────────────
app.get('/', (req, res) => {
  res.success({
    service: 'flock-portal-proxy',
    version: process.env.npm_package_version || '1.0.0',
    docs:    '/docs',
    health:  '/health',
    portal:  env.PORTAL_URL,
  });
});

app.get('/health', (req, res) => {
  const session = authService.getSessionStatus();
  res.success({
    status: 'healthy',
    db:     db.getStatus(),
    session: {
      isAuthenticated: session.isAuthenticated,
      authenticatedAt: session.authenticatedAt,
    },
  });
});

// ─── API Routes ─────────────────────────────────────────────────────────────
app.use('/api/auth',   authRoutes);
app.use('/api/meters', meterRoutes);

// ─── Error Handling ──────────────────────────────────────────────────────────
app.use(notFoundHandler);
app.use(errorHandler);

// ─── Startup ───────────────────────────────────────────────────────────────
const server = app.listen(env.PORT, async () => {
  logger.info(`🚀 Flock Portal Proxy listening on http://localhost:${env.PORT}`);
  logger.info(`   Portal  : ${env.PORTAL_URL}`);
  logger.info(`   Docs    : http://localhost:${env.PORT}/docs`);
  logger.info(`   Env     : ${env.NODE_ENV}`);

  // Connect to MongoDB — non-blocking. If Mongo is unreachable, cacheService
  // falls through to the portal transparently; the server stays healthy.
  try {
    await db.connect();
  } catch (err) {
    logger.warn(`⚠️  MongoDB unavailable — cache disabled, proxy still operational: ${err.message}`);
  }

  // Pre-warm portal session so the first real request is instant.
  try {
    await authService.login();
    logger.info('✅ Initial portal session established');
  } catch (err) {
    logger.warn(`⚠️  Initial portal login failed — will retry on first request: ${err.message}`);
  }
});

// ─── Graceful Shutdown ─────────────────────────────────────────────────────
async function shutdown(signal) {
  logger.info(`[index] ${signal} received — shutting down gracefully…`);
  try { await authService.logout(); }   catch (_) { /* best-effort */ }
  try { await db.disconnect(); }        catch (_) { /* best-effort */ }

  server.close(() => {
    logger.info('[index] HTTP server closed — exiting');
    process.exit(0);
  });

  // Force-exit if close takes too long (e.g. hanging keep-alive connections)
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));

module.exports = app; // export for testing
