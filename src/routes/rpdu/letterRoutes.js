const express = require('express');
const crypto = require('node:crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const supabase = require('../../config/supabase');
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const { CODES, fullName, renderLetter } = require('../../services/letterTemplates');
const { clearanceProblem } = require('../../services/technicalClearance');
const contractRoutes = require('./contractRoutes');
const { newDispatch, portalVisible } = require('../../services/screeningDispatch');
const screeningDispatchRoutes = require('./screeningDispatchRoutes');
const { DOCX_MIME, fetchPscAutofillContext, buildPscDocx } = require('../../services/pscDocx');

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail = (status, message) => Object.assign(new Error(message), { status });

const todayInManila = () => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const part = (type) => parts.find((item) => item.type === type).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
};

const PERIOD_MISSING_MESSAGE = 'Set the project duration on the evaluation page before preparing the contract.';

// RPDU's stored project period always wins over client-sent contract dates (a stale tab may echo LIB guesses).
const lockProjectPeriod = (merged, autofill) => (autofill?.hasProjectPeriod
  ? {
      ...merged,
      startDate: autofill.contractData.startDate,
      endDate: autofill.contractData.endDate,
      durationMonths: autofill.contractData.durationMonths,
    }
  : merged);

const digest = (html) => crypto.createHash('sha256').update(html).digest('hex');
const cleanName = (value) => (typeof value === 'string' ? value.trim() : '');

const cleanSignature = (value) => {
  if (!value) return '';
  if (typeof value !== 'string' || value.length > 50000 || !/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(value)) {
    throw fail(400, 'Each signature must be a PNG or JPEG image smaller than 50 KB.');
  }
  return value;
};

const client = () => {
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

const inlineSealsInHtml = (html) => {
  if (!html || typeof html !== 'string') return html;
  try {
    const primaryPublic = path.resolve(__dirname, '../../../../frontend/public');
    const fallbackPublic = path.resolve(__dirname, '../../../../wmsu-rdec/public');
    const frontendPublic = fs.existsSync(primaryPublic) ? primaryPublic : fallbackPublic;
    const wmsuPath = path.join(frontendPublic, 'WMSU.png');
    const rdecPath = path.join(frontendPublic, 'RDEC-WMSU.png');

    let processed = html;
    if (fs.existsSync(wmsuPath)) {
      const wmsuBase64 = fs.readFileSync(wmsuPath).toString('base64');
      processed = processed.replaceAll('src="/WMSU.png"', `src="data:image/png;base64,${wmsuBase64}"`);
    }
    if (fs.existsSync(rdecPath)) {
      const rdecBase64 = fs.readFileSync(rdecPath).toString('base64');
      processed = processed.replaceAll('src="/RDEC-WMSU.png"', `src="data:image/png;base64,${rdecBase64}"`);
    }
    return processed;
  } catch {
    return html;
  }
};

const getBrowserExecutablePath = () => {
  const candidates = [
    process.env.CHROME_BIN,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
};

const generatePdfFromHtml = async (rawHtml) => {
  const browserPath = getBrowserExecutablePath();
  if (!browserPath) throw fail(500, 'Browser executable not found for PDF generation.');

  let html = inlineSealsInHtml(rawHtml);
  html = html.replace(/@page\s*\{[^}]*\}/i, '@page { size: A4 portrait; margin: 0; }');
  html = html.replace(
    /\.psc-page\s*\{[\s\S]*?page-break-after:\s*always;/i,
    `.psc-page {
      position: relative;
      background: #ffffff;
      width: 210mm;
      height: 297mm;
      max-height: 297mm;
      margin: 0 auto 20px auto;
      padding: 14mm 16mm 14mm 16mm;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      box-shadow: 0 4px 14px rgba(0,0,0,0.08);
      page-break-after: always;
      break-after: page;
      page-break-inside: avoid;
      break-inside: avoid;
      overflow: hidden;`
  );
  html = html.replace(
    /@media print\s*\{[\s\S]*?\}\s*\}\s*<\/style>/i,
    `@media print {
      html, body {
        background: transparent !important;
        margin: 0 !important;
        padding: 0 !important;
        width: 210mm !important;
      }
      .psc-container {
        margin: 0 !important;
        padding: 0 !important;
        max-width: 100% !important;
      }
      .psc-page {
        margin: 0 !important;
        box-shadow: none !important;
        width: 210mm !important;
        height: 297mm !important;
        max-height: 297mm !important;
        padding: 14mm 16mm 14mm 16mm !important;
        page-break-after: always !important;
        break-after: page !important;
        page-break-inside: avoid !important;
        break-inside: avoid !important;
        overflow: hidden !important;
      }
      .psc-page:last-child {
        page-break-after: auto !important;
        break-after: auto !important;
      }
    }
  </style>`
  );

  const tempDir = os.tmpdir();
  const id = crypto.randomUUID();
  const tempHtml = path.join(tempDir, `doc_${id}.html`);
  const tempPdf = path.join(tempDir, `doc_${id}.pdf`);

  await fs.promises.writeFile(tempHtml, html, 'utf8');

  return new Promise((resolve, reject) => {
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-pdf-header-footer',
      `--print-to-pdf=${tempPdf}`,
      tempHtml,
    ];

    execFile(browserPath, args, { timeout: 25000 }, async (err) => {
      try { await fs.promises.unlink(tempHtml); } catch {}

      if (err) {
        try { await fs.promises.unlink(tempPdf); } catch {}
        return reject(fail(500, `Failed to generate PDF: ${err.message}`));
      }

      try {
        const pdfBuffer = await fs.promises.readFile(tempPdf);
        await fs.promises.unlink(tempPdf);
        resolve(pdfBuffer);
      } catch (readErr) {
        reject(fail(500, `Failed to read generated PDF: ${readErr.message}`));
      }
    });
  });
};

