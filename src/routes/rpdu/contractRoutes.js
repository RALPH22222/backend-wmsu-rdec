const express = require('express');
const crypto = require('node:crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const multer = require('multer');
const supabase = require('../../config/supabase');
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const { CODES, fullName, renderContract } = require('../../services/clearanceContractTemplates');
const { DOCX_MIME, fetchPscAutofillContext, buildPscDocx } = require('../../services/pscDocx');

const router = express.Router();
router.use(requireAuth);

const fail = (status, message) => Object.assign(new Error(message), { status });
const todayInManila = () => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const part = (type) => parts.find((item) => item.type === type).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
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

const extractSignaturesFromHtml = (html) => {
  const sigs = {};
  if (!html || typeof html !== 'string') return sigs;

  const blocks = html.match(/<div class="psc-signatory">[\s\S]*?<\/div>\s*<\/div>/g) 
    || html.match(/<div class="psc-signatory">[\s\S]*?<\/div>/g) 
    || [];

  for (const block of blocks) {
    const imgMatch = block.match(/<img[^>]*class="psc-sig-img"[^>]*src="([^"]+)"/i) 
      || block.match(/<img[^>]*src="([^"]+)"[^>]*class="psc-sig-img"/i);
    const signature = imgMatch ? imgMatch[1] : null;
    if (!signature) continue;

    if (/University President/i.test(block)) {
      sigs.firstParty = signature;
    } else if (/Director,\s*RDEC/i.test(block) || /Director/i.test(block)) {
      sigs.director = signature;
    } else if (/Vice President,\s*RESEL/i.test(block) || /Vice President/i.test(block)) {
      sigs.vicePresident = signature;
    } else if (/Study Leader/i.test(block)) {
      sigs.secondParty = signature;
    }
  }

  return sigs;
};

const extractSignatoriesFromHtml = (html) => {
  const signatories = {};
  if (!html || typeof html !== 'string') return signatories;

  const blocks = html.match(/<div class="psc-signatory">[\s\S]*?<\/div>\s*<\/div>/g) 
    || html.match(/<div class="psc-signatory">[\s\S]*?<\/div>/g) 
    || [];

  for (const block of blocks) {
    const nameMatch = block.match(/<div class="psc-sig-line">([^<]+)<\/div>/i);
    const name = nameMatch ? nameMatch[1].trim() : null;
    if (!name) continue;

    if (/University President/i.test(block)) {
      signatories.firstParty = name;
    } else if (/Director,\s*RDEC/i.test(block) || /Director/i.test(block)) {
      signatories.director = name;
    } else if (/Vice President,\s*RESEL/i.test(block) || /Vice President/i.test(block)) {
      signatories.vicePresident = name;
    } else if (/Study Leader/i.test(block)) {
      signatories.secondParty = name;
    }
  }

  return signatories;
};

const inlineSealsInHtml = (html) => {
  if (!html || typeof html !== 'string') return html;
  try {
    const frontendPublic = path.resolve(__dirname, '../../../../frontend/public');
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

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf') cb(null, true);
    else cb(Object.assign(new Error('Only PDF files are allowed for the notarized contract.'), { status: 400 }), false);
  },
});

const saveContractFile = async (file, folder = 'notarized-contracts') => {
  const ext = path.extname(file.originalname).toLowerCase() || '.pdf';
  const cleanBase = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeFilename = `${crypto.randomUUID()}_${cleanBase}${ext}`;
  const filename = `${folder}/${safeFilename}`;

  const admin = client();
  const bucketName = 'institutional';

  const { error: uploadError } = await admin.storage
    .from(bucketName)
    .upload(filename, file.buffer, {
      contentType: file.mimetype || 'application/pdf',
      upsert: true,
    });

  if (uploadError) {
    throw fail(500, `Storage upload failed: ${uploadError.message}`);
  }

  const { data: signedData, error: signError } = await admin.storage
    .from(bucketName)
    .createSignedUrl(filename, 60 * 60 * 24 * 365 * 5);

  if (signError || !signedData?.signedUrl) {
    throw fail(500, `Could not generate secure document URL: ${signError?.message || 'Unknown error'}`);
  }

  return signedData.signedUrl;
};

