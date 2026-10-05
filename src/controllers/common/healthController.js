const supabase = require('../../config/supabase');

/**
 * Controller to check basic server health
 */
const getHealth = (req, res) => {
  res.json({
    status: 'online',
    message: 'WMSU-RDEC Backend API is running smoothly',
    timestamp: new Date().toISOString()
  });
};

/**
 * Controller to check database connection status
 */
const getDbStatus = async (req, res, next) => {
  try {
    const { data, error, status } = await supabase
      .from('users')
      .select('*')
      .limit(1);

    if (error && error.code !== '42P01' && error.code !== 'PGRST204') {
      return res.status(status || 500).json({
        connected: false,
        message: 'Supabase query returned an error',
        error: error
      });
    }

    return res.json({
      connected: true,
      message: 'Successfully connected to Supabase database!',
      supabaseUrl: process.env.SUPABASE_URL,
      status: status
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getHealth,
  getDbStatus
};
