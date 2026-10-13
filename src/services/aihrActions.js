const rules = require('./aihrRules');
const queries = require('./aihrQueries');
const { storeConceptFile } = require('./pipelineStorage');

const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const one = (value) => (Array.isArray(value) ? value[0] : value) || null;
const dateOrNull = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

const mustLoad = async (db, conceptId) => {
  const row = await queries.loadAihrConcept(db, conceptId);
  if (!row) throw fail(404, 'Concept proposal not found or it has not passed preliminary screening.');
  return row;
};

const logVerdict = async (db, { conceptId, actorId, body, file }) => {
  const row = await mustLoad(db, conceptId);
  const facts = queries.factsOf(row);
  const gate = rules.canLogVerdict(facts);
  if (!gate.ok) throw fail(409, gate.reason);
  const existing = one(row.aihr);
  const input = rules.validateVerdictInput({ verdict: body?.verdict, score: body?.score, presentedOn: body?.presentedOn, remarks: body?.remarks, hasFile: Boolean(file) || Boolean(existing) });
  if (!input.ok) throw fail(400, input.errors[0], { errors: input.errors });
  const scoresheetUrl = file ? await storeConceptFile(db, row.id, 'aihr-scoresheet', file) : existing.scoresheet_file_url;
  const now = new Date().toISOString();
  const { error } = await db.from('aihr_results').upsert({
    concept_proposal_id: row.id, verdict: body.verdict, score: input.score, presented_on: dateOrNull(body?.presentedOn),
    remarks: typeof body?.remarks === 'string' ? body.remarks.trim() : '', scoresheet_file_url: scoresheetUrl, logged_by: actorId, updated_at: now,
    ...(existing ? {} : { logged_at: now }),
  }, { onConflict: 'concept_proposal_id' });
  if (error) throw fail(error.code === '23505' ? 409 : 503, `Unable to save the AIHR verdict: ${error.message}`);
  return { concept: queries.toAihrConcept(await mustLoad(db, row.id)), warning: input.warning };
};

const recordDecision = async (db, { conceptId, actorId, body }) => {
  const row = await mustLoad(db, conceptId);
  const gate = rules.canDeliberate(queries.factsOf(row));
  if (!gate.ok) throw fail(409, gate.reason);
  const input = rules.validateDeliberationInput({ outcome: body?.outcome, note: body?.note, deliberatedOn: body?.deliberatedOn });
  if (!input.ok) throw fail(400, input.errors[0], { errors: input.errors });
  const { error } = await db.from('en_banc_decisions').upsert({
    concept_proposal_id: row.id, outcome: body.outcome, note: typeof body?.note === 'string' ? body.note.trim() : '',
    deliberated_on: dateOrNull(body?.deliberatedOn), decided_by: actorId, decided_at: new Date().toISOString(),
  }, { onConflict: 'concept_proposal_id' });
  if (error) throw fail(error.code === '23505' ? 409 : 503, `Unable to save the en banc decision: ${error.message}`);
  return queries.toAihrConcept(await mustLoad(db, row.id));
};

const withdrawDecision = async (db, { conceptId }) => {
  const row = await mustLoad(db, conceptId);
  if (!one(row.en_banc)) throw fail(404, 'No en banc decision to withdraw.');
  const gate = rules.canDeliberate(queries.factsOf(row));
  if (!gate.ok) throw fail(409, gate.reason);
  const { error } = await db.from('en_banc_decisions').delete().eq('concept_proposal_id', row.id);
  if (error) throw fail(503, `Unable to withdraw the en banc decision: ${error.message}`);
  return queries.toAihrConcept(await mustLoad(db, row.id));
};

module.exports = { logVerdict, recordDecision, withdrawDecision };
