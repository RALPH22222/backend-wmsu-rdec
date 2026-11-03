const rules = require('./aihrRules');
const queries = require('./aihrQueries');
const { dispatchAihrPassNotice } = require('./aihrPassNotice');
const { storeConceptFile, removeStoredFiles } = require('./pipelineStorage');
const { dispatchEnBancNotice, retractEnBancNotice } = require('./enBancNotice');

const RECALL_WARNING = 'The earlier approval email cannot be recalled; the portal copy was withdrawn and retained in staff history.';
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
  if (body.presentedOn !== facts.invitation.event_date) throw fail(400, 'The presentation date must match the sent AIHR invitation.');
  const scoresheetUrl = file ? await storeConceptFile(db, row.id, 'aihr-scoresheet', file) : existing.scoresheet_file_url;
  const now = new Date().toISOString();
  const { error } = await db.from('aihr_results').upsert({
    concept_proposal_id: row.id, verdict: body.verdict, score: input.score, presented_on: dateOrNull(body?.presentedOn),
    remarks: typeof body?.remarks === 'string' ? body.remarks.trim() : '', scoresheet_file_url: scoresheetUrl, logged_by: actorId, updated_at: now,
    ...(existing ? {} : { logged_at: now }),
  }, { onConflict: 'concept_proposal_id' });
  if (error) {
    if (file) await removeStoredFiles(db, [scoresheetUrl]);
    throw fail(['23505', '23514', '40P01'].includes(error.code) ? 409 : 503, `Unable to save the AIHR verdict: ${error.message}`);
  }
  let warning = input.warning;
  if (body.verdict === 'PASS') {
    try {
      const fresh = await mustLoad(db, row.id);
      const latest = one(fresh.aihr);
      if (latest?.verdict === 'PASS') {
        const delivery = await dispatchAihrPassNotice(db, { concept: { id: row.id, title: row.title, proponent_id: one(row.proponent)?.id }, result: latest, actorId });
        warning = [warning, delivery.warning].filter(Boolean).join(' ') || null;
      }
    } catch (failure) { warning = `The outcome was saved, but its notice could not be issued: ${failure.message} Save the same outcome again to retry.`; }
  }
  if (existing?.verdict === 'PASS' && (body.verdict !== existing.verdict || (body.remarks || '').trim() !== existing.remarks || dateOrNull(body.presentedOn) !== existing.presented_on)) warning = [warning, 'The earlier portal notice was superseded. A previously sent email cannot be recalled.'].filter(Boolean).join(' ');
  return { concept: queries.toAihrConcept(await mustLoad(db, row.id)), warning };
};

const recordDecision = async (db, { conceptId, actorId, body }) => {
  const row = await mustLoad(db, conceptId);
  const gate = rules.canDeliberate(queries.factsOf(row));
  if (!gate.ok) throw fail(409, gate.reason);
  const input = rules.validateDeliberationInput({ outcome: body?.outcome, note: body?.note, deliberatedOn: body?.deliberatedOn });
  if (!input.ok) throw fail(400, input.errors[0], { errors: input.errors });
  const note = typeof body?.note === 'string' ? body.note.trim() : '';
  const deliberatedOn = dateOrNull(body?.deliberatedOn);
  const { error } = await db.from('en_banc_decisions').upsert({
    concept_proposal_id: row.id, outcome: body.outcome, note,
    deliberated_on: deliberatedOn, decided_by: actorId, decided_at: new Date().toISOString(),
  }, { onConflict: 'concept_proposal_id' });
  if (error) throw fail(error.code === '23505' ? 409 : 503, `Unable to save the en banc decision: ${error.message}`);
  // Flow 5.1: an approval issues (or replaces) the notice; any other outcome removes it.
  let warning = null;
  if (body.outcome === 'APPROVED_FOR_IMPLEMENTATION') {
    const concept = { id: row.id, title: row.title, proponent_id: row.proponent_id || one(row.proponent)?.id || null };
    ({ warning } = await dispatchEnBancNotice(db, { concept, decision: { deliberated_on: deliberatedOn, note }, actorId }));
  } else if ((await retractEnBancNotice(db, row.id)).emailWasSent) {
    warning = RECALL_WARNING;
  }
  return { concept: queries.toAihrConcept(await mustLoad(db, row.id)), warning: warning || null };
};

const withdrawDecision = async (db, { conceptId }) => {
  const row = await mustLoad(db, conceptId);
  if (!one(row.en_banc)) throw fail(404, 'No en banc decision to withdraw.');
  const gate = rules.canDeliberate(queries.factsOf(row));
  if (!gate.ok) throw fail(409, gate.reason);
  // Retract first: if it fails the decision is still there, so the withdraw can be retried (or the approval re-saved).
  const { emailWasSent } = await retractEnBancNotice(db, row.id);
  const { error } = await db.from('en_banc_decisions').delete().eq('concept_proposal_id', row.id);
  if (error) throw fail(503, `Unable to withdraw the en banc decision: ${error.message}`);
  return { concept: queries.toAihrConcept(await mustLoad(db, row.id)), warning: emailWasSent ? RECALL_WARNING : null };
};

module.exports = { logVerdict, recordDecision, withdrawDecision };
