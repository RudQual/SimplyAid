const mongoose = require('mongoose');
const { ApiError, departmentIdOf } = require('./http');
const { COMPANY_WIDE } = require('../config/roles');

const isCompanyWide = (req) => COMPANY_WIDE.includes(req.user.role);
const isAdmin = (req) => req.user.role === 'admin';

/**
 * Managers may only change kits that belong to their own department.
 * Admins and doctors may change any kit in their company.
 */
const assertCanManageKit = (req, box) => {
  if (isCompanyWide(req)) return;
  if (req.user.role === 'manager') {
    const dept = departmentIdOf(req);
    const boxDept = box.department && (box.department._id || box.department);
    if (dept && boxDept && String(dept) === String(boxDept)) return;
    throw ApiError.forbidden('Managers can only manage kits in their own department');
  }
  throw ApiError.forbidden();
};

// An id that no department has, so searching for it finds nothing.
const NO_DEPARTMENT = new mongoose.Types.ObjectId('000000000000000000000000');

/**
 * The department a manager is limited to, or null for roles without that limit.
 * Callers read null as "everything", so a manager who has no department yet
 * gets an id that matches nothing.
 */
const departmentScope = (req) => {
  if (req.user.role !== 'manager') return null;
  return departmentIdOf(req) || NO_DEPARTMENT;
};

module.exports = { isCompanyWide, isAdmin, assertCanManageKit, departmentScope };
