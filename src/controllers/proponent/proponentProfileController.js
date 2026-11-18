/**
 * Valid values for PostgreSQL enum sex_type
 */
const VALID_SEX_TYPES = ['MALE', 'FEMALE', 'OTHER', 'PREFER_NOT_TO_SAY'];

/**
 * Controller for retrieving authenticated proponent's profile
 */
const getProfile = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const client = req.scopedSupabase;

    // Fetch user profile from public.users with joined department
    let { data: profile, error } = await client
      .from('users')
      .select('id, first_name, middle_name, last_name, suffix, email, contact_number, department_id, sex, role, is_rpdu_head, is_temporary_evaluator, evaluator_closes_at, evaluator_reopened_at, created_at, is_eligible_to_submit, departments:department_id(id, name)')
      .eq('id', userId)
      .maybeSingle();

    if (error) {
      return res.status(500).json({
        success: false,
        message: 'Error fetching user profile',
        error: error.message
      });
    }

    // If profile row doesn't exist yet, self-heal by creating from auth metadata
    if (!profile) {
      const meta = req.user.user_metadata || {};
      const newProfile = {
        id: userId,
        email: req.user.email,
        first_name: meta.first_name || '',
        middle_name: meta.middle_name || null,
        last_name: meta.last_name || '',
        suffix: meta.suffix || null,
        contact_number: meta.contact_number || null,
        department_id: meta.department_id ? parseInt(meta.department_id) : null,
        sex: VALID_SEX_TYPES.includes(meta.sex) ? meta.sex : null,
      };

      const { data: inserted, error: insertErr } = await client
        .from('users')
        .insert(newProfile)
        .select('id, first_name, middle_name, last_name, suffix, email, contact_number, department_id, sex, role, is_rpdu_head, created_at, is_eligible_to_submit, departments:department_id(id, name)')
        .single();

      if (!insertErr && inserted) {
        profile = inserted;
      } else {
        // Fallback to minimal object if insert is restricted
        profile = {
          ...newProfile,
          role: 'PROPONENT',
          departments: null
        };
      }
    } else if (profile && !profile.sex) {
      // If profile exists but sex is null (e.g. omitted by DB register trigger), populate from auth metadata
      const metaSex = req.user.user_metadata?.sex;
      if (metaSex && VALID_SEX_TYPES.includes(String(metaSex).toUpperCase())) {
        profile.sex = String(metaSex).toUpperCase();
        // Persist to public.users
        client.from('users').update({ sex: profile.sex }).eq('id', userId).then();
      }
    }

    return res.json({
      success: true,
      data: { ...profile, portal_access: req.portalAccess }
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Controller for updating authenticated proponent's profile
 */
const updateProfile = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const client = req.scopedSupabase;
    const {
      first_name,
      middle_name,
      last_name,
      suffix,
      sex,
      contact_number,
      department_id
    } = req.body;

    // Strict validation
    if (!first_name || typeof first_name !== 'string' || !first_name.trim()) {
      return res.status(400).json({
        success: false,
        message: 'First name is required'
      });
    }

    if (!last_name || typeof last_name !== 'string' || !last_name.trim()) {
      return res.status(400).json({
        success: false,
        message: 'Last name is required'
      });
    }

    if (first_name.trim().length > 50 || last_name.trim().length > 50) {
      return res.status(400).json({
        success: false,
        message: 'First name and last name must not exceed 50 characters'
      });
    }

    // Validate sex enum if provided
    let normalizedSex = null;
    if (sex !== undefined && sex !== null && sex !== '') {
      const upperSex = String(sex).toUpperCase().trim();
      if (!VALID_SEX_TYPES.includes(upperSex)) {
        return res.status(400).json({
          success: false,
          message: `Invalid sex value. Must be one of: ${VALID_SEX_TYPES.join(', ')}`
        });
      }
      normalizedSex = upperSex;
    }

    // Validate department_id if provided
    let normalizedDeptId = null;
    if (department_id !== undefined && department_id !== null && department_id !== '') {
      const parsedId = parseInt(department_id, 10);
      if (isNaN(parsedId)) {
        return res.status(400).json({
          success: false,
          message: 'department_id must be a valid integer'
        });
      }
      normalizedDeptId = parsedId;
    }

    // Clean payload strictly adhering to schema.sql
    const updates = {
      first_name: first_name.trim(),
      middle_name: middle_name && typeof middle_name === 'string' && middle_name.trim() ? middle_name.trim() : null,
      last_name: last_name.trim(),
      suffix: suffix && typeof suffix === 'string' && suffix.trim() ? suffix.trim() : null,
      sex: normalizedSex,
      contact_number: contact_number && typeof contact_number === 'string' && contact_number.trim() ? contact_number.trim() : null,
      department_id: normalizedDeptId
    };

    const { data: updatedProfile, error: updateErr } = await client
      .from('users')
      .update(updates)
      .eq('id', userId)
      .select('id, first_name, middle_name, last_name, suffix, email, contact_number, department_id, sex, role, is_rpdu_head, created_at, is_eligible_to_submit, departments:department_id(id, name)')
      .single();

    if (updateErr) {
      return res.status(500).json({
        success: false,
        message: 'Failed to update profile in database',
        error: updateErr.message
      });
    }

    return res.json({
      success: true,
      message: 'Profile updated successfully',
      data: updatedProfile
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getProfile,
  updateProfile
};
