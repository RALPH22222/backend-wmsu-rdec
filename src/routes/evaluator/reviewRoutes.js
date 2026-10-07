const express = require('express');
const supabase = require('../../config/supabase');
const { requireAuth } = require('../../middlewares/auth/requireAuth');

const router = express.Router();

router.get('/', requireAuth, async (req, res, next) => {
  try {
    if (!supabase.admin) return res.status(503).json({ success: false, message: 'Evaluator reviews need the backend service role key.' });
    const db = supabase.admin;
    const { data: reviews, error } = await db.from('technical_reviews')
      .select('id,detailed_proposal_id,assessment_file_url,action_sheet_url,status,created_at,updated_at')
      .eq('evaluator_id', req.user.id)
      .order('created_at', { ascending: false });
    if (error) throw error;
    if (!reviews.length) return res.json({ success: true, data: [] });

    const { data: details, error: detailError } = await db.from('detailed_proposals')
      .select('id,concept_proposal_id,detailed_file_url')
      .in('id', reviews.map((review) => review.detailed_proposal_id));
    if (detailError) throw detailError;
    const { data: concepts, error: conceptError } = await db.from('concept_proposals')
      .select('id,title')
      .in('id', details.map((detail) => detail.concept_proposal_id));
    if (conceptError) throw conceptError;

    const detailsById = new Map(details.map((detail) => [detail.id, detail]));
    const titlesById = new Map(concepts.map((concept) => [concept.id, concept.title]));
    res.json({ success: true, data: reviews.map((review) => {
      const detail = detailsById.get(review.detailed_proposal_id);
      return {
        ...review,
        proposal_title: titlesById.get(detail?.concept_proposal_id) || 'Untitled proposal',
        detailed_file_url: detail?.detailed_file_url || null,
      };
    }) });
  } catch (error) { next(error); }
});

module.exports = router;
