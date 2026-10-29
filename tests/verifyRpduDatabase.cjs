// Explicit local-only integration check. Requires a disposable PostgreSQL 17 cluster and a private read-only snapshot.
// node tests/verifyRpduDatabase.cjs C:/path/to/psql.exe C:/path/to/snapshot.json
const { spawnSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const [psql, snapshotPath] = process.argv.slice(2);
if (!psql || !snapshotPath) throw new Error('Provide psql.exe and the private proposal snapshot path.');
const args = ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', '55439', '-U', 'postgres', '-d', 'postgres'];
const quote = (value) => value == null ? 'NULL' : `'${String(value).replaceAll("'", "''")}'`;
const run = (sql, fails = false) => {
  const result = spawnSync(psql, args, { input: sql, encoding: 'utf8' });
  if (fails) assert.notEqual(result.status, 0, 'Expected a database guard to reject the mutation');
  else assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
const source = snapshot.proposals.find((p) => p.detailed_file_url?.includes('/storage/'));
if (!source) throw new Error('A real received manuscript is required for the local test.');
const head = snapshot.users.find((u) => u.role === 'ADMIN' || (u.role === 'RPDU' && u.is_rpdu_head));
const staff = snapshot.users.find((u) => u.role === 'RPDU' && !u.is_rpdu_head);
const evaluator = snapshot.users.find((u) => u.role === 'EVALUATOR' && u.id !== source.proponent_id);
if (!head || !staff || !evaluator) throw new Error('Snapshot needs Head/ADMIN, staff and evaluator roles.');
const c = quote(source.concept_proposal_id), d = quote(source.id), owner = quote(source.proponent_id), actor = quote(head.id), reviewer = quote(evaluator.id);
const file = quote(source.detailed_file_url);
const other = quote(snapshot.proposals.find((p) => p.id !== source.id && p.detailed_file_url?.includes('/storage/'))?.detailed_file_url);
if (other === 'NULL') throw new Error('A second real document reference is required.');

run(`
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
CREATE TABLE users(id uuid PRIMARY KEY, role text, is_rpdu_head boolean);
CREATE TABLE concept_proposals(id uuid PRIMARY KEY, proponent_id uuid, title text);
CREATE TABLE detailed_proposals(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),concept_proposal_id uuid NOT NULL UNIQUE REFERENCES concept_proposals(id),proponent_id uuid,detailed_file_url text NOT NULL,submitted_at timestamptz,updated_at timestamptz,status text DEFAULT 'PENDING_ASSIGNMENT',current_round int DEFAULT 1,funding_classification text);
CREATE TABLE external_funding_requests(id uuid PRIMARY KEY,proponent_id uuid,request_form_path text,approval_letter_path text,request_form_name text,approval_letter_name text,status text DEFAULT 'SUBMITTED',submitted_at timestamptz DEFAULT now());
CREATE TABLE official_letters(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),concept_proposal_id uuid NOT NULL REFERENCES concept_proposals(id),recipient_id uuid,template_code text,letter_date date,issued_at timestamptz DEFAULT now(),issued_by uuid,template_variables jsonb,rendered_html text,CONSTRAINT official_letters_template_code_check CHECK(template_code IN ('EN_BANC_NOTICE')));
CREATE TABLE preliminary_screenings(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),proposal_id uuid UNIQUE REFERENCES concept_proposals(id),decision text,reviewed_by uuid,review_details jsonb,rejection_reason text,reviewed_at timestamptz DEFAULT now());
CREATE TABLE aihr_results(id uuid DEFAULT gen_random_uuid(),concept_proposal_id uuid UNIQUE REFERENCES concept_proposals(id),verdict text,presented_on date,remarks text,logged_by uuid,logged_at timestamptz,scoresheet_file_url text);
CREATE TABLE en_banc_decisions(id uuid DEFAULT gen_random_uuid(),concept_proposal_id uuid UNIQUE REFERENCES concept_proposals(id),outcome text);
CREATE TABLE technical_reviews(id uuid DEFAULT gen_random_uuid(),detailed_proposal_id uuid REFERENCES detailed_proposals(id),evaluator_id uuid,assigned_by uuid,status text DEFAULT 'PENDING');
CREATE TABLE proposal_revisions(id uuid DEFAULT gen_random_uuid(),detailed_proposal_id uuid REFERENCES detailed_proposals(id));
CREATE TABLE detailed_proposal_status_history(id uuid DEFAULT gen_random_uuid(),detailed_proposal_id uuid REFERENCES detailed_proposals(id),status text,round int,note text,changed_by uuid);
`);
run(fs.readFileSync(require('node:path').join(__dirname, '../sql/rpdu_steps_1_6.sql'), 'utf8'));
run('ALTER TABLE detailed_proposals ADD COLUMN anonymity_attested_at timestamptz, ADD COLUMN anonymity_checked_at timestamptz, ADD COLUMN anonymity_checked_by uuid;');
run(fs.readFileSync(require('node:path').join(__dirname, '../sql/rpdu_merge_guards.sql'), 'utf8'));
run(snapshot.users.map((u) => `INSERT INTO users VALUES(${quote(u.id)},${quote(u.role)},${u.is_rpdu_head === true});`).join('\n'));
const seed = () => run(`TRUNCATE concept_proposals,external_funding_requests CASCADE;
INSERT INTO concept_proposals VALUES(${c},${owner},${quote(source.concept?.title || 'Research proposal')});
INSERT INTO preliminary_screenings(proposal_id,decision,reviewed_by) VALUES(${c},'PASS',${actor});
INSERT INTO detailed_proposals(id,concept_proposal_id,proponent_id,detailed_file_url,submitted_at) VALUES(${d},${c},${owner},'pending-upload',${quote(source.submitted_at)});`);
const manuscript = `UPDATE detailed_proposals SET detailed_file_url=${file} WHERE id=${d};`;
const pass = `INSERT INTO aihr_results(concept_proposal_id,verdict,remarks,logged_by) VALUES(${c},'PASS','',${actor});`;
const assignment = `INSERT INTO technical_reviews(detailed_proposal_id,evaluator_id,assigned_by) VALUES(${d},${reviewer},${actor});`;
let checks = 0;
seed();
run(`BEGIN; UPDATE preliminary_screenings SET decision='FAIL' WHERE proposal_id=${c}; DELETE FROM preliminary_screenings WHERE proposal_id=${c}; ROLLBACK;`); checks++;
run(`BEGIN; ${pass} ROLLBACK;`, true); checks++;
run(manuscript);
for (const sql of [`UPDATE preliminary_screenings SET decision='FAIL' WHERE proposal_id=${c};`, `DELETE FROM preliminary_screenings WHERE proposal_id=${c};`]) { run(`BEGIN; ${sql} ROLLBACK;`, true); checks++; }
run(`INSERT INTO aihr_presentations(concept_proposal_id,presented_on,updated_by) VALUES(${c},'2026-10-29',${actor});`);
assert.equal(run('SELECT count(*) FROM aihr_results;'), '0'); checks++;
run(`BEGIN; UPDATE detailed_proposals SET detailed_file_url=${other} WHERE id=${d}; ROLLBACK;`, true); checks++;
run(pass);
run(`UPDATE detailed_proposals SET detailed_file_url=${other} WHERE id=${d};`);
assert.equal(run(`SELECT count(*) FROM proposal_manuscript_versions WHERE detailed_proposal_id=${d};`), '2'); checks++;
run(`BEGIN; INSERT INTO technical_reviews(detailed_proposal_id,evaluator_id,assigned_by) VALUES(${d},${reviewer},${quote(staff.id)}); ROLLBACK;`, true); checks++;
run(assignment);
run(`DELETE FROM technical_reviews WHERE detailed_proposal_id=${d};`);
run(`BEGIN; UPDATE detailed_proposals SET detailed_file_url=${file} WHERE id=${d}; ROLLBACK;`, true); checks++;
run(`BEGIN; UPDATE aihr_results SET verdict='FAIL' WHERE concept_proposal_id=${c}; ROLLBACK;`, true); checks++;
seed(); run(manuscript + pass);
run(`INSERT INTO official_letters(concept_proposal_id,recipient_id,template_code,template_variables) VALUES(${c},${owner},'AIHR_PASS_NOTICE','{}'); UPDATE aihr_results SET verdict='FAIL' WHERE concept_proposal_id=${c};`);
assert.equal(run("SELECT count(*) FROM official_letters WHERE superseded_at IS NOT NULL;"), '1'); checks++;

// External completion and clearance use real users/document references in a local-only packet.
const ext = quote(source.id);
run(`INSERT INTO external_funding_requests(id,proponent_id,request_form_path,approval_letter_path) VALUES(${ext},${owner},'stored-form','stored-approval');`);
run(`BEGIN; SELECT rpdu_clear_external(${ext},${actor},''); ROLLBACK;`, true); checks++;
run(`UPDATE external_funding_requests SET title=${quote(source.concept?.title)},manuscript_path='external-funding/' || ${ext} || '/manuscript.pdf' WHERE id=${ext};`);
run(`BEGIN; SELECT rpdu_clear_external(${ext},${quote(staff.id)},''); ROLLBACK;`, true); checks++;
const externalDetail = run(`SELECT rpdu_clear_external(${ext},${actor},'');`);
assert.equal(run(`SELECT rpdu_clear_external(${ext},${actor},'');`), externalDetail);
assert.equal(run(`SELECT concept_proposal_id IS NULL FROM detailed_proposals WHERE id=${quote(externalDetail)};`), 't'); checks++;
run(`BEGIN; UPDATE external_funding_requests SET manuscript_path='changed' WHERE id=${ext}; ROLLBACK;`, true); checks++;

// A READY row is emitted only after the winning transaction holds the relevant lock.
async function race(first, second, secondFails) {
  const child = spawn(psql, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let output = '', error = '';
  let ready;
  const whenReady = new Promise((resolve) => { ready = resolve; });
  const done = new Promise((resolve) => child.on('close', resolve));
  child.stdout.on('data', (chunk) => { output += chunk; if (output.includes('READY')) ready(); });
  child.stderr.on('data', (chunk) => { error += chunk; });
  child.stdin.end(`BEGIN; ${first} SELECT 'READY'; SELECT pg_sleep(1); COMMIT;`);
  await whenReady;
  run(second, secondFails);
  assert.equal(await done, 0, error);
  checks++;
}
(async () => {
  seed(); await race(`DELETE FROM preliminary_screenings WHERE proposal_id=${c};`, manuscript, true);
  seed(); await race(manuscript, `DELETE FROM preliminary_screenings WHERE proposal_id=${c};`, true);
  seed(); run(manuscript + pass);
  await race(assignment, `UPDATE detailed_proposals SET detailed_file_url=${other} WHERE id=${d};`, true);
  seed(); run(manuscript + pass);
  await race(`UPDATE detailed_proposals SET detailed_file_url=${other} WHERE id=${d};`, assignment, false);
  assert.equal(run(`SELECT detailed_file_url=${other} AND technical_started_at IS NOT NULL FROM detailed_proposals WHERE id=${d};`), 't');
  seed(); run(manuscript + pass);
  run(`UPDATE detailed_proposals SET anonymity_checked_at=now(),anonymity_checked_by=${actor},anonymity_attested_at=now() WHERE id=${d};`);
  run(`UPDATE detailed_proposals SET detailed_file_url=${other} WHERE id=${d};`);
  assert.equal(run(`SELECT anonymity_checked_at IS NULL AND anonymity_checked_by IS NULL AND anonymity_attested_at IS NULL FROM detailed_proposals WHERE id=${d};`), 't'); checks++;
  run(assignment + assignment);
  run(assignment, true); checks++;
  await race(`UPDATE detailed_proposals SET anonymity_checked_at=now(),anonymity_checked_by=${actor} WHERE id=${d};`, assignment, false);
  run(assignment, true); checks++;
  seed(); run(manuscript + pass);
  run(`UPDATE aihr_results SET remarks='Changed official outcome remarks' WHERE concept_proposal_id=${c};`);
  run(`INSERT INTO official_letters(concept_proposal_id,recipient_id,template_code,template_variables) VALUES(${c},${owner},'AIHR_PASS_NOTICE','{"remarks":""}');`, true); checks++;
  console.log(`${checks} PostgreSQL checks passed, including five concurrent stage/check races. Local disposable database only.`);
})().catch((error) => { console.error(error.message); process.exitCode = 1; });
