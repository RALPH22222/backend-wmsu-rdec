const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';

const {
  buildEvaluatorAssignmentEmail,
  sendEvaluatorAssignmentEmail,
  buildEmailOnlyAssignmentEmail,
  sendEmailOnlyAssignmentEmail,
} = require('../src/services/evaluatorAssignmentEmail');
const ndaDocx = require('../src/services/ndaDocx');
const actions = require('../src/services/pipelineActions');

test('buildEvaluatorAssignmentEmail includes portal access instructions, blind code, and temporary closure note when applicable', () => {
  const permanent = buildEvaluatorAssignmentEmail({
    reviewerName: 'Elena R. Cruz',
    email: 'elena@wmsu.edu.ph',
    code: 'TR-2026-ABCDEF',
    title: 'Rice Pest Resilience Study',
    reviewUrl: 'http://localhost:5173/evaluator/reviews/rev-1',
    loginUrl: 'http://localhost:5173/login',
    isTemporary: false,
  });
  assert.match(permanent.subject, /TR-2026-ABCDEF/);
  assert.ok(permanent.text.includes('TR-2026-ABCDEF'));
  assert.ok(permanent.text.includes('Rice Pest Resilience Study'));
  assert.ok(permanent.text.includes('elena@wmsu.edu.ph'));
  assert.ok(permanent.text.includes('http://localhost:5173/evaluator/reviews/rev-1'));
  assert.ok(permanent.html.includes('Non-Disclosure Undertaking'));
  assert.equal(permanent.text.includes('24 hours'), false);

  const temporary = buildEvaluatorAssignmentEmail({
    reviewerName: 'Temp Eval',
    email: 'temp@gmail.com',
    code: 'TR-2026-ABCDEF',
    title: 'Rice Pest Resilience Study',
    reviewUrl: 'http://localhost:5173/evaluator/reviews/rev-1',
    loginUrl: 'http://localhost:5173/login',
    isTemporary: true,
  });
  assert.ok(temporary.text.includes('24 hours'));
  assert.ok(temporary.html.includes('24 hours'));
});

test('sendEvaluatorAssignmentEmail renders and attaches the pre-filled NDA .docx and reports warnings on failures without throwing', async () => {
  const candidate = {
    id: 'eval-1',
    first_name: 'Elena',
    middle_name: 'R.',
    last_name: 'Cruz',
    email: 'elena@wmsu.edu.ph',
    is_temporary_evaluator: true,
  };

  let capturedMail = null;
  const sent = await sendEvaluatorAssignmentEmail({
    reviewId: 'rev-1',
    code: 'TR-2026-123456',
    title: 'Soil Microbiome Study',
    candidate,
    origin: 'http://localhost:5174',
  }, {
    emailConfigured: () => true,
    renderNda: ndaDocx.render,
    fileNameForNda: ndaDocx.fileNameFor,
    manilaDate: () => '2026-11-18',
    async sendNotificationEmail(payload) {
      capturedMail = payload;
      return 'msg-1';
    },
  });

  assert.equal(sent.status, 'SENT');
  assert.equal(sent.warning, null);
  assert.equal(capturedMail.recipient.email, 'elena@wmsu.edu.ph');
  assert.equal(capturedMail.recipient.name, 'Elena R. Cruz');
  assert.equal(capturedMail.attachments.length, 1);
  assert.equal(capturedMail.attachments[0].filename, 'NDA-TR-2026-123456.docx');
  assert.ok(Buffer.isBuffer(capturedMail.attachments[0].content));
  // DOCX is a ZIP archive starting with 'PK'
  assert.equal(capturedMail.attachments[0].content.subarray(0, 2).toString('utf8'), 'PK');
  assert.ok(capturedMail.html.includes('http://localhost:5174/evaluator/reviews/rev-1'));

  const notConfigured = await sendEvaluatorAssignmentEmail({
    reviewId: 'rev-1', code: 'TR-2026-123456', title: 'Study', candidate,
  }, { emailConfigured: () => false });
  assert.equal(notConfigured.status, 'NOT_CONFIGURED');
  assert.match(notConfigured.warning, /not configured/i);

  const failed = await sendEvaluatorAssignmentEmail({
    reviewId: 'rev-1', code: 'TR-2026-123456', title: 'Study', candidate,
  }, {
    emailConfigured: () => true,
    renderNda: ndaDocx.render,
    fileNameForNda: ndaDocx.fileNameFor,
    manilaDate: () => '2026-11-18',
    async sendNotificationEmail() { throw new Error('SMTP down'); },
  });
  assert.equal(failed.status, 'FAILED');
  assert.match(failed.warning, /could not be sent/i);

  const skipped = await sendEvaluatorAssignmentEmail({
    reviewId: 'rev-1', code: 'TR-2026-123456', title: 'Study', candidate: { id: 'e1' },
  }, { emailConfigured: () => true });
  assert.equal(skipped.status, 'SKIPPED');
  assert.equal(skipped.warning, null);
});