const router = express.Router();
router.use(requireAuth);

router.get('/mine', async (req, res, next) => {
  try {
    const { templateCode } = req.query;
    if (templateCode && !Object.values(CODES).includes(templateCode)) throw fail(400, 'Unknown letter template.');
    let query = client().from('official_letters')
      .select('id,concept_proposal_id,template_code,template_variables,letter_date,issued_at,superseded_at')
      .eq('recipient_id', req.user.id)
      .order('issued_at', { ascending: false });
    if (templateCode) query = query.eq('template_code', templateCode);
    res.json({ success: true, data: (await rows(query)).filter(portalVisible) });
  } catch (error) { next(error); }
});

// 2. Proponent Clearance & Contracts (Clearance & Contracts sidebar page - delegated to dedicated module)
router.use('/mine/contracts', contractRoutes);

// 3. Document PDF Download (Screening result letters, review clearance certificates, and 11 PSC.pdf)
router.post('/download-pdf', async (req, res, next) => {
  try {
    const { html, filename = 'document.pdf' } = req.body;
    if (!html) throw fail(400, 'HTML content is required.');

    const pdfBuffer = await generatePdfFromHtml(html);
    const safeFilename = String(filename || 'document.pdf').replace(/[^a-zA-Z0-9_.-]/g, '_');

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
    res.setHeader('Content-Length', pdfBuffer.length);
    res.end(pdfBuffer);
  } catch (error) { next(error); }
});

// 3b. Step 9.1 PSC Template Autofill Engine - 11 PSC.docx Download (WMSU-RPDU-CA-001.01)
router.post('/download-docx', async (req, res, next) => {
  try {
    const db = client();
    const {
      conceptId,
      title,
      recipientName,
      letterDate = todayInManila(),
      signatories = {},
      contractData = {},
      filename,
    } = req.body || {};

    let autofill = null;
    if (conceptId) {
      if (typeof conceptId !== 'string' || !uuid.test(conceptId)) throw fail(400, 'Invalid concept proposal ID.');
      autofill = await fetchPscAutofillContext(db, conceptId);
      if (!autofill) throw fail(404, 'Proposal not found.');
      if (autofill.concept.proponent_id !== req.user.id) {
        const actor = await single(db.from('users').select('role').eq('id', req.user.id).maybeSingle());
        if (!['RPDU', 'ADMIN'].includes(actor?.role)) throw fail(404, 'Proposal not found.');
      }
      if (!autofill.hasProjectPeriod) throw fail(409, PERIOD_MISSING_MESSAGE);
    }

    const mergedContractData = lockProjectPeriod({
      ...(autofill?.contractData || {}),
      ...Object.fromEntries(
        Object.entries(contractData || {}).filter(([, val]) => val !== undefined && val !== null && String(val).trim() !== '')
      ),
    }, autofill);

    const mergedSignatories = {
      ...(autofill?.signatories || {}),
      ...Object.fromEntries(
        Object.entries(signatories || {}).filter(([, val]) => val !== undefined && val !== null && String(val).trim() !== '')
      ),
    };

    if (recipientName && !mergedSignatories.secondParty) {
      mergedSignatories.secondParty = recipientName;
    }

    const docxBuffer = await buildPscDocx({
      title: title || autofill?.proposalTitle || 'Institutional Research Project',
      recipient: autofill?.proponent || null,
      letterDate,
      signatories: mergedSignatories,
      contractData: mergedContractData,
    });

    const defaultName = `11_PSC_${mergedContractData.contractNumber || 'WMSU-RPDU-CA-001.01'}.docx`;
    const safeFilename = String(filename || defaultName).replace(/[^a-zA-Z0-9_.-]/g, '_');

    res.setHeader('Content-Type', DOCX_MIME);
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
    res.setHeader('Content-Length', docxBuffer.length);
    res.end(docxBuffer);
  } catch (error) { next(error); }
});

router.get('/mine/:id', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) throw fail(400, 'Invalid letter ID.');
    const letter = await single(client().from('official_letters')
      .select('id,template_code,rendered_html,template_variables,superseded_at')
      .eq('id', req.params.id)
      .eq('recipient_id', req.user.id)
      .maybeSingle());
    if (!letter || !portalVisible(letter)) throw fail(404, 'Issued letter not found.');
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

router.use('/screening-dispatch', screeningDispatchRoutes(generatePdfFromHtml));

