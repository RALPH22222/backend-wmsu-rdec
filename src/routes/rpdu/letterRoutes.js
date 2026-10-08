const express = require('express');
const crypto = require('node:crypto');
const supabase = require('../../config/supabase');
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const { CODES, fullName, renderLetter } = require('../../services/letterTemplates');
const { clearanceProblem } = require('../../services/technicalClearance');

const router = express.Router();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail = (status, message) => Object.assign(new Error(message), { status });
const todayInManila = () => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const part = (type) => parts.find((item) => item.type === type).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
};
const digest = (html) => crypto.createHash('sha256').update(html).digest('hex');
const cleanName = (value) => typeof value === 'string' ? value.trim() : '';
const cleanSignature = (value) => {
  if (!value) return '';
  if (typeof value !== 'string' || value.length > 50000 || !/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(value)) {
    throw fail(400, 'Each signature must be a PNG or JPEG image smaller than 50 KB.');
  }
  return value;
};
const client = () => {
  // The service-role client is created at startup, so .env changes require a restart.
  if (!supabase.admin) throw fail(503, 'Letter issuance needs the backend service role key.');
  return supabase.admin;
};
const rows = async (query) => {
  const { data, error } = await query;
  if (error) throw fail(503, `Unable to read letter records: ${error.message}`);
  return data || [];
};
const single = async (query) => {
  const { data, error } = await query;
  if (error) throw fail(503, `Unable to read letter records: ${error.message}`);
  return data;
};

router.use(requireAuth);

router.get('/mine', async (req, res, next) => {
  try {
    const { templateCode } = req.query;
    if (templateCode && !Object.values(CODES).includes(templateCode)) throw fail(400, 'Unknown letter template.');
    let query = client().from('official_letters')
      .select('id,concept_proposal_id,template_code,template_variables,letter_date,issued_at')
      .eq('recipient_id', req.user.id)
      .order('issued_at', { ascending: false });
    if (templateCode) query = query.eq('template_code', templateCode);
    res.json({ success: true, data: await rows(query) });
  } catch (error) { next(error); }
});

router.get('/mine/:id', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) throw fail(400, 'Invalid letter ID.');
    const letter = await single(client().from('official_letters')
      .select('id,rendered_html,template_variables')
      .eq('id', req.params.id)
      .eq('recipient_id', req.user.id)
      .maybeSingle());
    if (!letter) throw fail(404, 'Issued letter not found.');
    res.json({ success: true, data: letter });
  } catch (error) { next(error); }
});

router.use(async (req, res, next) => {
  try {
    const db = client();
    const user = await single(db.from('users').select('role').eq('id', req.user.id).maybeSingle());
    if (!user || !['RPDU', 'ADMIN'].includes(user.role)) throw fail(403, 'RPDU or Admin access required.');
    req.lettersDb = db;
    next();
  } catch (error) { next(error); }
});