// Handlers for Clearance & Contracts
const hasUploadedNotarizedPdf = (url) =>
  Boolean(url && typeof url === 'string' && !url.trim().startsWith('<'));

const getContractsHandler = async (req, res, next) => {
  try {
    const db = client();
    const user = await single(db.from('users')
      .select('id,first_name,middle_name,last_name,suffix,email,department_id,departments:department_id(id,name)')
      .eq('id', req.user.id).maybeSingle());

    const concepts = await rows(db.from('concept_proposals')
      .select('id,title,proposed_budget,status,submitted_at')
      .eq('proponent_id', req.user.id)
      .order('submitted_at', { ascending: false }));

    if (!concepts.length) {
      return res.json({ success: true, data: [] });
    }

    const conceptIds = concepts.map((c) => c.id);
    const details = await rows(db.from('detailed_proposals').select('id,concept_proposal_id,detailed_file_url').in('concept_proposal_id', conceptIds));
    const detailIds = details.map((d) => d.id);
    const [pscs, allocations] = detailIds.length > 0
      ? await Promise.all([
          rows(db.from('professional_service_contracts').select('id,detailed_proposal_id,contract_file_url,is_notarized,created_at').in('detailed_proposal_id', detailIds)),
          rows(db.from('budget_allocations').select('id,detailed_proposal_id,is_approved,budget_pdf_url').in('detailed_proposal_id', detailIds)),
        ])
      : [[], []];

    const detailMap = new Map(details.map((d) => [d.concept_proposal_id, d]));
    const pscMap = new Map(pscs.map((p) => [p.detailed_proposal_id, p]));
    const allocMap = new Map(allocations.map((a) => [a.detailed_proposal_id, a]));

    const eligibleConcepts = concepts.filter((concept) => {
      const detail = detailMap.get(concept.id);
      if (!detail) return false;
      const alloc = allocMap.get(detail.id);
      return Boolean(alloc?.is_approved);
    });

    const result = await Promise.all(
      eligibleConcepts.map(async (concept) => {
        const detail = detailMap.get(concept.id);
        const contract = detail ? pscMap.get(detail.id) : null;
        const autofill = await fetchPscAutofillContext(db, concept.id);
        const deptName = autofill?.contractData?.collegeDepartment || user?.departments?.name || 'College of Science and Mathematics';
        const finalApprovedBudget = autofill?.finalApprovedBudget || Number(concept.proposed_budget) || 180000;

        return {
          conceptId: concept.id,
          title: concept.title,
          proposedBudget: finalApprovedBudget,
          finalApprovedBudget,
          isBudgetApproved: Boolean(autofill?.isBudgetApproved),
          budgetSource: autofill?.budgetSource || 'CONCEPT_PROPOSAL',
          studyLeader: autofill?.studyLeader || (user ? fullName(user) : 'Study Leader'),
          department: deptName,
          detailedProposalId: detail?.id || null,
          contractData: autofill?.contractData || null,
          projectPeriodSource: autofill?.projectPeriodSource || 'lib',
          hasProjectPeriod: Boolean(autofill?.hasProjectPeriod),
          contract: contract ? {
            id: contract.id,
            contractFileUrl: contract.contract_file_url,
            hasNotarizedFile: hasUploadedNotarizedPdf(contract.contract_file_url),
            isNotarized: Boolean(contract.is_notarized),
            notarizedStatus: contract.is_notarized
              ? 'VERIFIED'
              : hasUploadedNotarizedPdf(contract.contract_file_url)
                ? 'PENDING_REVIEW'
                : 'AWAITING_UPLOAD',
            submittedAt: (contract.is_notarized || hasUploadedNotarizedPdf(contract.contract_file_url))
              ? contract.created_at
              : null,
          } : null,
        };
      })
    );

    res.json({ success: true, data: result });
  } catch (error) { next(error); }
};

