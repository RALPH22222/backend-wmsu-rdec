const express = require('express');
const router = express.Router();
const { getDepartments } = require('../../controllers/common/departmentController');

// GET /api/departments - Retrieve list of all university academic departments
router.get('/', getDepartments);

module.exports = router;
