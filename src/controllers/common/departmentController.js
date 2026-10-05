const supabase = require('../../config/supabase');

/**
 * Controller for retrieving academic departments
 * Accessible across all roles and public registration
 */
const getDepartments = async (req, res, next) => {
  try {
    const { data, error } = await supabase
      .from('departments')
      .select('id, name')
      .order('name', { ascending: true });

    if (error) {
      return res.status(500).json({
        success: false,
        message: 'Failed to retrieve departments',
        error: error.message
      });
    }

    return res.json({
      success: true,
      data: data || []
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getDepartments
};
