const express = require('express');
const crypto = require('node:crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const multer = require('multer');
const supabase = require('../../config/supabase');
const { requireAuth } = require('../../middlewares/auth/requireAuth');
const { CODES, fullName, renderLetter } = require('../../services/letterTemplates');
const { clearanceProblem } = require('../../services/technicalClearance');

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
  const cleanName = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeFilename = `${crypto.randomUUID()}_${cleanName}${ext}`;
  const filename = `${folder}/${safeFilename}`;

  try {
    const admin = client();
    const { data: uploadData, error: uploadError } = await admin.storage
      .from('concept-proposals')
      .upload(filename, file.buffer, {
        contentType: file.mimetype,
        upsert: false,
      });

    if (!uploadError && uploadData) {
      const { data: publicUrlData } = admin.storage
        .from('concept-proposals')
        .getPublicUrl(filename);

      if (publicUrlData && publicUrlData.publicUrl) {
        return publicUrlData.publicUrl;
      }
    }
  } catch (storageErr) {
    console.warn('Supabase storage upload failed, saving to local disk fallback:', storageErr.message);
  }

  const localDir = path.join(__dirname, '../../../public/uploads/notarized-contracts');
  if (!fs.existsSync(localDir)) {
    fs.mkdirSync(localDir, { recursive: true });
  }

  const localFilePath = path.join(localDir, safeFilename);
  fs.writeFileSync(localFilePath, file.buffer);

  return `/uploads/notarized-contracts/${safeFilename}`;
};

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

// Proponent PSC Workflows (Generate Pre-Filled PSC & Submit Notarized Document)
router.get('/mine/contracts', async (req, res, next) => {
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
    const pscs = detailIds.length > 0
      ? await rows(db.from('professional_service_contracts').select('id,detailed_proposal_id,contract_file_url,is_notarized,created_at').in('detailed_proposal_id', detailIds))
      : [];

    const detailMap = new Map(details.map((d) => [d.concept_proposal_id, d]));
    const pscMap = new Map(pscs.map((p) => [p.detailed_proposal_id, p]));

    const result = concepts
      .filter((concept) => {
        const detail = detailMap.get(concept.id);
        return detail && pscMap.has(detail.id);
      })
      .map((concept) => {
        const detail = detailMap.get(concept.id);
        const contract = detail ? pscMap.get(detail.id) : null;
        const deptName = user?.departments?.name || 'College of Science and Mathematics';

        return {
          conceptId: concept.id,
          title: concept.title,
          proposedBudget: concept.proposed_budget || 180000,
          studyLeader: user ? fullName(user) : 'Study Leader',
          department: deptName,
          detailedProposalId: detail?.id || null,
          contract: contract ? {
            id: contract.id,
            contractFileUrl: contract.contract_file_url,
            isNotarized: Boolean(contract.is_notarized),
            submittedAt: contract.created_at,
          } : null,
        };
      });

    res.json({ success: true, data: result });
  } catch (error) { next(error); }
});

