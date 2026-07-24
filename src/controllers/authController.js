/**
 * src/controllers/authController.js
 * ────────────────────────────────────
 * HTTP request handlers for authentication endpoints.
 *
 * Separation of concerns:
 *  • routes/auth.js  — declares paths and HTTP verbs only.
 *  • authController  — handles req/res, delegates to authService for logic.
 *  • authService     — owns all portal session state and retry logic.
 *
 * All handlers are async; express-async-errors forwards thrown errors to
 * the central error handler without explicit try/catch blocks.
 */

'use strict';

const authService = require('../services/authService');

// ─── Handlers ─────────────────────────────────────────────────────────────

/**
 * POST /api/auth/login
 * Triggers a fresh login to the portal using stored credentials.
 * Safe to call even when already authenticated — will re-authenticate.
 */
async function login(req, res) {
  const data = await authService.login();
  res.success(
    { session: authService.getSessionStatus(), portalResponse: data },
    { statusCode: 200, meta: { action: 'login' } }
  );
}

/**
 * POST /api/auth/logout
 * Clears the portal session and wipes the shared cookie jar.
 */
async function logout(req, res) {
  await authService.logout();
  res.success(
    { session: authService.getSessionStatus() },
    { statusCode: 200, meta: { action: 'logout' } }
  );
}

/**
 * GET /api/auth/status
 * Returns the current session snapshot — no credentials included.
 */
function getStatus(req, res) {
  res.success({ session: authService.getSessionStatus() });
}

module.exports = { login, logout, getStatus };
