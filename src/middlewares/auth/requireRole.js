const supabase = require('../../config/supabase');

/**
 * After requireAuth: loads the caller's row from public.users and allows only the given roles.
 * Pipeline tables have RLS with no policies, so handlers must use req.db (the service-role client).
 */
const requireRole = (...roles) => async (req, res, next) => {
  try {
    if (!supabase.admin) {
      return res.status(503).json({ success: false, message: 'This feature needs the backend service role key.' });
    }
    const { data, error } = await supabase.admin.from('users').select('role, department_id, is_rpdu_head').eq('id', req.user.id).maybeSingle();
    if (error) throw error;
    if (!data || !roles.includes(data.role)) {
      return res.status(403).json({ success: false, message: `${roles.join(' or ')} access required.` });
    }
    req.db = supabase.admin;
    req.role = data.role;
    req.departmentId = data.department_id;
    req.isRpduHead = data.is_rpdu_head === true;
    next();
  } catch (error) { next(error); }
};

module.exports = { requireRole };
