const express = require('express');
const router = express.Router();
const reportController = require('../controllers/reportController');
const { authenticate } = require('../middleware/auth');
const { requireRole } = require('../middleware/roles');

// GET /api/reports/weekly?format=excel|csv|pdf&start_date=YYYY-MM-DD&end_date=YYYY-MM-DD
router.get(
  '/weekly',
  authenticate,
  requireRole('admin'),
  reportController.generateWeeklyReport
);

// GET /api/reports/awb/:id?format=excel|csv|pdf
router.get(
  '/awb/:id',
  authenticate,
  requireRole('admin', 'warehouse_employee'),
  reportController.generateAwbReport
);

// GET /api/reports/dushanbe-received?format=excel|csv|pdf|json&awb_id=... | &start_date=&end_date=
router.get(
  '/dushanbe-received',
  authenticate,
  requireRole('admin', 'dushanbe_operator'),
  reportController.generateDushanbeReceivedReport
);

module.exports = router;
