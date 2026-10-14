const express = require('express');
const { listScreeningDispatch, previewScreeningDispatch, dispatchScreeningLetter, getProposalScreeningLetter, approveScreeningLetter } = require('../../services/screeningDispatch');

module.exports = (generatePdf) => {
  const router = express.Router();
  // Mounted after the letter desk's authenticated RPDU/Admin middleware.
  const validId = (id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
  router.get('/proposal/:id', async (req, res, next) => {
    try {
      if (!validId(req.params.id)) throw Object.assign(new Error('Invalid proposal ID.'), { status: 400 });
      res.json({ success: true, data: await getProposalScreeningLetter(req.lettersDb, req.params.id) });
    } catch (error) { next(error); }
  });
  router.post('/:id/approve', async (req, res, next) => {
    try {
      if (!validId(req.params.id)) throw Object.assign(new Error('Invalid letter ID.'), { status: 400 });
      res.json({ success: true, data: await approveScreeningLetter(req.lettersDb, req.params.id, req.user.id, req.body) });
    } catch (error) { next(error); }
  });
  router.get('/', async (req, res, next) => {
    try { res.json({ success: true, data: await listScreeningDispatch(req.lettersDb) }); } catch (error) { next(error); }
  });
  router.get('/:id', async (req, res, next) => {
    try {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.id)) throw Object.assign(new Error('Invalid letter ID.'), { status: 400 });
      res.json({ success: true, data: await previewScreeningDispatch(req.lettersDb, req.params.id) });
    } catch (error) { next(error); }
  });
  router.post('/:id', async (req, res, next) => {
    try {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.id)) throw Object.assign(new Error('Invalid letter ID.'), { status: 400 });
      res.json({ success: true, data: await dispatchScreeningLetter(req.lettersDb, req.params.id, req.body?.channel, req.user.id, generatePdf, req.body?.digest) });
    } catch (error) { next(error); }
  });
  return router;
};
