const { test } = require('node:test');
const assert = require('node:assert/strict');
const nodemailer = require('nodemailer');
const { CODES, renderLetter } = require('../src/services/letterTemplates');
const { newDispatch, previewScreeningDispatch, dispatchScreeningLetter, approveScreeningLetter, getProposalScreeningLetter } = require('../src/services/screeningDispatch');

// In-memory query double applies the same version predicate used for concurrent writes.
function fixture(decision = 'PASS', hold = false) {
  const person = { id: 'owner', first_name: 'Test', last_name: 'Proponent', email: 'test@example.org' };
  const reason = decision === 'FAIL' ? 'Explain the research method and revise the budget.' : 'Clarify the objectives in the detailed proposal.';
  const letter = {
    id: 'letter', concept_proposal_id: 'concept', recipient_id: person.id, template_code: CODES.screening,
    letter_date: '2026-10-14', issued_at: '2026-10-14T01:00:00Z',
    rendered_html: renderLetter({ templateCode: CODES.screening, title: 'Test proposal', recipient: person, letterDate: '2026-10-14', screeningDecision: decision, screeningReason: reason }),
    template_variables: { title: 'Test proposal', screeningDecision: decision, screeningReason: reason, dispatch: newDispatch(hold) },
  };
  const tables = { official_letters: [letter], users: [person], concept_proposals: [{ id: 'concept', proponent_id: person.id }], preliminary_screenings: [{ proposal_id: 'concept', decision, rejection_reason: reason }] };
  const db = { from(table) {
    const predicates = [];
    let patch;
    const value = (row, key) => key === 'template_variables->dispatch->>version' ? row.template_variables.dispatch.version : row[key];
    const query = {
      select() { return query; },
      eq(key, expected) { predicates.push((row) => value(row, key) === expected); return query; },
      is(key, expected) { predicates.push((row) => (value(row, key) ?? null) === expected); return query; },
      update(payload) { patch = payload; return query; },
      async maybeSingle() {
        const row = tables[table].find((candidate) => predicates.every((predicate) => predicate(candidate)));
        if (row && patch) Object.assign(row, patch);
        return { data: row ? structuredClone(row) : null };
      },
    };
    return query;
  } };
  return { db, letter, tables };
}