router.get('/contract-context/:conceptId', async (req, res, next) => {
  try {
    const db = req.lettersDb;
    const { conceptId } = req.params;
    if (!conceptId || !uuid.test(conceptId)) throw fail(400, 'Valid concept proposal ID is required.');

    const autofill = await fetchPscAutofillContext(db, conceptId);
    if (!autofill) throw fail(404, 'Concept proposal not found.');

    const {
      psc,
      contractData,
      studyLeader,
      signatories,
      proposalTitle,
      finalApprovedBudget,
      finalApprovedBudgetWords,
      isBudgetApproved,
      budgetSource,
      routedForPresidentSignature,
      hasProjectPeriod,
      projectPeriodSource,
      detailedProposalId,
    } = autofill;

    res.json({
      success: true,
      data: {
        contractData,
        projectPeriod: hasProjectPeriod ? {
          startDate: contractData.startDate,
          durationMonths: Number(contractData.durationMonths),
          endDate: contractData.endDate,
        } : null,
        projectPeriodSource,
        detailedProposalId,
        missingFields: hasProjectPeriod ? [] : ['projectPeriod'],
        lockedFields: [],
        studyLeader,
        proposalTitle,
        finalApprovedBudget,
        finalApprovedBudgetWords,
        isBudgetApproved,
        budgetSource,
        routedForPresidentSignature,
        signatories,
        existingContract: psc ? {
          id: psc.id,
          status: psc.is_notarized ? 'ISSUED' : 'DRAFT',
        } : null,
      },
    });
  } catch (error) { next(error); }
});

router.get('/sources', async (req, res, next) => {
  try {
    const db = req.lettersDb;
    const concepts = await rows(db.from('concept_proposals').select('id,title,proponent_id,proposed_budget,submitted_at').order('submitted_at', { ascending: false, nullsFirst: false }).limit(200));
    if (!concepts.length) return res.json({ success: true, data: [] });
    const conceptIds = concepts.map((item) => item.id);

    const [screenings, details, reviews, issued, revisions, clearances, pscs, allocations] = await Promise.all([
      rows(db.from('preliminary_screenings').select('proposal_id,decision,rejection_reason,reviewed_at').in('proposal_id', conceptIds)),
      rows(db.from('detailed_proposals').select('id,concept_proposal_id,detailed_file_url,implementation_start,duration_months,implementation_end').in('concept_proposal_id', conceptIds)),
      rows(db.from('technical_reviews').select('id,detailed_proposal_id,evaluator_id,status,assessment_file_url,action_sheet_url,updated_at')),
      rows(db.from('official_letters').select('concept_proposal_id,template_code,recipient_id').in('concept_proposal_id', conceptIds)),
      rows(db.from('proposal_revisions').select('id,detailed_proposal_id,revision_number,revised_file_url,revision_history_file_url,submitted_at').order('revision_number', { ascending: false }).order('submitted_at', { ascending: false }).order('id', { ascending: false })),
      rows(db.from('technical_clearances').select('detailed_proposal_id')),
      rows(db.from('professional_service_contracts').select('id,detailed_proposal_id,created_at')),
      rows(db.from('budget_allocations').select('id,detailed_proposal_id,total_approved_amount,is_approved,budget_pdf_url')),
    ]);
    const personIds = [...new Set([...concepts.map((item) => item.proponent_id), ...reviews.map((item) => item.evaluator_id)])];
    const people = personIds.length ? await rows(db.from('users').select('id,first_name,middle_name,last_name,suffix').in('id', personIds)) : [];
    const names = new Map(people.map((person) => [person.id, fullName(person)]));
    const detailsByConcept = new Map(details.map((item) => [item.concept_proposal_id, item]));
    const allocByDetail = new Map(allocations.map((item) => [item.detailed_proposal_id, item]));
    const result = concepts.map((proposal) => {
      const screening = screenings.find((item) => item.proposal_id === proposal.id);
      const detail = detailsByConcept.get(proposal.id);
      const alloc = detail ? allocByDetail.get(detail.id) : null;
      const proposalReviews = detail ? reviews.filter((item) => item.detailed_proposal_id === detail.id) : [];
      const proposalRevisions = detail ? revisions.filter((item) => item.detailed_proposal_id === detail.id) : [];
      const hasClearance = Boolean(detail && clearances.some((item) => item.detailed_proposal_id === detail.id));
      const hasPsc = Boolean(detail && pscs.some((item) => item.detailed_proposal_id === detail.id));
      const isBudgetApproved = Boolean(alloc?.is_approved);
      const projectPeriodSet = Boolean(detail?.implementation_start);
      const hasSignedBudget = isBudgetApproved;
      const issuedCodes = issued.filter((item) => item.concept_proposal_id === proposal.id);
      const finalApprovedBudget = Number(alloc?.total_approved_amount) || Number(proposal.proposed_budget) || 180000;
      return {
        id: proposal.id,
        conceptProposalId: proposal.id,
        title: proposal.title,
        proponentId: proposal.proponent_id,
        proponentName: names.get(proposal.proponent_id) || 'Unknown proponent',
        finalApprovedBudget,
        isBudgetApproved,
        hasSignedBudget,
        screeningDecision: screening?.decision || 'PASS',
        screeningReady: Boolean(screening),
        invitationReady: proposalReviews.length > 0,
        certificateReady: hasClearance,
        contractReady: isBudgetApproved,
        contractIssued: hasPsc,
        projectPeriodSet,
        prerequisites: {
          screeningPassed: Boolean(screening && screening.decision === 'PASS'),
          technicalClearanceApproved: hasClearance,
          budgetAllocated: Boolean(alloc),
          lineItemBudgetSigned: isBudgetApproved,
          eligibleForContract: isBudgetApproved,
          projectPeriodSet,
        },
        certificateAttachments: [],
        reviewers: proposalReviews.map((item) => ({ reviewId: item.id, name: names.get(item.evaluator_id) || 'Reviewer', issued: false })),
        preliminaryScreening: screening ? { decision: screening.decision, rejectionReason: screening.rejection_reason, reviewedAt: screening.reviewed_at } : null,
        technicalReviews: proposalReviews.map((item) => ({ id: item.id, evaluatorId: item.evaluator_id, evaluatorName: names.get(item.evaluator_id) || 'Reviewer', status: item.status, assessmentFileUrl: item.assessment_file_url, actionSheetUrl: item.action_sheet_url, updatedAt: item.updated_at })),
        revisions: proposalRevisions.map((item) => ({ id: item.id, revisionNumber: item.revision_number, revisedFileUrl: item.revised_file_url, revisionHistoryFileUrl: item.revision_history_file_url, submittedAt: item.submitted_at })),
        hasClearance,
        hasPsc,
        issuedLetters: issuedCodes.map((item) => ({ templateCode: item.template_code, recipientId: item.recipient_id })),
      };
    });
    res.json({ success: true, data: result });
  } catch (error) { next(error); }
});

