const express = require('express');
const router = express.Router();
const { getHealth, getDbStatus } = require('../../controllers/common/healthController');

// GET /api/health - Server health ping
router.get('/', getHealth);

// GET /api/health/db - Supabase database connection test
router.get('/db', getDbStatus);

module.exports = router;