test('assignEvaluator delivers access instructions + NDA without failing the seat when email cannot send', async () => {
  const proposalId = '00000000-0000-4000-8000-000000000030';
  const evaluatorId = '00000000-0000-4000-8000-000000000031';
  const proposal = {
    id: proposalId,
    status: 'PENDING_ASSIGNMENT',
    current_round: 1,
    proponent_id: 'prop-1',
    proponent: { department_id: 4 },
    funding_classification: 'INSTITUTIONAL',
    detailed_file_url: 'https://example.supabase.co/storage/v1/object/sign/proposals/m.pdf',
    concept: { title: 'Coastal Mangrove Survey', screening: { decision: 'PASS' }, aihr: { verdict: 'PASS' } },
    reviews: [],
    declines: [],
    revisions: [],
    history: [],
  };
  const candidate = {
    id: evaluatorId,
    role: 'EVALUATOR',
    department_id: 4,
    email: 'reviewer@gmail.com',
    first_name: 'Jose',
    last_name: 'Rizal',
    is_temporary_evaluator: false,
  };
  const db = {
    from(table) {
      const q = {
        select: () => q,
        eq: () => q,
        order: () => q,
        insert(value) {
          proposal.reviews.push({ id: 'rev-new', ...value });
          return q;
        },
        update: () => q,
        async maybeSingle() {
          if (table === 'users') return { data: candidate, error: null };
          return { data: proposal, error: null };
        },
        async single() {
          return { data: { id: 'rev-new' }, error: null };
        },
        then(resolve) {
          return Promise.resolve({ data: [candidate], count: proposal.reviews.length, error: null }).then(resolve);
        },
      };
      return q;
    },
  };

  let mailed = null;
  const result = await actions.assignEvaluator(
    db,
    { proposalId, evaluatorId, actorId: 'head-1', origin: 'http://localhost:5173' },
    {
      async sendEvaluatorAssignmentEmail(payload) {
        mailed = payload;
        return { status: 'FAILED', warning: 'Access email failed.' };
      },
    },
  );

  assert.equal(result.proposal.panel.length, 1);
  assert.equal(mailed.reviewId, 'rev-new');
  assert.equal(mailed.title, 'Coastal Mangrove Survey');
  assert.equal(mailed.candidate.email, 'reviewer@gmail.com');
  // Combines same-department notice with email delivery warning cleanly.
  assert.match(result.warning, /Same department/);
  assert.match(result.warning, /Access email failed/);
});

test('buildEmailOnlyAssignmentEmail and assignEmailOnlyEvaluator send NDA without portal links or user accounts', async () => {
  const mail = buildEmailOnlyAssignmentEmail({
    reviewerName: 'Dr. External Specialist',
    code: 'TR-2026-EXT001',
    title: 'Marine Biodiversity Survey',
  });
  assert.match(mail.subject, /TR-2026-EXT001/);
  assert.ok(mail.text.includes('no portal account required'));
  assert.equal(mail.text.includes('/login'), false);
  assert.equal(mail.html.includes('/evaluator/reviews/'), false);

  let captured = null;
  const sent = await sendEmailOnlyAssignmentEmail(
    { reviewId: 'rev-ext', code: 'TR-2026-EXT001', title: 'Marine Biodiversity Survey', reviewerName: 'Dr. External Specialist', email: 'ext@uni.edu' },
    {
      emailConfigured: () => true,
      renderNda: ndaDocx.render,
      fileNameForNda: ndaDocx.fileNameFor,
      manilaDate: () => '2026-11-19',
      async sendNotificationEmail(payload) {
        captured = payload;
        return 'msg-ext-1';
      },
    },
  );
  assert.equal(sent.status, 'SENT');
  assert.equal(captured.recipient.email, 'ext@uni.edu');
  assert.equal(captured.attachments[0].filename, 'NDA-TR-2026-EXT001.docx');

  const proposalId = '00000000-0000-4000-8000-000000000090';
  const proposal = {
    id: proposalId,
    status: 'PENDING_ASSIGNMENT',
    current_round: 1,
    proponent_id: 'prop-1',
    proponent: { email: 'proponent@wmsu.edu.ph', department_id: 4 },
    funding_classification: 'INSTITUTIONAL',
    detailed_file_url: 'https://example.supabase.co/storage/v1/object/sign/proposals/m.pdf',
    concept: { title: 'Marine Biodiversity Survey', screening: { decision: 'PASS' }, aihr: { verdict: 'PASS' } },
    reviews: [],
    declines: [],
    revisions: [],
    history: [],
  };
  const db = {
    from() {
      const q = {
        select: () => q,
        eq: () => q,
        order: () => q,
        insert(value) {
          proposal.reviews.push({ id: 'rev-ext-1', ...value });
          return q;
        },
        update: () => q,
        async maybeSingle() { return { data: proposal, error: null }; },
        async single() { return { data: { id: 'rev-ext-1' }, error: null }; },
        then(resolve) { return Promise.resolve({ data: [], count: proposal.reviews.length, error: null }).then(resolve); },
      };
      return q;
    },
  };

  let mailed = null;
  const assigned = await actions.assignEmailOnlyEvaluator(
    db,
    { proposalId, name: 'Dr. External Specialist', email: 'ext@uni.edu', affiliation: 'Marine Biology', actorId: 'head-1' },
    { async sendEmailOnlyAssignmentEmail(payload) { mailed = payload; return { status: 'SENT', warning: null }; } },
  );
  assert.equal(assigned.proposal.panel.length, 1);
  assert.equal(assigned.proposal.panel[0].deliveryMode, 'EMAIL_ONLY');
  assert.equal(assigned.proposal.panel[0].evaluatorId, null);
  assert.equal(assigned.proposal.panel[0].evaluatorName, 'Dr. External Specialist');
  assert.equal(assigned.proposal.panel[0].evaluatorEmail, 'ext@uni.edu');
  assert.equal(assigned.proposal.panel[0].nda.state, 'REQUIRED');
  assert.equal(mailed.email, 'ext@uni.edu');
});