const postPreviewHandler = async (req, res, next) => {
  try {
    const db = client();
    const { conceptId } = req.body;
    if (!conceptId) throw fail(400, 'Concept proposal ID is required.');

    const autofill = await fetchPscAutofillContext(db, conceptId);
    if (!autofill) throw fail(404, 'Proposal not found.');
    const { concept, proponent: user, psc: existingPsc } = autofill;
    if (concept.proponent_id !== req.user.id) throw fail(403, 'Unauthorized access to this proposal.');

    const storedHtml = existingPsc?.contract_file_url || '';
    const savedSignatures = extractSignaturesFromHtml(storedHtml);
    const savedSignatories = extractSignatoriesFromHtml(storedHtml);

    const letterDate = todayInManila();
    const signatories = {
      coordinator: savedSignatories.coordinator || autofill.signatories.coordinator,
      director: savedSignatories.director || autofill.signatories.director,
      vicePresident: savedSignatories.vicePresident || autofill.signatories.vicePresident,
      firstParty: savedSignatories.firstParty || autofill.signatories.firstParty,
      secondParty: autofill.studyLeader || (user ? fullName(user) : 'Study Leader'),
    };

    const finalContractData = {
      ...autofill.contractData,
    };

    const html = renderContract({
      title: concept.title,
      recipient: user,
      letterDate,
      signatories,
      signatures: {},
      contractData: finalContractData,
    });

    res.json({
      success: true,
      data: {
        html,
        contractData: finalContractData,
        title: concept.title,
        recipientName: autofill.studyLeader,
        finalApprovedBudget: autofill.finalApprovedBudget,
        isBudgetApproved: autofill.isBudgetApproved,
        projectPeriodSource: autofill.projectPeriodSource || 'lib',
        hasProjectPeriod: Boolean(autofill.hasProjectPeriod),
      },
    });
  } catch (error) { next(error); }
};