router.post('/mine/contracts/preview', async (req, res, next) => {
  try {
    const db = client();
    const { conceptId, contractData = {} } = req.body;
    if (!conceptId) throw fail(400, 'Concept proposal ID is required.');

    const concept = await single(db.from('concept_proposals')
      .select('id,title,proponent_id,proposed_budget')
      .eq('id', conceptId).maybeSingle());
    if (!concept) throw fail(404, 'Proposal not found.');
    if (concept.proponent_id !== req.user.id) throw fail(403, 'Unauthorized access to this proposal.');

    let user = await single(db.from('users')
      .select('id,first_name,middle_name,last_name,suffix')
      .eq('id', req.user.id).maybeSingle());

    // Retrieve existing contract to preserve RPDU digital signatures and signatories
    const detail = await single(db.from('detailed_proposals')
      .select('id').eq('concept_proposal_id', conceptId).maybeSingle());
    let existingPsc = null;
    if (detail) {
      existingPsc = await single(db.from('professional_service_contracts')
        .select('id,contract_file_url')
        .eq('detailed_proposal_id', detail.id).maybeSingle());
    }

    const storedHtml = existingPsc?.contract_file_url || '';
    const savedSignatures = extractSignaturesFromHtml(storedHtml);
    const savedSignatories = extractSignatoriesFromHtml(storedHtml);

    const letterDate = todayInManila();
    const signatories = {
      coordinator: savedSignatories.coordinator || 'Engr. John Alvarez',
      director: savedSignatories.director || 'Dr. Roberto M. Bernardo',
      vicePresident: savedSignatories.vicePresident || 'Dr. Joel G. Fernando',
      firstParty: savedSignatories.firstParty || 'Dr. Ma. Carla A. Ochotorena',
      secondParty: user ? fullName(user) : 'Study Leader',
    };

    const finalContractData = {
      contractNumber: contractData.contractNumber || `PSC-2026-${concept.id.slice(0, 4).toUpperCase()}`,
      durationMonths: contractData.durationMonths || '12',
      startDate: contractData.startDate || letterDate,
      endDate: contractData.endDate || new Date(new Date().setFullYear(new Date().getFullYear() + 1)).toISOString().split('T')[0],
      contractAmount: contractData.contractAmount || concept.proposed_budget || '180000',
      compensationArrangement: contractData.compensationArrangement || 'Deloading',
      schoolYear: contractData.schoolYear || '2026–2027',
      collegeDepartment: contractData.collegeDepartment || 'College of Science and Mathematics',
      coResearchers: contractData.coResearchers || '',
    };

    const html = renderLetter({
      templateCode: CODES.contract,
      title: concept.title,
      recipient: user,
      letterDate,
      signatories,
      signatures: savedSignatures,
      contractData: finalContractData,
    });

    if (existingPsc) {
      await db.from('professional_service_contracts').update({
        contract_file_url: html,
      }).eq('id', existingPsc.id);
    }

    res.json({
      success: true,
      data: {
        html,
        contractData: finalContractData,
        title: concept.title,
        recipientName: user ? fullName(user) : 'Study Leader',
      },
    });
  } catch (error) { next(error); }
});