const validateInput = async (db, input) => {
  const { conceptId, templateCode, letterDate = todayInManila(), reviewId, signatories = {}, signatures = {}, attachments = [] } = input;
  if (!conceptId || !uuid.test(conceptId)) throw fail(400, 'Valid concept proposal ID is required.');
  if (!templateCode || !Object.values(CODES).includes(templateCode)) throw fail(400, 'Valid letter template code is required.');
  if ([CODES.enBanc, CODES.aihrPass].includes(templateCode)) throw fail(400, 'The en banc notice is issued automatically when the en banc decision is recorded.');
  if (templateCode === CODES.certificate) throw fail(410, 'Certificate preparation and issuance happen outside the system. Have the proponent upload the issued certificate under Evaluation & Revisions for RPDU verification.');
  const concept = await single(db.from('concept_proposals').select('id,title,proponent_id').eq('id', conceptId).maybeSingle());
  if (!concept) throw fail(404, 'Concept proposal not found.');
  const isScreening = templateCode === CODES.screening;
  const isInvitation = templateCode === CODES.invitation;
  const isCertificate = templateCode === CODES.certificate;
  const isContract = templateCode === CODES.contract || templateCode === CODES.contractAlt;
  let recipient = null;
  let screening = null;
  let review = null;
  let revision = null;
  let technicalReviews = null;
  let detail = null;
  let pscAutofill = null;

  if (isScreening) {
    if (input.screeningDeliveryMode !== undefined && !['direct', 'hold'].includes(input.screeningDeliveryMode)) throw fail(400, 'Choose direct sending or hold for approval.');
    if (input.screeningDeliveryMode !== undefined && ['coordinator', 'director', 'vicePresident'].some((key) => !cleanName(signatories[key]) || cleanName(signatories[key]).length > 200)) throw fail(400, 'Enter the names of all three letter signatories (at most 200 characters each).');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(letterDate) || !Number.isFinite(Date.parse(`${letterDate}T12:00:00Z`)) || new Date(`${letterDate}T12:00:00Z`).toISOString().slice(0, 10) !== letterDate) throw fail(400, 'Enter a valid letter date.');
    screening = await single(db.from('preliminary_screenings').select('decision,rejection_reason').eq('proposal_id', conceptId).maybeSingle());
    if (!screening) throw fail(400, 'Preliminary screening has not been conducted for this proposal.');
    recipient = await single(db.from('users').select('id,first_name,middle_name,last_name,suffix').eq('id', concept.proponent_id).maybeSingle());
  } else if (isInvitation) {
    if (!reviewId || !uuid.test(reviewId)) throw fail(400, 'Valid reviewer assignment is required for invitation letters.');
    detail = await single(db.from('detailed_proposals').select('id').eq('concept_proposal_id', conceptId).maybeSingle());
    if (!detail) throw fail(400, 'Detailed proposal has not been submitted for this concept.');
    review = await single(db.from('technical_reviews').select('id,evaluator_id').eq('id', reviewId).eq('detailed_proposal_id', detail.id).maybeSingle());
    if (!review) throw fail(404, 'Assigned technical review record not found.');
    recipient = await single(db.from('users').select('id,first_name,middle_name,last_name,suffix').eq('id', review.evaluator_id).maybeSingle());
  } else if (isCertificate) {
    detail = await single(db.from('detailed_proposals').select('id,detailed_file_url').eq('concept_proposal_id', conceptId).maybeSingle());
    if (!detail) {
      const { data: newDetail, error: detailErr } = await db.from('detailed_proposals').insert({
        concept_proposal_id: conceptId,
        proponent_id: concept.proponent_id,
        detailed_file_url: `https://wmsu-rdec.ph/proposals/${conceptId}/detailed.pdf`,
      }).select('id,detailed_file_url').single();
      if (detailErr) throw fail(503, `Could not initialize detailed proposal: ${detailErr.message}`);
      detail = newDetail;
    }
    recipient = await single(db.from('users').select('id,first_name,middle_name,last_name,suffix').eq('id', concept.proponent_id).maybeSingle());
    const [revs, revRows] = await Promise.all([
      rows(db.from('proposal_revisions').select('id,revision_number,revised_file_url,revision_history_file_url,submitted_at').eq('detailed_proposal_id', detail.id).order('revision_number', { ascending: false }).order('submitted_at', { ascending: false }).limit(1)),
      rows(db.from('technical_reviews').select('id,evaluator_id,status,assessment_file_url,action_sheet_url,updated_at,evaluator:users!technical_reviews_evaluator_id_fkey(first_name,middle_name,last_name,suffix)').eq('detailed_proposal_id', detail.id)),
    ]);
    revision = revs[0] || null;
    technicalReviews = revRows;
    if (!input.headApprovalConfirmed) {
      const blocker = clearanceProblem(detail, technicalReviews, revision);
      if (blocker) throw fail(400, blocker);
    }
  } else if (isContract) {
    pscAutofill = await fetchPscAutofillContext(db, conceptId);
    recipient = pscAutofill?.proponent || await single(db.from('users').select('id,first_name,middle_name,last_name,suffix').eq('id', concept.proponent_id).maybeSingle());
    detail = pscAutofill?.detail || await single(db.from('detailed_proposals').select('id').eq('concept_proposal_id', conceptId).maybeSingle());
  }

  const cleanSignatories = {
    coordinator: cleanName(signatories.coordinator) || pscAutofill?.signatories?.coordinator || '',
    director: cleanName(signatories.director) || pscAutofill?.signatories?.director || '',
    vicePresident: cleanName(signatories.vicePresident) || pscAutofill?.signatories?.vicePresident || '',
    firstParty: cleanName(signatories.firstParty) || pscAutofill?.signatories?.firstParty || '',
    secondParty: cleanName(signatories.secondParty) || pscAutofill?.studyLeader || (recipient ? fullName(recipient) : 'Study Leader'),
  };
  const cleanSignatures = isContract
    ? {
        coordinator: '',
        director: '',
        vicePresident: '',
        firstParty: '',
        secondParty: '',
      }
    : {
        coordinator: cleanSignature(signatures.coordinator),
        director: cleanSignature(signatures.director),
        vicePresident: cleanSignature(signatures.vicePresident),
        firstParty: cleanSignature(signatures.firstParty),
        secondParty: cleanSignature(signatures.secondParty),
      };

  // Step 9.1 PSC Template Autofill Engine: Merge database-pulled Final Approved Budget, Proponent Name, and Proposal Title
  const resolvedContractData = isContract
    ? lockProjectPeriod({
        ...(pscAutofill?.contractData || {}),
        ...Object.fromEntries(
          Object.entries(input.contractData || {}).filter(([, val]) => val !== undefined && val !== null && String(val).trim() !== '')
        ),
      }, pscAutofill)
    : input.contractData || {};

  const html = renderLetter({
    templateCode, title: concept.title, recipient, letterDate, signatories: cleanSignatories, signatures: cleanSignatures,
    screeningDecision: screening?.decision, screeningReason: screening?.rejection_reason,
    contractData: resolvedContractData,
  });
  const variables = {
    title: concept.title, recipientName: fullName(recipient), signatories: cleanSignatories, signatures: cleanSignatures,
    screeningDecision: screening?.decision, screeningReason: screening?.rejection_reason,
    reviewIds: review ? [review.id] : [], attachments,
    contractData: resolvedContractData,
    ...(isCertificate ? { headApprovalConfirmed: true, revision: revision || null, technicalReviews: technicalReviews || [], detailedProposalId: detail?.id || null, forwardingStatus: 'READY_FOR_REO' } : {}),
  };
  return {
    conceptId, templateCode, letterDate, recipientId: recipient.id,
    variables, html, hash: digest(html),
    ...(isContract ? { pscAutofill, detail } : {}),
  };
};

