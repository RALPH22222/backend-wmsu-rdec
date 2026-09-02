const express = require('express');
const router = express.Router();
const { getHealth, getDbStatus } = require('../controllers/healthController');

router.get('/', getHealth);
router.get('/db', getDbStatus);

module.exports = router;
