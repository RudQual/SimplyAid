const { restockPlan } = require('../services/restockService');
const { departmentScope } = require('../utils/access');
const { companyIdOf, qs } = require('../utils/http');

// @route GET /api/restock?leadDays&coverDays&department
exports.getRestockPlan = async (req, res) => {
  const plan = await restockPlan(companyIdOf(req), {
    departmentId: departmentScope(req) || qs(req.query.department),
    leadDays: Number(qs(req.query.leadDays) ?? 7),
    coverDays: Number(qs(req.query.coverDays) ?? 30)
  });
  res.json({ success: true, data: plan });
};