router.post('/preview', async (req, res, next) => {
  try {
    const letter = await validateInput(req.lettersDb, req.body);
    res.json({ success: true, data: { html: letter.html, hash: letter.hash, variables: letter.variables } });
  } catch (error) { next(error); }
});

router.post('/issue', async (req, res, next) => {
  try {
    const letter = await validateInput(req.lettersDb, req.body);
    const { conceptId, templateCode } = letter;

    const isContract = templateCode === CODES.contract || templateCode === CODES.contractAlt;

    // Professional Service Contracts are stored in professional_service_contracts
    if (isContract) {
      if (!letter.pscAutofill?.detail) throw fail(409, 'Detailed proposal not found.');
      if (!letter.pscAutofill.hasProjectPeriod) throw fail(409, PERIOD_MISSING_MESSAGE);
      const { detail } = letter;
      if (!detail?.id) throw fail(409, 'Detailed proposal not found.');

      const existingPsc = await single(req.lettersDb.from('professional_service_contracts').select('id')
        .eq('detailed_proposal_id', detail.id).maybeSingle());

      let pscRecord;
      if (existingPsc) {
        const { data, error: pscErr } = await req.lettersDb.from('professional_service_contracts').update({
          contract_file_url: letter.html,
          is_notarized: false,
          prepared_by: req.user.id,
        }).eq('id', existingPsc.id).select('id,created_at').single();
        if (pscErr) throw fail(503, `Contract could not be updated: ${pscErr.message}`);
        pscRecord = data;
      } else {
        const { data, error: pscErr } = await req.lettersDb.from('professional_service_contracts').insert({
          detailed_proposal_id: detail.id,
          contract_file_url: letter.html,
          is_notarized: false,
          prepared_by: req.user.id,
        }).select('id,created_at').single();
        if (pscErr) throw fail(503, `Contract could not be issued: ${pscErr.message}`);
        pscRecord = data;
      }

      return res.status(201).json({ success: true, data: { id: pscRecord.id, issued_at: pscRecord.created_at } });
    }

    // Letters and Certificates are stored in official_letters
    const existing = await single(req.lettersDb.from('official_letters').select('id,template_variables,rendered_html,issued_at')
      .eq('concept_proposal_id', conceptId).eq('template_code', templateCode).eq('recipient_id', letter.recipientId).maybeSingle());

    let recordData;
    if (templateCode === CODES.screening) {
      if (req.body.screeningPreviewHash && req.body.screeningPreviewHash !== letter.hash) throw fail(409, 'The screening result changed after preview. Preview the letter again.');
      if (Object.hasOwn(req.body, 'screeningVersion') && req.body.screeningVersion !== (existing?.template_variables?.dispatch?.version || null)) throw fail(409, 'The letter changed. Reload it before saving.');
      const hold = req.body.screeningDeliveryMode ? req.body.screeningDeliveryMode === 'hold' : Boolean(existing?.template_variables?.dispatch?.approvalRequired);
      if (existing?.rendered_html === letter.html && hold === Boolean(existing.template_variables?.dispatch?.approvalRequired)) return res.json({ success: true, data: { id: existing.id, issued_at: existing.issued_at } });
      if (['sending', 'unknown'].includes(existing?.template_variables?.dispatch?.emailStatus)) throw fail(409, 'Resolve the current email delivery status before regenerating this letter.');
      letter.variables.dispatch = newDispatch(hold);
    }
    if (existing) {
      let updateQuery = req.lettersDb.from('official_letters').update({
        letter_date: letter.letterDate,
        template_variables: letter.variables,
        rendered_html: letter.html,
        issued_by: req.user.id,
      }).eq('id', existing.id);
      if (templateCode === CODES.screening) {
        const version = existing.template_variables?.dispatch?.version;
        updateQuery = version ? updateQuery.eq('template_variables->dispatch->>version', version) : updateQuery.is('template_variables->dispatch->>version', null);
      }
      const { data, error } = await updateQuery.select('id,issued_at').single();
      if (error) throw fail(503, `Letter could not be updated: ${error.message}`);
      recordData = data;
    } else {
      const { data, error } = await req.lettersDb.from('official_letters').insert({
        concept_proposal_id: conceptId,
        template_code: templateCode,
        recipient_id: letter.recipientId,
        letter_date: letter.letterDate,
        template_variables: letter.variables,
        rendered_html: letter.html,
        issued_by: req.user.id,
      }).select('id,issued_at').single();
      if (error) throw fail(503, `Letter could not be issued: ${error.message}`);
      recordData = data;
    }

    if (templateCode === CODES.certificate) {
      const detail = await single(req.lettersDb.from('detailed_proposals').select('id').eq('concept_proposal_id', conceptId).maybeSingle());
      if (detail) {
        const existingClearance = await single(req.lettersDb.from('technical_clearances').select('id').eq('detailed_proposal_id', detail.id).maybeSingle());
        if (!existingClearance) {
          const { error: clearanceErr } = await req.lettersDb.from('technical_clearances').insert({
            detailed_proposal_id: detail.id,
            issued_by: req.user.id,
            issued_at: new Date().toISOString(),
          });
          if (clearanceErr) console.warn('Could not record technical clearance:', clearanceErr.message);
        }
      }
    }

    res.status(201).json({ success: true, data: recordData });
  } catch (error) { next(error); }
});

