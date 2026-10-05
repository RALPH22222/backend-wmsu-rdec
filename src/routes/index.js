const express = require('express');
const router = express.Router();

// 1. Common / Shared Routes
const healthRoutes = require('./common/healthRoutes');
const departmentRoutes = require('./common/departmentRoutes');
const legalRoutes = require('./common/legalRoutes');

// 2. Proponent Domain Routes
const proponentProfileRoutes = require('./proponent/profileRoutes');

// ==============================================================================
// Route Mounts
// ==============================================================================

// Shared / Core
router.use('/health', healthRoutes);
router.use('/departments', departmentRoutes);
router.use('/legal', legalRoutes);

// Proponent Module
router.use('/profile', proponentProfileRoutes);

// Future Domain Mounts:
// router.use('/rpdu', rpduRoutes);
// router.use('/admin', adminRoutes);
// router.use('/evaluator', evaluatorRoutes);

module.exports = router;
