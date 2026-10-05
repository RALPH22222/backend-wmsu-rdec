const supabase = require('../../config/supabase');

/**
 * Controller for retrieving and managing legal documents & user agreements
 * Accessible for public registration and authenticated users
 */

// Get all active legal documents
const getActiveLegalDocuments = async (req, res, next) => {
  try {
    const { data, error } = await supabase
      .from('legal_documents')
      .select('id, type, title, version, content, effective_date, updated_at')
      .eq('is_active', true);

    if (error) {
      return res.status(500).json({
        success: false,
        message: 'Failed to retrieve legal documents',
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

// Get a specific active legal document by type (e.g. TERMS_OF_SERVICE, PRIVACY_POLICY)
const getLegalDocumentByType = async (req, res, next) => {
  try {
    const { type } = req.params;
    const normalizedType = type.toUpperCase();

    const { data, error } = await supabase
      .from('legal_documents')
      .select('id, type, title, version, content, effective_date, updated_at')
      .eq('type', normalizedType)
      .eq('is_active', true)
      .maybeSingle();

    if (error) {
      return res.status(500).json({
        success: false,
        message: `Failed to retrieve ${normalizedType} document`,
        error: error.message
      });
    }

    if (!data) {
      return res.status(404).json({
        success: false,
        message: `Active document for ${normalizedType} not found`
      });
    }

    return res.json({
      success: true,
      data
    });
  } catch (err) {
    next(err);
  }
};

// Record an agreement for an authenticated user
const recordUserAgreement = async (req, res, next) => {
  try {
    const { userId, documentId } = req.body;

    if (!userId || !documentId) {
      return res.status(400).json({
        success: false,
        message: 'Both userId and documentId are required'
      });
    }

    const { data, error } = await supabase
      .from('user_agreements')
      .upsert(
        {
          user_id: userId,
          document_id: documentId,
          agreed_at: new Date().toISOString()
        },
        { onConflict: 'user_id, document_id' }
      )
      .select()
      .single();

    if (error) {
      return res.status(500).json({
        success: false,
        message: 'Failed to record user agreement',
        error: error.message
      });
    }

    return res.status(201).json({
      success: true,
      message: 'Agreement recorded successfully',
      data
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getActiveLegalDocuments,
  getLegalDocumentByType,
  recordUserAgreement
};
