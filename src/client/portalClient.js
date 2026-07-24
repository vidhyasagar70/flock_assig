/**
 * src/client/portalClient.js
 * ───────────────────────────
 * Low-level HTTP client for the legacy Urja-Ops portal.
 *
 * Features:
 *  • Persistent cookie jar (tough-cookie) — maintains portal session across requests
 *    exactly like a browser tab staying logged in.
 *  • axios-retry — automatic retry on transient network errors and 5xx responses
 *    with exponential backoff (1s → 2s → 4s). Does NOT retry 401/403 — those
 *    are handled by authService.withSession().
 *  • Configurable timeout & base URL via src/config/env.js
 *  • Request/response logging at debug level with requestId correlation
 */

'use strict';

const axios         = require('axios');
const axiosRetry    = require('axios-retry').default ?? require('axios-retry');
const { wrapper }   = require('axios-cookiejar-support');
const { CookieJar } = require('tough-cookie');
const env           = require('../config/env');
const logger        = require('../utils/logger');

// ─── Singleton Cookie Jar ──────────────────────────────────────────────────
// One shared jar → all requests from this module share the same session cookies.
const cookieJar = new CookieJar();

// ─── Axios Instance ────────────────────────────────────────────────────────
const portalAxios = wrapper(
  axios.create({
    baseURL:         env.PORTAL_URL,
    timeout:         env.PORTAL_TIMEOUT_MS,
    jar:             cookieJar,
    withCredentials: true,
    headers: {
      'Content-Type': 'application/json',
      Accept:         'application/json, text/html, */*',
      'User-Agent':   'FlockPortalProxy/1.0',
    },
  })
);

// ─── Retry Configuration ───────────────────────────────────────────────────
// Retry on network errors and gateway errors from the legacy portal.
// NEVER retry 401/403 — those signal session expiry and are handled upstream
// by authService.withSession(), which re-authenticates and retries the whole call.
axiosRetry(portalAxios, {
  retries: 3,

  // Exponential backoff: attempt 1 → 1 s, attempt 2 → 2 s, attempt 3 → 4 s
  retryDelay: (retryCount) => {
    const delay = axiosRetry.exponentialDelay(retryCount);
    logger.debug(`[portalClient] Retry attempt ${retryCount} — waiting ${delay}ms`);
    return delay;
  },

  retryCondition: (error) => {
    const status = error.response?.status;

    // Do NOT retry auth errors — authService handles those
    if (status === 401 || status === 403) return false;

    // Retry on network-level errors (ECONNRESET, ETIMEDOUT, ECONNREFUSED, …)
    if (axiosRetry.isNetworkError(error)) return true;

    // Retry on bad-gateway / service-unavailable from the portal
    if (status === 502 || status === 503 || status === 504) return true;

    return false;
  },

  onRetry: (retryCount, error, requestConfig) => {
    logger.warn('[portalClient] Retrying portal request', {
      attempt:  retryCount,
      url:      requestConfig.url,
      status:   error.response?.status,
      message:  error.message,
    });
  },
});

// ─── Request Interceptor (logging) ────────────────────────────────────────
portalAxios.interceptors.request.use(
  (config) => {
    logger.debug(`→ ${config.method?.toUpperCase()} ${config.baseURL}${config.url}`, {
      params: config.params,
    });
    return config;
  },
  (error) => Promise.reject(error)
);

// ─── Response Interceptor (logging) ───────────────────────────────────────
// The actual 401 → re-auth retry loop lives in authService.js to avoid a
// circular dependency. We log here and re-throw for upstream handling.
portalAxios.interceptors.response.use(
  (response) => {
    logger.debug(
      `← ${response.status} ${response.config.method?.toUpperCase()} ${response.config.url}`
    );
    return response;
  },
  (error) => {
    const status  = error.response?.status;
    const url     = error.config?.url;
    const attempt = error.config?.['axios-retry']?.retryCount ?? 0;
    logger.warn(`← ${status ?? 'ERR'} ${url}`, {
      message: error.message,
      attempt,
    });
    return Promise.reject(error);
  }
);

// ─── Public API ───────────────────────────────────────────────────────────

/**
 * GET a resource from the legacy portal.
 * @param {string} path  - Path relative to PORTAL_URL
 * @param {object} [params] - Query string parameters
 */
async function get(path, params = {}) {
  return portalAxios.get(path, { params });
}

/**
 * POST data to the legacy portal.
 * @param {string} path
 * @param {object} [body]
 * @param {object} [config] - Extra axios config
 */
async function post(path, body = {}, config = {}) {
  return portalAxios.post(path, body, config);
}

/**
 * PUT data to the legacy portal.
 * @param {string} path
 * @param {object} [body]
 */
async function put(path, body = {}) {
  return portalAxios.put(path, body);
}

/**
 * DELETE a resource on the legacy portal.
 * @param {string} path
 */
async function del(path) {
  return portalAxios.delete(path);
}

/** Returns the shared cookie jar (for authService to clear on logout). */
function getCookieJar() {
  return cookieJar;
}

/** Returns the raw axios instance (for advanced use cases e.g. streaming). */
function getAxiosInstance() {
  return portalAxios;
}

module.exports = { get, post, put, del, getCookieJar, getAxiosInstance };