router.get('/sources', async (req, res, next) => {
  try {
    const db = req.lettersDb;
    // ponytail: Latest 200 proposals; add server-side search if this queue grows.
    const screenings = await rows(db.from('preliminary_screenings').select('proposal_id,decision,rejection_reason,reviewed_at').order('reviewed_at', { ascending: false }).limit(200));
    if (!screenings.length) return res.json({ success: true, data: [] });
    const screenedIds = screenings.map((item) => item.proposal_id);
    const [concepts, details, reviews, issued, revisions, clearances] = await Promise.all([
      rows(db.from('concept_proposals').select('id,title,proponent_id').in('id', screenedIds)),
      rows(db.from('detailed_proposals').select('id,concept_proposal_id,detailed_file_url').in('concept_proposal_id', screenedIds)),
      rows(db.from('technical_reviews').select('id,detailed_proposal_id,evaluator_id,status,assessment_file_url,action_sheet_url,updated_at')),
      rows(db.from('official_letters').select('concept_proposal_id,template_code,recipient_id').in('concept_proposal_id', screenedIds)),
      rows(db.from('proposal_revisions').select('id,detailed_proposal_id,revision_number,revised_file_url,revision_history_file_url,submitted_at').order('revision_number', { ascending: false }).order('submitted_at', { ascending: false }).order('id', { ascending: false })),
      rows(db.from('technical_clearances').select('detailed_proposal_id')),
    ]);
    const personIds = [...new Set([...concepts.map((item) => item.proponent_id), ...reviews.map((item) => item.evaluator_id)])];
    const people = personIds.length ? await rows(db.from('users').select('id,first_name,middle_name,last_name,suffix').in('id', personIds)) : [];
    const names = new Map(people.map((person) => [person.id, fullName(person)]));
    const detailsByConcept = new Map(details.map((item) => [item.concept_proposal_id, item]));
    const result = concepts.map((proposal) => {
      const detail = detailsByConcept.get(proposal.id);
      const assigned = reviews.filter((review) => review.detailed_proposal_id === detail?.id);
      const screening = screenings.find((item) => item.proposal_id === proposal.id);
      const screeningIssued = issued.some((letter) => letter.concept_proposal_id === proposal.id && letter.template_code === CODES.screening);
      const revision = revisions.find((item) => item.detailed_proposal_id === detail?.id);
      return {
        id: proposal.id,
        title: proposal.title,
        proponentName: names.get(proposal.proponent_id) || 'Unknown proponent',
        screenedAt: screening?.reviewed_at || null,
        screeningDecision: screening?.decision,
        screeningIssued,
        screeningReady: !screeningIssued,
        certificateReady: screening?.decision === 'PASS' && !clearanceProblem(detail, assigned, revision)
          && !clearances.some((item) => item.detailed_proposal_id === detail?.id)
          && !issued.some((letter) => letter.concept_proposal_id === proposal.id && letter.template_code === CODES.certificate),
        certificateAttachments: revision ? [
          { label: 'Final revised proposal', url: revision.revised_file_url },
          { label: 'Revision history', url: revision.revision_history_file_url },
        ] : [],
        invitationReady: screening?.decision === 'PASS' && screeningIssued && Boolean(detail?.detailed_file_url && assigned.some((review) => !issued.some((letter) => letter.concept_proposal_id === proposal.id && letter.template_code === CODES.invitation && letter.recipient_id === review.evaluator_id))),
        reviewers: detail?.detailed_file_url ? assigned.map((review) => ({
          reviewId: review.id,
          name: names.get(review.evaluator_id) || 'Unknown reviewer',
          issued: issued.some((letter) => letter.concept_proposal_id === proposal.id && letter.template_code === CODES.invitation && letter.recipient_id === review.evaluator_id),
        })) : [],
      };
    });
    res.json({ success: true, data: result });
  } catch (error) { next(error); }
});

router.get('/passed', async (req, res, next) => {
  try {
    const db = req.lettersDb;
    const screenings = await rows(db.from('preliminary_screenings').select('proposal_id,reviewed_at').eq('decision', 'PASS').order('reviewed_at', { ascending: false }).limit(200));
    if (!screenings.length) return res.json({ success: true, data: [] });
    const ids = screenings.map((item) => item.proposal_id);
    const [concepts, details, reviews, issued] = await Promise.all([
      rows(db.from('concept_proposals').select('id,title,proponent_id,submitted_at').in('id', ids)),
      rows(db.from('detailed_proposals').select('id,concept_proposal_id,detailed_file_url').in('concept_proposal_id', ids)),
      rows(db.from('technical_reviews').select('id,detailed_proposal_id,evaluator_id,assessment_file_url,action_sheet_url')),
      rows(db.from('official_letters').select('concept_proposal_id,template_code,recipient_id,issued_at').in('concept_proposal_id', ids)),
    ]);
    const people = await rows(db.from('users').select('id,first_name,middle_name,last_name,suffix').in('id', concepts.map((item) => item.proponent_id)));
    const names = new Map(people.map((person) => [person.id, fullName(person)]));
    const data = screenings.map((screening) => {
      const concept = concepts.find((item) => item.id === screening.proposal_id);
      if (!concept) return null;
      const detail = details.find((item) => item.concept_proposal_id === concept.id);
      const assigned = reviews.filter((review) => review.detailed_proposal_id === detail?.id);
      const proposalLetters = issued.filter((letter) => letter.concept_proposal_id === concept.id);
      const screeningIssued = proposalLetters.some((letter) => letter.template_code === CODES.screening);
      const availableReviewers = assigned.filter((review) => !proposalLetters.some((letter) => letter.template_code === CODES.invitation && letter.recipient_id === review.evaluator_id));
      return {
        id: concept.id,
        title: concept.title,
        proponentName: names.get(concept.proponent_id) || 'Unknown proponent',
        submittedAt: concept.submitted_at,
        screenedAt: screening.reviewed_at,
        issuedCount: proposalLetters.length,
        screeningReady: !screeningIssued,
        invitationReady: Boolean(screeningIssued && detail?.detailed_file_url && availableReviewers.length),
      };
    }).filter(Boolean);
    res.json({ success: true, data });
  } catch (error) { next(error); }
});

