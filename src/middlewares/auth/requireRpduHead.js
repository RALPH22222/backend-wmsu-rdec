const rules = require('../../services/pipelineRules');

/**
 * After requireRole: allows only callers who act as the RPDU Head (ADMIN, or RPDU with users.is_rpdu_head).
 * Guards steps 7.1 (assign/remove evaluators) and 7.6 (revision cross-check).
 */
const requireRpduHead = (message) => (req, res, next) => (
  rules.actsAsRpduHead({ role: req.role, isRpduHead: req.isRpduHead })
    ? next()
    : res.status(403).json({ success: false, message })
);

module.exports = { requireRpduHead };