router.post('/mine/contracts/download-pdf', async (req, res, next) => {
  try {
    const db = client();
    const { conceptId, contractData = {} } = req.body;
    if (!conceptId) throw fail(400, 'Concept proposal ID is required.');

    const concept = await single(db.from('concept_proposals')
      .select('id,title,proponent_id,proposed_budget')
      .eq('id', conceptId).maybeSingle());
    if (!concept) throw fail(404, 'Proposal not found.');
    if (concept.proponent_id !== req.user.id) throw fail(403, 'Unauthorized access to this proposal.');

    let user = await single(db.from('users')
      .select('id,first_name,middle_name,last_name,suffix')
      .eq('id', req.user.id).maybeSingle());

    const detail = await single(db.from('detailed_proposals')
      .select('id').eq('concept_proposal_id', conceptId).maybeSingle());
    let existingPsc = null;
    if (detail) {
      existingPsc = await single(db.from('professional_service_contracts')
        .select('id,contract_file_url')
        .eq('detailed_proposal_id', detail.id).maybeSingle());
    }

    const storedHtml = existingPsc?.contract_file_url || '';
    const savedSignatures = extractSignaturesFromHtml(storedHtml);
    const savedSignatories = extractSignatoriesFromHtml(storedHtml);

    const letterDate = todayInManila();
    const signatories = {
      coordinator: savedSignatories.coordinator || 'Engr. John Alvarez',
      director: savedSignatories.director || 'Dr. Roberto M. Bernardo',
      vicePresident: savedSignatories.vicePresident || 'Dr. Joel G. Fernando',
      firstParty: savedSignatories.firstParty || 'Dr. Ma. Carla A. Ochotorena',
      secondParty: user ? fullName(user) : 'Study Leader',
    };

    const finalContractData = {
      contractNumber: contractData.contractNumber || `PSC-2026-${concept.id.slice(0, 4).toUpperCase()}`,
      durationMonths: contractData.durationMonths || '12',
      startDate: contractData.startDate || letterDate,
      endDate: contractData.endDate || new Date(new Date().setFullYear(new Date().getFullYear() + 1)).toISOString().split('T')[0],
      contractAmount: contractData.contractAmount || concept.proposed_budget || '180000',
      compensationArrangement: contractData.compensationArrangement || 'Deloading',
      schoolYear: contractData.schoolYear || '2026–2027',
      collegeDepartment: contractData.collegeDepartment || 'College of Science and Mathematics',
      coResearchers: contractData.coResearchers || '',
    };

    const html = renderLetter({
      templateCode: CODES.contract,
      title: concept.title,
      recipient: user,
      letterDate,
      signatories,
      signatures: savedSignatures,
      contractData: finalContractData,
    });

    if (existingPsc) {
      await db.from('professional_service_contracts').update({
        contract_file_url: html,
      }).eq('id', existingPsc.id);
    }

    const pdfBuffer = await generatePdfFromHtml(html);
    const filename = `${finalContractData.contractNumber || 'PSC'}-Pre-Filled-Contract.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', pdfBuffer.length);
    res.end(pdfBuffer);
  } catch (error) { next(error); }
});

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

router.post('/mine/contracts/submit-notarized', upload.single('notarized_psc'), async (req, res, next) => {
  try {
    const db = client();
    const { conceptId } = req.body;
    if (!conceptId) throw fail(400, 'Concept proposal ID is required.');
    if (!req.file) throw fail(400, 'Please upload the completed and notarized PSC document (PDF).');

    const concept = await single(db.from('concept_proposals')
      .select('id,title,proponent_id').eq('id', conceptId).maybeSingle());
    if (!concept) throw fail(404, 'Proposal not found.');
    if (concept.proponent_id !== req.user.id) throw fail(403, 'Unauthorized access to this proposal.');

    // Save the uploaded notarized PDF
    const fileUrl = await saveContractFile(req.file, 'notarized-contracts');

    // Ensure detailed_proposal exists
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

    // Check if contract row exists
    const existingPsc = await single(db.from('professional_service_contracts')
      .select('id').eq('detailed_proposal_id', detail.id).maybeSingle());

    let pscRecord;
    if (existingPsc) {
      const { data, error: pscErr } = await db.from('professional_service_contracts').update({
        contract_file_url: fileUrl,
        is_notarized: true,
        prepared_by: req.user.id,
      }).eq('id', existingPsc.id).select('id,is_notarized,created_at,contract_file_url').single();
      if (pscErr) throw fail(503, `Could not update contract submission: ${pscErr.message}`);
      pscRecord = data;
    } else {
      const { data, error: pscErr } = await db.from('professional_service_contracts').insert({
        detailed_proposal_id: detail.id,
        contract_file_url: fileUrl,
        is_notarized: true,
        prepared_by: req.user.id,
      }).select('id,is_notarized,created_at,contract_file_url').single();
      if (pscErr) throw fail(503, `Could not save contract submission: ${pscErr.message}`);
      pscRecord = data;
    }

    res.status(201).json({
      success: true,
      message: 'Notarized Professional Service Contract submitted successfully.',
      data: {
        id: pscRecord.id,
        isNotarized: true,
        fileUrl: pscRecord.contract_file_url,
        submittedAt: pscRecord.created_at,
      },
    });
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

router.get('/contract-context/:conceptId', async (req, res, next) => {
  try {
    const db = req.lettersDb;
    const { conceptId } = req.params;
    if (!conceptId || !uuid.test(conceptId)) throw fail(400, 'Valid concept proposal ID is required.');

    const concept = await single(db.from('concept_proposals')
      .select('id,title,proponent_id,proposed_budget')
      .eq('id', conceptId).maybeSingle());
    if (!concept) throw fail(404, 'Concept proposal not found.');

    const proponent = await single(db.from('users')
      .select('id,first_name,middle_name,last_name,suffix,email,department_id,departments:department_id(id,name)')
      .eq('id', concept.proponent_id).maybeSingle());

    let detail = await single(db.from('detailed_proposals')
      .select('id').eq('concept_proposal_id', conceptId).maybeSingle());

    let psc = null;
    if (detail) {
      psc = await single(db.from('professional_service_contracts')
        .select('id,is_notarized,created_at')
        .eq('detailed_proposal_id', detail.id).maybeSingle());
    }

    const deptName = proponent?.departments?.name || 'College of Science and Mathematics';
    const studyLeader = proponent ? fullName(proponent) : 'Study Leader';

    const contractData = {
      contractNumber: `PSC-2026-${concept.id.slice(0, 4).toUpperCase()}`,
      durationMonths: '12',
      startDate: todayInManila(),
      endDate: new Date(new Date().setFullYear(new Date().getFullYear() + 1)).toISOString().split('T')[0],
      contractAmount: String(concept.proposed_budget || 180000),
      compensationArrangement: '',
      schoolYear: '',
      collegeDepartment: deptName,
      coResearchers: '',
      workPlan: '',
    };

    const signatories = {
      coordinator: 'Engr. John Alvarez',
      director: 'Dr. Roberto M. Bernardo',
      vicePresident: 'Dr. Joel G. Fernando',
      firstParty: 'Dr. Ma. Carla A. Ochotorena',
      secondParty: studyLeader,
    };

    res.json({
      success: true,
      data: {
        contractData,
        missingFields: [],
        lockedFields: [],
        studyLeader,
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
    const concepts = await rows(db.from('concept_proposals').select('id,title,proponent_id,submitted_at').order('submitted_at', { ascending: false }).limit(200));
    if (!concepts.length) return res.json({ success: true, data: [] });
    const conceptIds = concepts.map((item) => item.id);

    const [screenings, details, reviews, issued, revisions, clearances, pscs] = await Promise.all([
      rows(db.from('preliminary_screenings').select('proposal_id,decision,rejection_reason,reviewed_at').in('proposal_id', conceptIds)),
      rows(db.from('detailed_proposals').select('id,concept_proposal_id,detailed_file_url').in('concept_proposal_id', conceptIds)),
      rows(db.from('technical_reviews').select('id,detailed_proposal_id,evaluator_id,status,assessment_file_url,action_sheet_url,updated_at')),
      rows(db.from('official_letters').select('concept_proposal_id,template_code,recipient_id').in('concept_proposal_id', conceptIds)),
      rows(db.from('proposal_revisions').select('id,detailed_proposal_id,revision_number,revised_file_url,revision_history_file_url,submitted_at').order('revision_number', { ascending: false }).order('submitted_at', { ascending: false }).order('id', { ascending: false })),
      rows(db.from('technical_clearances').select('detailed_proposal_id')),
      rows(db.from('professional_service_contracts').select('id,detailed_proposal_id,created_at')),
    ]);
    const personIds = [...new Set([...concepts.map((item) => item.proponent_id), ...reviews.map((item) => item.evaluator_id)])];
    const people = personIds.length ? await rows(db.from('users').select('id,first_name,middle_name,last_name,suffix').in('id', personIds)) : [];
    const names = new Map(people.map((person) => [person.id, fullName(person)]));
    const detailsByConcept = new Map(details.map((item) => [item.concept_proposal_id, item]));
    const result = concepts.map((proposal) => {
      const screening = screenings.find((item) => item.proposal_id === proposal.id);
      const detail = detailsByConcept.get(proposal.id);
      const proposalReviews = detail ? reviews.filter((item) => item.detailed_proposal_id === detail.id) : [];
      const proposalRevisions = detail ? revisions.filter((item) => item.detailed_proposal_id === detail.id) : [];
      const hasClearance = Boolean(detail && clearances.some((item) => item.detailed_proposal_id === detail.id));
      const hasPsc = Boolean(detail && pscs.some((item) => item.detailed_proposal_id === detail.id));
      const issuedCodes = issued.filter((item) => item.concept_proposal_id === proposal.id);
      return {
        id: proposal.id,
        conceptProposalId: proposal.id,
        title: proposal.title,
        proponentId: proposal.proponent_id,
        proponentName: names.get(proposal.proponent_id) || 'Unknown proponent',
        screeningDecision: screening?.decision || 'PASS',
        screeningReady: Boolean(screening),
        invitationReady: proposalReviews.length > 0,
        certificateReady: hasClearance,
        contractReady: true,
        contractIssued: hasPsc,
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

  if (isScreening) {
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
      rows(db.from('technical_reviews').select('id,status,assessment_file_url,action_sheet_url,evaluator:users!technical_reviews_evaluator_id_fkey(first_name,middle_name,last_name,suffix)').eq('detailed_proposal_id', detail.id)),
    ]);
    revision = revs[0] || null;
    technicalReviews = revRows;
    if (!input.headApprovalConfirmed) {
      const blocker = clearanceProblem(detail, technicalReviews, revision);
      if (blocker) throw fail(400, blocker);
    }
  } else if (isContract) {
    recipient = await single(db.from('users').select('id,first_name,middle_name,last_name,suffix').eq('id', concept.proponent_id).maybeSingle());
    detail = await single(db.from('detailed_proposals').select('id').eq('concept_proposal_id', conceptId).maybeSingle());
  }

  const cleanSignatories = {
    coordinator: cleanName(signatories.coordinator),
    director: cleanName(signatories.director),
    vicePresident: cleanName(signatories.vicePresident),
    firstParty: cleanName(signatories.firstParty),
    secondParty: cleanName(signatories.secondParty) || (recipient ? fullName(recipient) : 'Study Leader'),
  };
  const cleanSignatures = {
    coordinator: cleanSignature(signatures.coordinator),
    director: cleanSignature(signatures.director),
    vicePresident: cleanSignature(signatures.vicePresident),
    firstParty: cleanSignature(signatures.firstParty),
    secondParty: cleanSignature(signatures.secondParty),
  };
  const html = renderLetter({
    templateCode, title: concept.title, recipient, letterDate, signatories: cleanSignatories, signatures: cleanSignatures,
    screeningDecision: screening?.decision, screeningReason: screening?.rejection_reason,
    contractData: input.contractData || {},
  });
  const variables = {
    title: concept.title, recipientName: fullName(recipient), signatories: cleanSignatories, signatures: cleanSignatures,
    screeningDecision: screening?.decision, screeningReason: screening?.rejection_reason,
    reviewIds: review ? [review.id] : [], attachments,
    contractData: input.contractData || {},
    ...(isCertificate ? { headApprovalConfirmed: true, revision: revision || null, technicalReviews: technicalReviews || [], detailedProposalId: detail?.id || null, forwardingStatus: 'READY_FOR_REO' } : {}),
  };
  return {
    conceptId, templateCode, letterDate, recipientId: recipient.id,
    variables, html, hash: digest(html),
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
      let detail = await single(req.lettersDb.from('detailed_proposals').select('id').eq('concept_proposal_id', conceptId).maybeSingle());
      if (!detail) {
        const { data: newDetail, error: detailErr } = await req.lettersDb.from('detailed_proposals').insert({
          concept_proposal_id: conceptId,
          proponent_id: letter.recipientId,
          detailed_file_url: `https://wmsu-rdec.ph/proposals/${conceptId}/detailed.pdf`,
        }).select('id').single();
        if (detailErr) throw fail(503, `Could not initialize proposal details: ${detailErr.message}`);
        detail = newDetail;
      }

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
    const existing = await single(req.lettersDb.from('official_letters').select('id')
      .eq('concept_proposal_id', conceptId).eq('template_code', templateCode).eq('recipient_id', letter.recipientId).maybeSingle());

    let recordData;
    if (existing) {
      const { data, error } = await req.lettersDb.from('official_letters').update({
        letter_date: letter.letterDate,
        template_variables: letter.variables,
        rendered_html: letter.html,
        issued_by: req.user.id,
      }).eq('id', existing.id).select('id,issued_at').single();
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

router.get('/issued', async (req, res, next) => {
  try {
    const lettersPromise = rows(req.lettersDb.from('official_letters')
      .select('id,concept_proposal_id,template_code,letter_date,issued_at,template_variables')
      .order('issued_at', { ascending: false }).limit(200));

    const pscsPromise = rows(req.lettersDb.from('professional_service_contracts')
      .select('id,detailed_proposal_id,created_at,contract_file_url,is_notarized,prepared_by,detailed_proposals(concept_proposal_id,concept_proposals(title,proponent_id))')
      .order('created_at', { ascending: false }).limit(200));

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
      return {
        id: psc.id,
        concept_proposal_id: psc.detailed_proposals?.concept_proposal_id,
        template_code: CODES.contract,
        letter_date: psc.created_at ? psc.created_at.split('T')[0] : todayInManila(),
        issued_at: psc.created_at,
        is_notarized: Boolean(psc.is_notarized),
        template_variables: {
          title,
          recipientName: proponentName,
          contractData: {
            contractNumber: `PSC-${psc.id.slice(0, 8).toUpperCase()}`,
          },
        },
      };
    });

    const combined = [...letters, ...mappedPscs].sort((a, b) => new Date(b.issued_at) - new Date(a.issued_at));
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
      const propId = psc.detailed_proposals?.concept_proposals?.proponent_id;
      if (propId) {
        const user = await single(req.lettersDb.from('users').select('id,first_name,middle_name,last_name,suffix').eq('id', propId).maybeSingle());
        if (user) recipientName = fullName(user);
      }
      return res.json({
        success: true,
        data: {
          id: psc.id,
          rendered_html: psc.contract_file_url,
          is_notarized: Boolean(psc.is_notarized),
          template_variables: {
            title: psc.detailed_proposals?.concept_proposals?.title || 'Professional Service Contract',
            recipientName,
            contractData: {
              contractNumber: `PSC-${psc.id.slice(0, 8).toUpperCase()}`,
            },
          },
        },
      });
    }

    throw fail(404, 'Issued document not found.');
  } catch (error) { next(error); }
});

router.use((error, req, res, next) => {
  if (error.code === 'LIMIT_FILE_SIZE') { error.status = 400; error.message = 'The notarized PSC must be 25 MB or smaller.'; }
  if (!error.status) return next(error);
  res.status(error.status).json({ success: false, message: error.message });
});

module.exports = router;
