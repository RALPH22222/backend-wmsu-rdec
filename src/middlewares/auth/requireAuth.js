const supabase = require('../../config/supabase');
const { createClient } = require('@supabase/supabase-js');
const { getPortalAccess } = require('../../utils/portalAccess');

/**
 * Creates a scoped Supabase client with the user's JWT so RLS policies (auth.uid() = id) apply
 */
const getScopedSupabase = (token) => {
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
    global: {
      headers: {
        Authorization: `Bearer ${token}`
      }
    }
  });
};

const createAuthMiddleware = ({ enforceCallWindow = true } = {}) => async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        message: 'Authorization header missing or invalid format. Expected Bearer token.'
      });
    }

    const token = authHeader.split(' ')[1];
    if (!token) {
      return res.status(401).json({
        success: false,
        message: 'Access token is required.'
      });
    }

    const { data: { user }, error } = await supabase.auth.getUser(token);

    if (error || !user) {
      return res.status(401).json({
        success: false,
        message: 'Invalid or expired session token.',
        error: error?.message
      });
    }

    req.user = user;
    req.accessToken = token;
    req.scopedSupabase = getScopedSupabase(token);
    if (enforceCallWindow) {
      req.portalAccess = await getPortalAccess(supabase.admin || req.scopedSupabase, user.id);
      if (!req.portalAccess.allowed) {
        const closedEvaluator = req.portalAccess.role === 'EVALUATOR';
        return res.status(403).json({
          success: false,
          code: closedEvaluator ? 'EVALUATOR_ACCOUNT_CLOSED' : 'CALL_WINDOW_ACCESS_DENIED',
          message: req.portalAccess.reason || 'Sign-in is available to eligible proponents during an open call, or to proponents with an existing submission in a closed window.',
        });
      }
    }
    next();
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: 'Authentication internal error',
      error: err.message
    });
  }
};

/** Standard portal auth also checks call-window access. External funding requests use account auth only. */
const requireAuth = createAuthMiddleware();
const requireAuthWithoutCallWindow = createAuthMiddleware({ enforceCallWindow: false });

/**
 * Optional authentication middleware: attaches req.scopedSupabase if Bearer token present, but does not block if absent.
 */
const optionalAuth = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.split(' ')[1];
      if (token) {
        const { data: { user } } = await supabase.auth.getUser(token);
        if (user) {
          req.user = user;
          req.accessToken = token;
          req.scopedSupabase = getScopedSupabase(token);
        }
      }
    }
    next();
  } catch (err) {
    next();
  }
};

module.exports = {
  requireAuth,
  requireAuthWithoutCallWindow,
  optionalAuth,
  getScopedSupabase
};
