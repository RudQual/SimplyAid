const express = require('express');
const { query } = require('express-validator');
const { protect, authorize } = require('../middleware/auth');
const { validate } = require('../middleware/security');
const { getRestockPlan } = require('../controllers/restockController');

const router = express.Router();
router.use(protect);
router.use(authorize('doctor', 'manager'));

router.get('/', validate([
  query('leadDays').optional().isInt({ min: 0, max: 60 }).withMessage('Delivery time must be 0 to 60 days'),
  query('coverDays').optional().isInt({ min: 7, max: 180 }).withMessage('An order must last 7 to 180 days'),
  query('department').optional().isMongoId().withMessage('Invalid department')
]), getRestockPlan);

module.exports = router;
