const test = require('node:test');
const assert = require('node:assert/strict');

test('PSC status lifecycle stages and markers resolve correctly', () => {
  const PSC_STAGES = {
    AWAITING_SIGNED: { code: 'AWAITING_SIGNED', label: 'Awaiting Signed PSC', stepNumber: 1 },
    SIGNED_RECEIVED: { code: 'SIGNED_RECEIVED', label: 'Signed PSC Received', stepNumber: 2 },
    ACKNOWLEDGED: { code: 'ACKNOWLEDGED', label: 'Acknowledged (Page 6 Complete)', stepNumber: 3 },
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

  // 1. Initial State: not notarized, no marker -> AWAITING_SIGNED
  const initialPsc = {
    id: 'psc-1',
    is_notarized: false,
    contract_file_url: 'https://example.com/psc.pdf',
  };
  assert.equal(resolvePscStage(initialPsc).code, 'AWAITING_SIGNED');

  // 2. Mark Signed PSC Received: adds marker -> SIGNED_RECEIVED
  const markedUrl = applyPscStageMarker(initialPsc.contract_file_url, 'SIGNED_RECEIVED');
  const receivedPsc = { ...initialPsc, contract_file_url: markedUrl };
  assert.equal(resolvePscStage(receivedPsc).code, 'SIGNED_RECEIVED');
  assert.equal(resolvePscStage(receivedPsc).label, 'Signed PSC Received');

  // Works with HTML content too
  const htmlPsc = { id: 'psc-2', is_notarized: false, contract_file_url: '<div>Contract</div>' };
  const markedHtml = applyPscStageMarker(htmlPsc.contract_file_url, 'SIGNED_RECEIVED');
  assert.match(markedHtml, /^<!-- PSC_STAGE:SIGNED_RECEIVED -->/);
  assert.equal(resolvePscStage({ ...htmlPsc, contract_file_url: markedHtml }).code, 'SIGNED_RECEIVED');

  // 3. Mark Acknowledged (Page 6 Complete): is_notarized = true -> ACKNOWLEDGED
  const acknowledgedPsc = { ...receivedPsc, is_notarized: true };
  assert.equal(resolvePscStage(acknowledgedPsc).code, 'ACKNOWLEDGED');
  assert.equal(resolvePscStage(acknowledgedPsc).label, 'Acknowledged (Page 6 Complete)');

  // 4. Revert to AWAITING_SIGNED: cleans marker and is_notarized = false
  const revertedUrl = applyPscStageMarker(markedUrl, 'AWAITING_SIGNED');
  const revertedPsc = { ...acknowledgedPsc, is_notarized: false, contract_file_url: revertedUrl };
  assert.equal(resolvePscStage(revertedPsc).code, 'AWAITING_SIGNED');
});
