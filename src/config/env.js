/**
 * src/config/env.js
 * ──────────────────
 * Single source of truth for all environment configuration.
 *
 * Uses `envalid` to:
 *  • Validate every required variable is present at process start.
 *  • Provide typed accessors (port(), str(), num()) — no more parseInt() scattered everywhere.
 *  • Fail FAST with a clear, human-readable error before the server even binds to a port.
 *
 * Import this module instead of reading `process.env` directly anywhere else.
 *
 * Usage:
 *   const env = require('./config/env');
 *   env.PORT          // number
 *   env.PORTAL_URL    // string
 */

'use strict';

// Load .env file before envalid reads process.env
require('dotenv').config();

const { cleanEnv, str, port, num, makeValidator } = require('envalid');

// ─── Custom validators ──────────────────────────────────────────────────────

/** Validates LOG_LEVEL is one of the accepted Winston log levels */
const logLevel = makeValidator((val) => {
  const valid = ['debug', 'info', 'warn', 'error'];
  if (!valid.includes(val)) {
    throw new Error(`LOG_LEVEL must be one of: ${valid.join(', ')}`);
  }
  return val;
});

/** Validates NODE_ENV */
const nodeEnv = makeValidator((val) => {
  const valid = ['development', 'production', 'test'];
  if (!valid.includes(val)) {
    throw new Error(`NODE_ENV must be one of: ${valid.join(', ')}`);
  }
  return val;
});

// ─── Validated config ───────────────────────────────────────────────────────

const env = cleanEnv(process.env, {
  // Server
  PORT:     port({ default: 3000,         desc: 'Express listen port' }),
  NODE_ENV: nodeEnv({ default: 'development', desc: 'Runtime environment' }),

  // MongoDB
  MONGO_URI: str({
    default: 'mongodb://localhost:27017/flock_portal',
    desc:    'Mongoose connection string',
  }),

  // Legacy Portal
  PORTAL_URL:  str({ desc: 'Base URL of the Urja-Ops legacy portal (no trailing slash)' }),
  PORTAL_USER: str({ desc: 'Portal login username / email' }),
  PORTAL_PASS: str({ desc: 'Portal login password' }),

  // Session management
  SESSION_RETRY_LIMIT: num({
    default: 3,
    desc:    'Max re-authentication attempts before surfacing 503',
  }),
  PORTAL_TIMEOUT_MS: num({
    default: 10_000,
    desc:    'Per-request HTTP timeout to the legacy portal (milliseconds)',
  }),

  // Cache
  CACHE_TTL_SECONDS: num({
    default: 900,
    desc:    'Seconds before a cached Meter document is considered stale (default 15 min)',
  }),

  // Logging
  LOG_LEVEL: logLevel({ default: 'info', desc: 'Winston log level' }),
});

module.exports = env;
