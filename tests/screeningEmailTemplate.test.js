const { test } = require('node:test');
const assert = require('node:assert/strict');
const { screeningEmailTemplate } = require('../src/services/screeningEmailTemplate');
const { CODES, renderLetter } = require('../src/services/letterTemplates');

test('PASS and FAIL include screening comments in HTML, plain text and PDF letter source', () => {
  for (const decision of ['PASS', 'FAIL']) {
    const comments = 'Objectives:\nClarify the target population.\n\nBudget:\nExplain the transport costs.';
    const message = screeningEmailTemplate({ recipient: { name: 'Ralph' }, title: 'Community research', decision, comments });
    assert.ok(message.text.includes(comments));
    assert.ok(message.html.includes('Objectives:<br>Clarify the target population.<br><br>Budget:'));
    assert.match(message.html, /WMSU-screening-result.pdf/);
    assert.ok(message.subject.includes(decision === 'PASS' ? 'Passed' : 'Did not pass'));
    assert.ok(message.html.includes(decision === 'PASS' ? 'does not constitute final funding approval' : 'cannot proceed to detailed submission'));
    const letter = renderLetter({ templateCode: CODES.screening, recipient: { first_name: 'Ralph' }, title: 'Community research', letterDate: '2026-10-15', screeningDecision: decision, screeningReason: comments });
    assert.match(letter, /RPDU screening comments:/);
    assert.match(letter, /Clarify the target population/);
  }
});

test('HTML escapes proponent text and preserves missing-feedback meaning', () => {
  const input = { recipient: { name: '<img src=x onerror=alert(1)>' }, title: '<script>alert(1)</script>', decision: 'FAIL', comments: '<a href="bad">Text</a> & feedback' };
  const message = screeningEmailTemplate(input);
  assert.ok(!message.html.includes('<script>'));
  assert.ok(!message.html.includes('<img'));
  assert.ok(!message.html.includes('<a href='));
  assert.ok(message.html.includes('&lt;a href=&quot;bad&quot;&gt;Text&lt;/a&gt; &amp; feedback'));
  assert.ok(message.text.includes(input.comments));
  assert.match(screeningEmailTemplate({ ...input, comments: null }).html, /No additional screening comments were recorded/);
});