const prepare = async (db, input = {}) => {
  const { templateCode, conceptId, reviewId, signatories: rawSignatories, signatures: rawSignatures } = input;
  if (!Object.values(CODES).includes(templateCode) || !uuid.test(conceptId) || (templateCode === CODES.invitation && !uuid.test(reviewId || ''))) {
    throw fail(400, 'Choose a letter, proposal, and assigned reviewer where required.');
  }
  const signatories = {
    coordinator: cleanName(rawSignatories?.coordinator),
    director: cleanName(rawSignatories?.director),
    vicePresident: cleanName(rawSignatories?.vicePresident),
  };
  const signatures = {
    coordinator: cleanSignature(rawSignatures?.coordinator),
    director: cleanSignature(rawSignatures?.director),
    vicePresident: cleanSignature(rawSignatures?.vicePresident),
  };
  const isScreeningLetter = templateCode === CODES.screening;
  const isCertificate = templateCode === CODES.certificate;
  const requiredSignatories = isCertificate ? [signatories.coordinator] : isScreeningLetter
    ? [signatories.coordinator, signatories.director, signatories.vicePresident]
    : [signatories.coordinator, signatories.director];
  if (requiredSignatories.some((name) => !name || name.length > 120)) {
    throw fail(400, 'Enter each required signatory name using 120 characters or fewer.');
  }
  const screening = await single(db.from('preliminary_screenings').select('decision,rejection_reason').eq('proposal_id', conceptId).maybeSingle());
  if (!screening) throw fail(409, 'Complete preliminary screening before preparing an official letter.');
  if (!isScreeningLetter && screening.decision !== 'PASS') throw fail(409, 'Only proposals that passed preliminary screening can proceed to double-blind review.');
  const concept = await single(db.from('concept_proposals').select('id,title,proponent_id').eq('id', conceptId).maybeSingle());
  if (!concept) throw fail(404, 'Proposal not found.');
  let detail = null;
  let review = null;
  let revision = null;
  let technicalReviews = [];
  if (isCertificate) {
    if (input.headApprovalConfirmed !== true) throw fail(409, 'Confirm that the RPDU Head checked the final proposal and revision history and approved all revisions.');
    detail = await single(db.from('detailed_proposals').select('id,detailed_file_url').eq('concept_proposal_id', concept.id).maybeSingle());
    if (!detail) throw fail(409, 'A detailed proposal is required.');
    technicalReviews = await rows(db.from('technical_reviews').select('id,evaluator_id,status,assessment_file_url,action_sheet_url,updated_at').eq('detailed_proposal_id', detail.id).order('id'));
    revision = await single(db.from('proposal_revisions').select('id,revision_number,revised_file_url,revision_history_file_url,submitted_at').eq('detailed_proposal_id', detail.id)
      .order('revision_number', { ascending: false }).order('submitted_at', { ascending: false }).order('id', { ascending: false }).limit(1).maybeSingle());
    const problem = clearanceProblem(detail, technicalReviews, revision);
    if (problem) throw fail(409, problem);
    const clearance = await single(db.from('technical_clearances').select('id').eq('detailed_proposal_id', detail.id).maybeSingle());
    if (clearance) throw fail(409, 'Technical clearance has already been issued for this proposal.');
  } else if (!isScreeningLetter) {
    const screeningLetter = await single(db.from('official_letters').select('id')
      .eq('concept_proposal_id', concept.id).eq('template_code', CODES.screening).eq('recipient_id', concept.proponent_id).maybeSingle());
    if (!screeningLetter) throw fail(409, 'Issue WMSU-RPDU-LET-001.01 before inviting technical reviewers.');
    detail = await single(db.from('detailed_proposals').select('id,detailed_file_url').eq('concept_proposal_id', concept.id).maybeSingle());
    if (!detail?.detailed_file_url) throw fail(409, 'A detailed proposal is required for the reviewer invitation.');
    const reviews = await rows(db.from('technical_reviews').select('id,evaluator_id').eq('detailed_proposal_id', detail.id).order('id'));
    review = reviews.find((item) => item.id === reviewId);
    if (!review) throw fail(409, 'Assign this evaluator to the detailed proposal before preparing the invitation.');
  }
  const recipientId = templateCode === CODES.invitation ? review.evaluator_id : concept.proponent_id;
  const recipient = await single(db.from('users').select('id,first_name,middle_name,last_name,suffix').eq('id', recipientId).maybeSingle());
  if (!recipient || !fullName(recipient).trim()) throw fail(409, 'Recipient name is missing.');
  const letterDate = todayInManila();
  const attachments = isCertificate ? [
    { label: 'Final revised proposal', url: revision.revised_file_url },
    { label: 'Revision history', url: revision.revision_history_file_url },
  ] : isScreeningLetter ? [] : [{ label: 'Masked detailed proposal', url: detail.detailed_file_url }];
  const html = renderLetter({
    templateCode, title: concept.title, recipient, letterDate, signatories, signatures,
    screeningDecision: screening.decision, screeningReason: screening.rejection_reason,
  });
  const variables = {
    title: concept.title, recipientName: fullName(recipient), signatories, signatures,
    screeningDecision: screening.decision, screeningReason: screening.rejection_reason,
    reviewIds: review ? [review.id] : [], attachments,
    ...(isCertificate ? { headApprovalConfirmed: true, revision, technicalReviews, detailedProposalId: detail.id, forwardingStatus: 'READY_FOR_REO' } : {}),
  };
  return {
    html, digest: digest(JSON.stringify({ html, variables })), letterDate, recipientId,
    recipientName: fullName(recipient),
    attachments,
    variables,
  };
};

