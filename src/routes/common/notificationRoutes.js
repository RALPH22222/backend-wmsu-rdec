const router = require('express').Router();
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const { requireRole } = require('../../middlewares/auth/requireRole');
const { listNotifications, markNotificationsRead } = require('../../services/notifications');

router.use(requireAuth, requireRole('PROPONENT', 'RPDU', 'ADMIN', 'EVALUATOR'));
const context = (req) => ({ userId: req.user.id, role: req.role, submissionCallId: req.portalAccess?.submissionCallId });
router.get('/', async (req, res, next) => {
  try { res.json({ success: true, data: await listNotifications(req.db, context(req)) }); } catch (error) { next(error); }
});
router.post('/read', async (req, res, next) => {
  try { res.json({ success: true, data: await markNotificationsRead(req.db, context(req), req.body?.ids) }); } catch (error) { next(error); }
});
module.exports = router;
