/**
 * src/db/connection.js
 * ─────────────────────
 * Mongoose connection manager.
 *
 * • Single shared connection (Mongoose default pool).
 * • Logs connection lifecycle events via Winston.
 * • Exports connect() / disconnect() / getStatus() so index.js controls the lifecycle.
 * • Safe to call connect() multiple times — idempotent (Mongoose guards re-connections).
 */

'use strict';

const mongoose = require('mongoose');
const env      = require('../config/env');
const logger   = require('../utils/logger');

const CONNECTION_OPTIONS = {
  serverSelectionTimeoutMS: 5_000,
  socketTimeoutMS:          45_000,
  maxPoolSize:              10,
};

// ─── Lifecycle Event Listeners ─────────────────────────────────────────────
mongoose.connection.on('connected',    () => logger.info(`[db] MongoDB connected → ${sanitiseUri(env.MONGO_URI)}`));
mongoose.connection.on('disconnected', () => logger.warn('[db] MongoDB disconnected'));
mongoose.connection.on('reconnected',  () => logger.info('[db] MongoDB reconnected'));
mongoose.connection.on('error',  (err) => logger.error('[db] MongoDB connection error', { message: err.message }));

// ─── Helpers ───────────────────────────────────────────────────────────────

/** Strips credentials from URI for safe logging. */
function sanitiseUri(uri) {
  try {
    const u = new URL(uri);
    u.password = '***';
    u.username = '***';
    return u.toString();
  } catch {
    return uri;
  }
}

// ─── Public API ───────────────────────────────────────────────────────────

async function connect() {
  if (mongoose.connection.readyState !== 0) return;
  await mongoose.connect(env.MONGO_URI, CONNECTION_OPTIONS);
}

async function disconnect() {
  await mongoose.connection.close();
  logger.info('[db] MongoDB connection closed');
}

function getStatus() {
  const states = ['disconnected', 'connected', 'connecting', 'disconnecting'];
  return states[mongoose.connection.readyState] ?? 'uninitialized';
}

module.exports = { connect, disconnect, getStatus };