const hasUploadedNotarizedPdf = (url) =>
  Boolean(url && typeof url === 'string' && !url.trim().startsWith('<'));

const PSC_STAGES = {
  AWAITING_SIGNED: {
    code: 'AWAITING_SIGNED',
    label: 'Awaiting Signed PSC',
    tone: 'amber',
    stepNumber: 1,
    description: 'Proponent is gathering in-person physical signatures across parties.',
  },
  SIGNED_RECEIVED: {
    code: 'SIGNED_RECEIVED',
    label: 'Signed PSC Received',
    tone: 'sky',
    stepNumber: 2,
    description: 'Physically signed contract copy received by RPDU office; awaiting Page 6 acknowledgement.',
  },
  ACKNOWLEDGED: {
    code: 'ACKNOWLEDGED',
    label: 'Acknowledged (Page 6 Complete)',
    tone: 'emerald',
    stepNumber: 3,
    description: 'RPDU completed Page 6 physical acknowledgement and notarization. Ready for Inception Scheduling.',
  },
};

const resolvePscStage = (psc) => {
  if (Boolean(psc?.is_notarized)) {
    return PSC_STAGES.ACKNOWLEDGED;
  }
  const rawUrl = typeof psc?.contract_file_url === 'string' ? psc.contract_file_url : '';
  if (rawUrl.includes('PSC_STAGE:SIGNED_RECEIVED')) {
    return PSC_STAGES.SIGNED_RECEIVED;
  }
  return PSC_STAGES.AWAITING_SIGNED;
};