function mail(t, sendMail) {
  for (const [key, value] of Object.entries({ SMTP_HOST: 'mail.example.org', SMTP_PORT: '587', SMTP_SECURE: 'false', SMTP_USER: 'test', SMTP_PASS: 'test', SMTP_FROM_EMAIL: 'rpdu@example.org' })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  t.mock.method(nodemailer, 'createTransport', () => ({ sendMail }));
}

test('PASS and FAIL send a PDF once; failed letter includes rejection reasons', async (t) => {
  let sent = 0;
  mail(t, async (message) => {
    sent++;
    assert.equal(message.attachments[0].contentType, 'application/pdf');
    assert.equal(message.to.address, 'test@example.org');
    const feedback = sent === 1 ? 'Clarify the objectives in the detailed proposal.' : 'Explain the research method and revise the budget.';
    assert.ok(message.html.includes(feedback));
    assert.ok(message.text.includes(feedback));
    return { accepted: ['test@example.org'], messageId: `message-${sent}` };
  });
  for (const decision of ['PASS', 'FAIL']) {
    const { db, letter } = fixture(decision);
    if (decision === 'FAIL') assert.match(letter.rendered_html, /Explain the research method and revise the budget/);
    const preview = await previewScreeningDispatch(db, 'letter');
    const first = await dispatchScreeningLetter(db, 'letter', 'both', 'staff', async () => Buffer.from('%PDF'), preview.digest);
    assert.equal(first.emailStatus, 'sent');
    assert.ok(first.portalSentAt);
    await dispatchScreeningLetter(db, 'letter', 'both', 'staff', async () => assert.fail('must not render again'), preview.digest);
  }
  assert.equal(sent, 2);
});

test('held letters cannot publish or email until approval is explicitly recorded', async () => {
  const { db, letter } = fixture('PASS', true);
  const preview = await previewScreeningDispatch(db, 'letter');
  for (const channel of ['portal', 'email', 'both']) {
    await assert.rejects(dispatchScreeningLetter(db, 'letter', channel, 'staff', () => assert.fail('must not generate PDF'), preview.digest), /held for approval/);
  }
  assert.equal(letter.template_variables.dispatch.portalSentAt, null);
  const input = { confirmed: true, approvalName: 'Director', digest: preview.digest, version: letter.template_variables.dispatch.version };
  await assert.rejects(approveScreeningLetter(db, 'letter', 'staff', { ...input, confirmed: false }), /Confirm approval/);
  await assert.rejects(approveScreeningLetter(db, 'letter', 'staff', { ...input, version: 'stale' }), /changed/);
  await approveScreeningLetter(db, 'letter', 'staff', input);
  assert.equal(letter.template_variables.dispatch.approvedBy, 'staff');
  assert.equal(letter.template_variables.dispatch.approvalName, 'Director');
  assert.ok(letter.template_variables.dispatch.approvedAt);
  const result = await dispatchScreeningLetter(db, 'letter', 'portal', 'staff', () => assert.fail('portal only'), preview.digest);
  assert.ok(result.portalSentAt);
});

test('changed recipient or screening feedback prevents sending a stale letter', async () => {
  for (const change of ['recipient', 'feedback']) {
    const { db, tables } = fixture();
    const preview = await previewScreeningDispatch(db, 'letter');
    if (change === 'recipient') tables.users[0].email = 'changed@example.org';
    else tables.preliminary_screenings[0].rejection_reason = 'New comments';
    await assert.rejects(dispatchScreeningLetter(db, 'letter', 'portal', 'staff', () => assert.fail(), preview.digest), (error) => error.status === 409);
  }
});

test('rejected email preserves portal delivery and retries without duplicating publication', async (t) => {
  let attempts = 0;
  mail(t, async () => {
    if (++attempts === 1) throw Object.assign(new Error('rejected'), { responseCode: 550 });
    return { accepted: ['test@example.org'], messageId: 'retry-success' };
  });
  const { db, letter } = fixture();
  const { digest } = await previewScreeningDispatch(db, 'letter');
  await assert.rejects(dispatchScreeningLetter(db, 'letter', 'both', 'staff', async () => Buffer.from('%PDF'), digest), /could not be sent/);
  const firstPortalDate = letter.template_variables.dispatch.portalSentAt;
  assert.ok(firstPortalDate);
  assert.equal(letter.template_variables.dispatch.emailStatus, 'failed');
  await dispatchScreeningLetter(db, 'letter', 'both', 'staff', async () => Buffer.from('%PDF'), digest);
  assert.equal(letter.template_variables.dispatch.portalSentAt, firstPortalDate);
  assert.equal(letter.template_variables.dispatch.emailStatus, 'sent');
  assert.equal(attempts, 2);
});

test('uncertain SMTP outcome blocks a second attempt', async (t) => {
  let attempts = 0;
  mail(t, async () => { attempts++; throw new Error('connection lost'); });
  const { db } = fixture();
  const { digest } = await previewScreeningDispatch(db, 'letter');
  await assert.rejects(dispatchScreeningLetter(db, 'letter', 'both', 'staff', async () => Buffer.from('%PDF'), digest), /could not be confirmed/);
  await assert.rejects(dispatchScreeningLetter(db, 'letter', 'both', 'staff', async () => Buffer.from('%PDF'), digest), /uncertain/);
  assert.equal(attempts, 1);
});

test('proposal lookup resumes a held letter with its version and recipient', async () => {
  const { db, letter } = fixture('FAIL', true);
  const result = await getProposalScreeningLetter(db, 'concept');
  assert.equal(result.version, letter.template_variables.dispatch.version);
  assert.equal(result.approvalRequired, true);
  assert.equal(result.recipientEmail, 'test@example.org');
  assert.equal(await getProposalScreeningLetter(db, 'missing'), null);
});
