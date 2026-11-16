const express = require('express');
const router = express.Router();

// Order matters: the evaluator and proponent routers own /my-reviews and /my-proposals; the RPDU router owns the rest.
router.use(require('./evaluatorRoutes'));
router.use(require('./proponentRoutes'));
// Per-route guards inside each of these; they must stay ahead of rpduRoutes, whose blanket guard would 403 a proponent.
router.use(require('./postApprovalRoutes'));
router.use(require('./documentCheckRoutes'));
router.use(require('./revisionLogRoutes'));
router.use(require('./rpduRoutes'));

module.exports = router;