const applyPscStageMarker = (raw, stage) => {
  const clean = (raw || '')
    .replace(/<!--\s*PSC_STAGE:SIGNED_RECEIVED\s*-->\n?/gi, '')
    .replace(/\[PSC_STAGE:SIGNED_RECEIVED\]\s*/gi, '')
    .trim();
  if (stage === 'SIGNED_RECEIVED') {
    return clean.startsWith('<')
      ? `<!-- PSC_STAGE:SIGNED_RECEIVED -->\n${clean}`
      : `[PSC_STAGE:SIGNED_RECEIVED] ${clean}`.trim();
  }
  return clean;
};

router.get('/issued', async (req, res, next) => {
  try {
    const lettersPromise = rows(req.lettersDb.from('official_letters')
      .select('id,concept_proposal_id,template_code,letter_date,issued_at,template_variables')
      .order('issued_at', { ascending: false, nullsFirst: false }).limit(200));

    const pscsPromise = rows(req.lettersDb.from('professional_service_contracts')
      .select('id,detailed_proposal_id,created_at,contract_file_url,is_notarized,prepared_by,detailed_proposals(concept_proposal_id,concept_proposals(title,proponent_id))')
      .order('created_at', { ascending: false, nullsFirst: false }).limit(200));

    const [letters, pscs] = await Promise.all([lettersPromise, pscsPromise]);

    const proponentIds = pscs
      .map((p) => p.detailed_proposals?.concept_proposals?.proponent_id)
      .filter(Boolean);
    const uniqueProponentIds = [...new Set(proponentIds)];
    const proponentUsers = uniqueProponentIds.length
      ? await rows(req.lettersDb.from('users').select('id,first_name,middle_name,last_name,suffix').in('id', uniqueProponentIds))
      : [];
    const proponentMap = new Map(proponentUsers.map((u) => [u.id, fullName(u)]));

    const mappedPscs = pscs.map((psc) => {
      const concept = psc.detailed_proposals?.concept_proposals;
      const title = concept?.title || 'Institutional Research Project';
      const proponentName = (concept?.proponent_id && proponentMap.get(concept.proponent_id)) || 'Study Leader';
      const hasNotarizedFile = hasUploadedNotarizedPdf(psc.contract_file_url);
      const isNotarized = Boolean(psc.is_notarized);
      const stageInfo = resolvePscStage(psc);
      return {
        id: psc.id,
        concept_proposal_id: psc.detailed_proposals?.concept_proposal_id,
        template_code: CODES.contract,
        letter_date: psc.created_at ? psc.created_at.split('T')[0] : todayInManila(),
        issued_at: psc.created_at,
        is_notarized: isNotarized,
        has_notarized_file: hasNotarizedFile,
        notarized_status: isNotarized ? 'VERIFIED' : hasNotarizedFile ? 'PENDING_REVIEW' : 'AWAITING_UPLOAD',
        psc_stage: stageInfo.code,
        psc_stage_label: stageInfo.label,
        psc_stage_tone: stageInfo.tone,
        can_proceed_to_inception: stageInfo.code === 'ACKNOWLEDGED',
        template_variables: {
          title,
          recipientName: proponentName,
          contractData: {
            contractNumber: `PSC-${psc.id.slice(0, 8).toUpperCase()}`,
          },
        },
      };
    });

    const combined = [...letters, ...mappedPscs].sort((a, b) => (Date.parse(b.issued_at || '') || 0) - (Date.parse(a.issued_at || '') || 0));
    res.json({ success: true, data: combined });
  } catch (error) { next(error); }
});

router.get('/issued/:id', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) throw fail(400, 'Invalid document ID.');

    const letter = await single(req.lettersDb.from('official_letters')
      .select('id,rendered_html,template_variables')
      .eq('id', req.params.id).maybeSingle());
    if (letter) {
      return res.json({ success: true, data: letter });
    }

    const psc = await single(req.lettersDb.from('professional_service_contracts')
      .select('id,contract_file_url,created_at,is_notarized,detailed_proposals(concept_proposal_id,concept_proposals(title,proponent_id))')
      .eq('id', req.params.id).maybeSingle());
    if (psc) {
      let recipientName = 'Study Leader';
      let user = null;
      const propId = psc.detailed_proposals?.concept_proposals?.proponent_id;
      if (propId) {
        user = await single(req.lettersDb.from('users').select('id,first_name,middle_name,last_name,suffix').eq('id', propId).maybeSingle());
        if (user) recipientName = fullName(user);
      }
      const conceptId = psc.detailed_proposals?.concept_proposal_id;
      const autofill = conceptId ? await fetchPscAutofillContext(req.lettersDb, conceptId) : null;
      const letterDate = psc.created_at ? psc.created_at.split('T')[0] : todayInManila();
      const title = autofill?.proposalTitle || psc.detailed_proposals?.concept_proposals?.title || 'Professional Service Contract';
      const resolvedRecipientName = autofill?.studyLeader || recipientName;
      const contractData = autofill?.contractData || {
        contractNumber: `PSC-${psc.id.slice(0, 8).toUpperCase()}`,
      };
      const signatories = {
        coordinator: autofill?.signatories?.coordinator || '',
        director: autofill?.signatories?.director || '',
        vicePresident: autofill?.signatories?.vicePresident || '',
        firstParty: autofill?.signatories?.firstParty || '',
        secondParty: resolvedRecipientName,
      };
      const stageInfo = resolvePscStage(psc);
      const cleanStoredHtml = typeof psc.contract_file_url === 'string' && psc.contract_file_url.trim().startsWith('<')
        ? applyPscStageMarker(psc.contract_file_url, 'CLEAN')
        : '';
      const renderedHtml = autofill
        ? renderLetter({
            templateCode: CODES.contract,
            title,
            recipient: autofill.proponent || user,
            letterDate,
            signatories,
            signatures: {},
            contractData,
          })
        : cleanStoredHtml;

      return res.json({
        success: true,
        data: {
          id: psc.id,
          concept_proposal_id: conceptId,
          template_code: CODES.contract,
          issued_at: psc.created_at,
          rendered_html: renderedHtml,
          is_notarized: Boolean(psc.is_notarized),
          psc_stage: stageInfo.code,
          psc_stage_label: stageInfo.label,
          psc_stage_tone: stageInfo.tone,
          can_proceed_to_inception: stageInfo.code === 'ACKNOWLEDGED',
          template_variables: {
            title,
            recipientName: resolvedRecipientName,
            contractData,
          },
        },
      });
    }

    throw fail(404, 'Issued document not found.');
  } catch (error) { next(error); }
});

