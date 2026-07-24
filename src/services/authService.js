/**
 * src/services/authService.js
 * ────────────────────────────
 * Manages authentication with the legacy Urja-Ops portal.
 *
 * Responsibilities:
 *  1. Login with env credentials, persist session cookies via portalClient
 *  2. Detect expired sessions (401/403 OR 200-OK-but-HTML-redirect)
 *  3. Auto re-authenticate and retry the original request (up to SESSION_RETRY_LIMIT)
 *  4. Concurrency-safe login: if a login is already in flight, callers await the
 *     same Promise (thundering-herd prevention)
 *  5. Expose session state snapshots for health checks and /api/auth/status
 *
 * Design note:
 *  authService → portalClient (one direction only). portalClient has no auth logic.
 *  This prevents circular imports.
 */

'use strict';

const portalClient = require('../client/portalClient');
const env          = require('../config/env');
const logger       = require('../utils/logger');

// ─── Configuration ─────────────────────────────────────────────────────────
// Adjust these paths once the actual portal endpoint map is confirmed.
const PORTAL_LOGIN_PATH  = '/api/auth/login';
const PORTAL_LOGOUT_PATH = '/api/auth/logout';
const RETRY_LIMIT        = env.SESSION_RETRY_LIMIT;

const CREDENTIALS = {
  username: env.PORTAL_USER,
  password: env.PORTAL_PASS,
};

// ─── Session State ─────────────────────────────────────────────────────────
// Internal mutable state — never exported directly.
const _session = {
  isAuthenticated:  false,
  authenticatedAt:  null,
  username:         null,
  _loginInProgress: false,
  _loginPromise:    null,
};

// ─── Helpers ───────────────────────────────────────────────────────────────

/**
 * Determines whether a portal response signals session expiry.
 * Handles both explicit 401/403 and the common legacy-portal pattern of returning
 * HTTP 200 OK but serving a login HTML page instead of JSON.
 *
 * @param {import('axios').AxiosError} error
 * @returns {boolean}
 */
function isSessionExpired(error) {
  const status = error?.response?.status;
  if (status === 401 || status === 403) return true;

  // Detect silent HTML-redirect: Content-Type text/html + login keywords in body
  const contentType = error?.response?.headers?.['content-type'] ?? '';
  const body        = error?.response?.data ?? '';
  if (
    contentType.includes('text/html') &&
    typeof body === 'string' &&
    (body.toLowerCase().includes('login') || body.toLowerCase().includes('sign-in'))
  ) {
    return true;
  }

  return false;
}

// ─── Core Auth Operations ──────────────────────────────────────────────────

/**
 * Perform a fresh login to the portal.
 *
 * Concurrency-safe: if a login is already in flight, all callers await the same
 * Promise. Only ONE HTTP request is ever sent to the portal per expiry event.
 *
 * @returns {Promise<object>} Portal auth response body
 * @throws  {Error}           code='AUTH_FAILED', statusCode=401|500
 */
async function login() {
  if (_session._loginInProgress && _session._loginPromise) {
    logger.debug('[authService] Login in progress — piggybacking on existing attempt');
    return _session._loginPromise;
  }

  _session._loginInProgress = true;

  _session._loginPromise = (async () => {
    try {
      logger.info('[authService] Attempting portal login', { username: CREDENTIALS.username });

      const response = await portalClient.post(PORTAL_LOGIN_PATH, {
        username: CREDENTIALS.username,
        password: CREDENTIALS.password,
      });

      _session.isAuthenticated = true;
      _session.authenticatedAt = new Date();
      _session.username        = CREDENTIALS.username;

      logger.info('[authService] Login successful', {
        username: _session.username,
        at:       _session.authenticatedAt.toISOString(),
      });

      return response.data;
    } catch (error) {
      _session.isAuthenticated = false;
      _session.authenticatedAt = null;
      _session.username        = null;

      const status  = error.response?.status;
      const message = error.response?.data?.message || error.message;
      logger.error('[authService] Login failed', { status, message });

      const authError     = new Error(`Portal authentication failed: ${message}`);
      authError.code      = 'AUTH_FAILED';
      authError.statusCode = status || 500;
      throw authError;
    } finally {
      _session._loginInProgress = false;
      _session._loginPromise    = null;
    }
  })();

  return _session._loginPromise;
}

/**
 * Log out from the portal and clear the local session state + cookie jar.
 * Best-effort — clears local state even if the portal logout request fails.
 *
 * @returns {Promise<void>}
 */
async function logout() {
  try {
    if (_session.isAuthenticated) {
      await portalClient.post(PORTAL_LOGOUT_PATH, {});
      logger.info('[authService] Logged out from portal');
    }
  } catch (error) {
    logger.warn('[authService] Portal logout request failed (clearing local state anyway)', {
      message: error.message,
    });
  } finally {
    _session.isAuthenticated = false;
    _session.authenticatedAt = null;
    _session.username        = null;

    const jar = portalClient.getCookieJar();
    await jar.removeAllCookies();
    logger.debug('[authService] Cookie jar cleared');
  }
}

/**
 * Wrap any portal call in a session-guarded retry loop.
 *
 * Usage:
 *   const data = await authService.withSession(() => portalClient.get('/api/meters'));
 *
 * Flow:
 *  1. Ensure authenticated (login if not).
 *  2. Execute fn().
 *  3. On session-expired error → re-authenticate → retry (up to RETRY_LIMIT).
 *  4. On non-session error → propagate immediately.
 *  5. On retry exhaustion → throw SESSION_REFRESH_EXHAUSTED (503).
 *
 * @template T
 * @param {() => Promise<T>} fn  Async factory that performs one portal request
 * @returns {Promise<T>}
 */
async function withSession(fn) {
  if (!_session.isAuthenticated) {
    await login();
  }

  let attempt = 0;

  while (attempt <= RETRY_LIMIT) {
    try {
      return await fn();
    } catch (error) {
      attempt++;

      if (isSessionExpired(error) && attempt <= RETRY_LIMIT) {
        logger.warn(
          `[authService] Session expired — re-authenticating (attempt ${attempt}/${RETRY_LIMIT})`
        );
        _session.isAuthenticated = false;
        await login();
        continue;
      }

      if (attempt > RETRY_LIMIT) {
        const retryError        = new Error(
          `Portal request failed after ${RETRY_LIMIT} re-auth attempts: ${error.message}`
        );
        retryError.code         = 'SESSION_REFRESH_EXHAUSTED';
        retryError.statusCode   = 503;
        throw retryError;
      }

      throw error;
    }
  }
}

/**
 * Returns a safe, non-sensitive snapshot of the current session state.
 * Safe to expose via API — no credentials included.
 *
 * @returns {{ isAuthenticated: boolean, username: string|null, authenticatedAt: string|null }}
 */
function getSessionStatus() {
  return {
    isAuthenticated: _session.isAuthenticated,
    username:        _session.username,
    authenticatedAt: _session.authenticatedAt
      ? _session.authenticatedAt.toISOString()
      : null,
  };
}

module.exports = { login, logout, withSession, getSessionStatus };
