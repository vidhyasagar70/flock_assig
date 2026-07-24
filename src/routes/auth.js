/**
 * src/routes/auth.js
 * ───────────────────
 * Pure routing layer — declares paths and HTTP verbs only.
 * All handler logic lives in src/controllers/authController.js
 *
 * Routes:
 *   POST  /api/auth/login   — Trigger a fresh portal login
 *   POST  /api/auth/logout  — Clear portal session
 *   GET   /api/auth/status  — Current session state
 */

'use strict';

const { Router } = require('express');
const ctrl       = require('../controllers/authController');

const router = Router();

router.post('/login',  ctrl.login);
router.post('/logout', ctrl.logout);
router.get('/status',  ctrl.getStatus);

module.exports = router;