router.post('/issued/:id/psc-status', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) throw fail(400, 'Invalid document ID.');

    const psc = await single(req.lettersDb.from('professional_service_contracts')
      .select('id,contract_file_url,is_notarized,created_at')
      .eq('id', req.params.id).maybeSingle());
    if (!psc) throw fail(404, 'Contract record not found.');

    const current = resolvePscStage(psc);
    if (current.code === 'ACKNOWLEDGED') {
      throw fail(409, 'Contract is already acknowledged and cannot be reverted.');
    }

    const requestedInput = String(req.body?.status || req.body?.action || 'NEXT').toUpperCase().trim();
    let targetStage = null;

    if (['SIGNED_RECEIVED', 'RECEIVED', 'RECEIVE_SIGNED', 'MARK_RECEIVED'].includes(requestedInput)) {
      targetStage = 'SIGNED_RECEIVED';
    } else if (['ACKNOWLEDGED', 'NOTARIZED', 'PAGE_6', 'ACKNOWLEDGE', 'COMPLETE', 'VERIFIED'].includes(requestedInput)) {
      targetStage = 'ACKNOWLEDGED';
    } else if (requestedInput === 'NEXT' || requestedInput === 'ADVANCE') {
      targetStage = current.code === 'AWAITING_SIGNED' ? 'SIGNED_RECEIVED' : 'ACKNOWLEDGED';
    } else {
      throw fail(400, 'Invalid PSC status transition.');
    }

    if (current.code === 'SIGNED_RECEIVED' && targetStage === 'AWAITING_SIGNED') {
      throw fail(409, 'Contract status cannot be reverted.');
    }

    const nextIsNotarized = targetStage === 'ACKNOWLEDGED';
    const nextUrl = applyPscStageMarker(psc.contract_file_url, targetStage);

    const { data: updated, error: updateErr } = await req.lettersDb
      .from('professional_service_contracts')
      .update({
        is_notarized: nextIsNotarized,
        contract_file_url: nextUrl,
      })
      .eq('id', psc.id)
      .select('id,contract_file_url,is_notarized,created_at')
      .single();

    if (updateErr) throw fail(503, `Could not update contract status: ${updateErr.message}`);

    const stageInfo = resolvePscStage(updated);
    res.json({
      success: true,
      message: `Contract status updated to ${stageInfo.label}.`,
      data: {
        id: updated.id,
        is_notarized: Boolean(updated.is_notarized),
        psc_stage: stageInfo.code,
        psc_stage_label: stageInfo.label,
        psc_stage_tone: stageInfo.tone,
        can_proceed_to_inception: stageInfo.code === 'ACKNOWLEDGED',
      },
    });
  } catch (error) { next(error); }
});

router.post('/issued/:id/verify-notarized', async (req, res, next) => {
  try {
    if (!uuid.test(req.params.id)) throw fail(400, 'Invalid document ID.');

    const psc = await single(req.lettersDb.from('professional_service_contracts')
      .select('id,contract_file_url,is_notarized,created_at')
      .eq('id', req.params.id).maybeSingle());
    if (!psc) throw fail(404, 'Contract record not found.');

    const cleanUrl = applyPscStageMarker(psc.contract_file_url, 'CLEAN');

    const { data: updated, error: updateErr } = await req.lettersDb
      .from('professional_service_contracts')
      .update({
        is_notarized: true,
        contract_file_url: cleanUrl,
      })
      .eq('id', psc.id)
      .select('id,contract_file_url,is_notarized,created_at')
      .single();
    if (updateErr) throw fail(503, `Could not accept notarized contract: ${updateErr.message}`);

    const stageInfo = resolvePscStage(updated);
    res.json({
      success: true,
      message: 'PSC Page 6 acknowledgement verified.',
      data: {
        id: updated.id,
        is_notarized: Boolean(updated.is_notarized),
        psc_stage: stageInfo.code,
        psc_stage_label: stageInfo.label,
        psc_stage_tone: stageInfo.tone,
        notarized_status: 'VERIFIED',
        can_proceed_to_inception: true,
      },
    });
  } catch (error) { next(error); }
});

router.use((error, req, res, next) => {
  if (error.code === 'LIMIT_FILE_SIZE') { error.status = 400; error.message = 'The notarized PSC must be 25 MB or smaller.'; }
  if (!error.status) return next(error);
  res.status(error.status).json({ success: false, message: error.message });
});

module.exports = router;
