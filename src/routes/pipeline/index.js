const express = require('express');
const router = express.Router();

// Order matters: the evaluator and proponent routers own /my-reviews and /my-proposals; the RPDU router owns the rest.
router.use(require('./evaluatorRoutes'));
router.use(require('./proponentRoutes'));
router.use(require('./rpduRoutes'));

module.exports = router;