router.post('/preview', async (req, res, next) => {
  try {
    const letter = await prepare(req.lettersDb, req.body);
    res.json({ success: true, data: letter });
  } catch (error) { next(error); }
});

router.post('/issue', async (req, res, next) => {
  try {
    const { digest: reviewedDigest, templateCode, conceptId } = req.body || {};
    if (typeof reviewedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(reviewedDigest)) throw fail(400, 'Preview the letter before issuance.');
    const letter = await prepare(req.lettersDb, req.body);
    if (letter.digest !== reviewedDigest) throw fail(409, 'Letter details changed. Preview again before issuing.');
    const existing = await single(req.lettersDb.from('official_letters').select('id')
      .eq('concept_proposal_id', conceptId).eq('template_code', templateCode).eq('recipient_id', letter.recipientId).maybeSingle());
    if (existing) throw fail(409, 'This letter has already been issued for the selected proposal and recipient.');
    const { data, error } = await req.lettersDb.from('official_letters').insert({
      concept_proposal_id: conceptId,
      recipient_id: letter.recipientId,
      template_code: templateCode,
      letter_date: letter.letterDate,
      template_variables: letter.variables,
      rendered_html: letter.html,
      issued_by: req.user.id,
    }).select('id,issued_at').single();
    if (error) throw fail(['23505', '23514'].includes(error.code) ? 409 : 503, `Letter could not be issued: ${error.message}`);
    res.status(201).json({ success: true, data });
  } catch (error) { next(error); }
});

router.get('/issued', async (req, res, next) => {
  try {
    const { templateCode } = req.query;
    if (templateCode && !Object.values(CODES).includes(templateCode)) throw fail(400, 'Unknown letter template.');
    let query = req.lettersDb.from('official_letters')
      .select('id,concept_proposal_id,template_code,template_variables,letter_date,issued_at')
      .order('issued_at', { ascending: false }).limit(100);
    if (templateCode) query = query.eq('template_code', templateCode);
    const issued = await rows(query);
    res.json({ success: true, data: issued });
  } catch (error) { next(error); }
});

router.get('/issued/:id', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) throw fail(400, 'Invalid letter ID.');
    const issued = await single(req.lettersDb.from('official_letters')
      .select('id,rendered_html,template_variables').eq('id', req.params.id).maybeSingle());
    if (!issued) throw fail(404, 'Issued letter not found.');
    res.json({ success: true, data: issued });
  } catch (error) { next(error); }
});

router.use((error, req, res, next) => {
  if (!error.status) return next(error);
  res.status(error.status).json({ success: false, message: error.message });
});

module.exports = router;
