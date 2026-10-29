const { test } = require('node:test');
const assert = require('node:assert/strict');
const { dispatchAihrPassNotice, renderAihrPassNotice } = require('../src/services/aihrPassNotice');
const input = { concept: { id: 'concept', title: 'Research <title>', proponent_id: 'owner' }, result: { verdict: 'PASS', remarks: 'Recorded outcome', presented_on: null }, actorId: 'staff' };

function fixture() {
  let letter = null;
  const db = { from(table) {
    let change, expected, insert;
    const q = { select: () => q, eq(key, value) { if (key === 'template_variables->dispatch->>emailStatus') expected = value; return q; }, is: () => q,
      insert(value) { insert = value; return q; }, update(value) { change = value; return q; },
      result() {
        if (table === 'users') return { data: { id: 'owner', first_name: 'Test', last_name: 'Recipient', email: 'test@example.org' } };
        if (insert) { if (letter) return { error: { code: '23505' } }; letter = { id: 'letter', ...insert }; }
        if (change) { if (expected && letter.template_variables.dispatch.emailStatus !== expected) return { data: [] }; letter = { ...letter, ...change }; return { data: [{ id: letter.id }] }; }
        return { data: letter };
      }, maybeSingle() { return Promise.resolve(q.result()); }, single() { return q.maybeSingle(); }, then(resolve, reject) { return Promise.resolve(q.result()).then(resolve, reject); } };
    return q;
  } };
  return { db, letter: () => letter };
}

test('direct PASS notice states qualification, optional update and no fabricated en banc or signatory', () => {
  const html = renderAihrPassNotice({ title: '<Research>', recipient: { first_name: 'Test' }, letterDate: '2026-10-29' });
  assert.match(html, /&lt;Research&gt;/);
  assert.match(html, /identical second upload is not required/);
  assert.doesNotMatch(html, /after the en banc|John Alvarez|signature-image/);
});
test('concurrent notice retries produce one portal notice and one email', async () => {
  const f = fixture(); let sent = 0;
  const deps = { emailConfigured: () => true, sendNotificationEmail: async () => { sent++; return 'message'; } };
  await Promise.all([dispatchAihrPassNotice(f.db, input, deps), dispatchAihrPassNotice(f.db, input, deps)]);
  await dispatchAihrPassNotice(f.db, input, deps);
  assert.equal(sent, 1);
  assert.equal(f.letter().template_variables.dispatch.emailStatus, 'sent');
});
test('portal remains available without SMTP and uncertain email is never resent automatically', async () => {
  const f = fixture();
  assert.match((await dispatchAihrPassNotice(f.db, input, { emailConfigured: () => false })).warning, /not configured/);
  let attempts = 0;
  const deps = { emailConfigured: () => true, sendNotificationEmail: async () => { attempts++; throw Object.assign(new Error('timeout'), { code: 'DELIVERY_UNCERTAIN' }); } };
  await dispatchAihrPassNotice(f.db, input, deps);
  await dispatchAihrPassNotice(f.db, input, deps);
  assert.equal(attempts, 1);
  assert.equal(f.letter().template_variables.dispatch.emailStatus, 'uncertain');
});
