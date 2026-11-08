const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const uploads = require('../src/middlewares/upload/pipelineUpload');

test('detailed proposals accept only PDF/Word while other preview uploads retain their image support and size limits', async (t) => {
  const app = express();
  const routes = { detailed: ['uploadDetailedProposal', 'detailed_file'], revision: ['uploadRevision', 'revised_file'], review: ['uploadReviewSubmission', 'assessment_file'], aihr: ['uploadAihrScoresheet', 'scoresheet_file'], external: ['uploadExternalFundingRequest', 'request_form_file'] };
  for (const [route, [middleware]] of Object.entries(routes)) app.post(`/${route}`, uploads[middleware], (req, res) => res.json({ files: Object.values(req.files).flat().map((file) => file.mimetype) }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve, reject) => { server.closeAllConnections(); server.close((error) => error ? reject(error) : resolve()); }));
  const send = async (route, name, type, bytes) => {
    const form = new FormData();
    form.append(routes[route][1], new Blob([bytes], { type }), name);
    return fetch(`http://127.0.0.1:${server.address().port}/${route}`, { method: 'POST', body: form });
  };
  const images = [
    ['scan.JPEG', 'image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0x00])],
    ['scan.png', 'image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    ['scan.gif', 'image/gif', Buffer.from('GIF89a')],
    ['scan.webp', 'image/webp', Buffer.from('RIFF0000WEBP')],
  ];
  for (const route of ['revision', 'review']) {
    for (const [name, type, bytes] of images) assert.equal((await send(route, name, type, bytes)).status, 200, `${route} ${type}`);
  }
  for (const route of Object.keys(routes)) {
    for (const [name, type] of [['paper.pdf', 'application/pdf'], ['paper.doc', 'application/msword'], ['paper.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']]) {
      assert.equal((await send(route, name, type, Buffer.from('document'))).status, 200, `${route} ${type}`);
    }
  }
  for (const route of ['detailed', 'aihr', 'external']) {
    for (const image of images) {
      const response = await send(route, ...image);
      assert.equal(response.status, 400, `${route} rejects ${image[0]}`);
      assert.equal((await response.json()).code, 'INVALID_FILE_TYPE');
    }
  }
  for (const [name, type, bytes] of [['scan.svg', 'image/svg+xml', Buffer.from('<svg/>')], ['scan.png', 'image/png', Buffer.from('<svg/>')], ['scan.jpg', 'image/png', images[1][2]], ['paper.doc', 'application/pdf', Buffer.from('%PDF')], ['scan.exe', 'image/jpeg', images[0][2]]]) {
    const response = await send('revision', name, type, bytes);
    assert.equal(response.status, 400, `${name} ${type}`);
    assert.equal((await response.json()).code, 'INVALID_FILE_TYPE');
  }
  for (const [name, type] of [['paper.PDF', 'application/pdf'], ['paper.DOC', 'application/msword'], ['paper.DOCX', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']]) {
    assert.equal((await send('detailed', name, type, Buffer.from('document'))).status, 200, name);
  }
  assert.equal((await send('detailed', 'disguised.pdf', 'image/png', images[1][2])).status, 400, 'An allowed extension cannot override a disallowed MIME type');
  const tooLarge = await send('detailed', 'large.pdf', 'application/pdf', Buffer.alloc(uploads.MAX_FILE_SIZE + 1));
  assert.equal(tooLarge.status, 400);
  assert.equal((await tooLarge.json()).code, 'LIMIT_FILE_SIZE');
});

test('the NDA upload accepts PDF and image scans but refuses Word documents', async (t) => {
  const app = express();
  app.post('/nda', uploads.uploadNda, (req, res) => res.json({ files: Object.values(req.files).flat().map((file) => file.mimetype) }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve, reject) => { server.closeAllConnections(); server.close((error) => error ? reject(error) : resolve()); }));
  const send = (name, type, bytes) => {
    const form = new FormData();
    form.append('nda', new Blob([bytes], { type }), name);
    return fetch(`http://127.0.0.1:${server.address().port}/nda`, { method: 'POST', body: form });
  };
  assert.equal((await send('nda.pdf', 'application/pdf', Buffer.from('%PDF'))).status, 200);
  assert.equal((await send('nda.png', 'image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).status, 200);
  for (const [name, type] of [['nda.doc', 'application/msword'], ['nda.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']]) {
    const response = await send(name, type, Buffer.from('document'));
    assert.equal(response.status, 400, name);
    const body = await response.json();
    assert.equal(body.code, 'INVALID_FILE_TYPE');
    assert.match(body.message, /Allowed: PDF, JPEG, PNG, WebP, and GIF\.$/);
  }
});