const postDownloadPdfHandler = async (req, res, next) => {
  try {
    const db = client();
    const { conceptId } = req.body;
    if (!conceptId) throw fail(400, 'Concept proposal ID is required.');

    const autofill = await fetchPscAutofillContext(db, conceptId);
    if (!autofill) throw fail(404, 'Proposal not found.');
    const { concept, proponent: user, psc: existingPsc } = autofill;
    if (concept.proponent_id !== req.user.id) throw fail(403, 'Unauthorized access to this proposal.');
    if (!autofill.hasProjectPeriod) throw fail(409, 'Set the project duration on the evaluation page before preparing the contract.');

    const storedHtml = existingPsc?.contract_file_url || '';
    const savedSignatures = extractSignaturesFromHtml(storedHtml);
    const savedSignatories = extractSignatoriesFromHtml(storedHtml);

    const letterDate = todayInManila();
    const signatories = {
      coordinator: savedSignatories.coordinator || autofill.signatories.coordinator,
      director: savedSignatories.director || autofill.signatories.director,
      vicePresident: savedSignatories.vicePresident || autofill.signatories.vicePresident,
      firstParty: savedSignatories.firstParty || autofill.signatories.firstParty,
      secondParty: autofill.studyLeader || (user ? fullName(user) : 'Study Leader'),
    };

    const finalContractData = {
      ...autofill.contractData,
    };

    const html = renderContract({
      title: concept.title,
      recipient: user,
      letterDate,
      signatories,
      signatures: {},
      contractData: finalContractData,
    });

    const pdfBuffer = await generatePdfFromHtml(html);
    const filename = `11_PSC_${finalContractData.contractNumber || 'WMSU-RPDU-CA-001.01'}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', pdfBuffer.length);
    res.end(pdfBuffer);
  } catch (error) { next(error); }
};

const postDownloadDocxHandler = async (req, res, next) => {
  try {
    const db = client();
    const { conceptId } = req.body;
    if (!conceptId) throw fail(400, 'Concept proposal ID is required.');

    const autofill = await fetchPscAutofillContext(db, conceptId);
    if (!autofill) throw fail(404, 'Proposal not found.');
    const { concept, proponent: user, psc: existingPsc } = autofill;
    if (concept.proponent_id !== req.user.id) throw fail(403, 'Unauthorized access to this proposal.');
    if (!autofill.hasProjectPeriod) throw fail(409, 'Set the project duration on the evaluation page before preparing the contract.');

    const storedHtml = existingPsc?.contract_file_url || '';
    const savedSignatories = extractSignatoriesFromHtml(storedHtml);
    const letterDate = todayInManila();
    const signatories = {
      coordinator: savedSignatories.coordinator || autofill.signatories.coordinator,
      director: savedSignatories.director || autofill.signatories.director,
      vicePresident: savedSignatories.vicePresident || autofill.signatories.vicePresident,
      firstParty: savedSignatories.firstParty || autofill.signatories.firstParty,
      secondParty: autofill.studyLeader || (user ? fullName(user) : 'Study Leader'),
    };

    const finalContractData = {
      ...autofill.contractData,
    };

    const docxBuffer = await buildPscDocx({
      title: concept.title,
      recipient: user,
      letterDate,
      signatories,
      contractData: finalContractData,
    });

    const filename = `11_PSC_${finalContractData.contractNumber || 'WMSU-RPDU-CA-001.01'}.docx`;
    res.setHeader('Content-Type', DOCX_MIME);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', docxBuffer.length);
    res.end(docxBuffer);
  } catch (error) { next(error); }
};

const postSubmitNotarizedHandler = async (req, res, next) => {
  try {
    const db = client();
    const { conceptId } = req.body;
    if (!conceptId) throw fail(400, 'Concept proposal ID is required.');
    if (!req.file) throw fail(400, 'Please upload the completed and notarized PSC document (PDF).');

    const concept = await single(db.from('concept_proposals')
      .select('id,title,proponent_id').eq('id', conceptId).maybeSingle());
    if (!concept) throw fail(404, 'Proposal not found.');
    if (concept.proponent_id !== req.user.id) throw fail(403, 'Unauthorized access to this proposal.');

    const fileUrl = await saveContractFile(req.file, 'notarized-contracts');

    let detail = await single(db.from('detailed_proposals')
      .select('id').eq('concept_proposal_id', conceptId).maybeSingle());
    if (!detail) {
      const { data: newDetail, error: detailErr } = await db.from('detailed_proposals').insert({
        concept_proposal_id: conceptId,
        proponent_id: req.user.id,
        detailed_file_url: `https://wmsu-rdec.ph/proposals/${conceptId}/detailed.pdf`,
      }).select('id').single();
      if (detailErr) throw fail(503, `Could not initialize proposal details: ${detailErr.message}`);
      detail = newDetail;
    }

    const existingPsc = await single(db.from('professional_service_contracts')
      .select('id').eq('detailed_proposal_id', detail.id).maybeSingle());

    let pscRecord;
    if (existingPsc) {
      const { data, error: pscErr } = await db.from('professional_service_contracts').update({
        contract_file_url: fileUrl,
        is_notarized: false,
        prepared_by: req.user.id,
      }).eq('id', existingPsc.id).select('id,is_notarized,created_at,contract_file_url').single();
      if (pscErr) throw fail(503, `Could not update contract submission: ${pscErr.message}`);
      pscRecord = data;
    } else {
      const { data, error: pscErr } = await db.from('professional_service_contracts').insert({
        detailed_proposal_id: detail.id,
        contract_file_url: fileUrl,
        is_notarized: false,
        prepared_by: req.user.id,
      }).select('id,is_notarized,created_at,contract_file_url').single();
      if (pscErr) throw fail(503, `Could not save contract submission: ${pscErr.message}`);
      pscRecord = data;
    }

    res.status(201).json({
      success: true,
      message: 'Notarized Professional Service Contract submitted for RPDU review.',
      data: {
        id: pscRecord.id,
        hasNotarizedFile: true,
        isNotarized: false,
        notarizedStatus: 'PENDING_REVIEW',
        fileUrl: pscRecord.contract_file_url,
        submittedAt: pscRecord.created_at,
      },
    });
  } catch (error) { next(error); }
};

// Route bindings: Support root ('/') when mounted under /mine/contracts, and '/mine/contracts' if mounted directly
router.get('/', getContractsHandler);
router.get('/mine/contracts', getContractsHandler);

router.post('/preview', postPreviewHandler);
router.post('/mine/contracts/preview', postPreviewHandler);

router.post('/download-pdf', postDownloadPdfHandler);
router.post('/mine/contracts/download-pdf', postDownloadPdfHandler);

router.post('/download-docx', postDownloadDocxHandler);
router.post('/mine/contracts/download-docx', postDownloadDocxHandler);

router.post('/submit-notarized', upload.single('notarized_psc'), postSubmitNotarizedHandler);
router.post('/mine/contracts/submit-notarized', upload.single('notarized_psc'), postSubmitNotarizedHandler);

module.exports = router;
