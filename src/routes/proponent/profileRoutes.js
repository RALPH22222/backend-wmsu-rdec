const express = require('express');
const router = express.Router();
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const { getProfile, updateProfile } = require('../../controllers/proponent/proponentProfileController');

// All proponent profile operations require authenticated session
router.use(requireAuth);

// GET /api/profile - Fetch authenticated proponent's profile
router.get('/', getProfile);

// PUT /api/profile - Update authenticated proponent's profile
router.put('/', updateProfile);

module.exports = router;
