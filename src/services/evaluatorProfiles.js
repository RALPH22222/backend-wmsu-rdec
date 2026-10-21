const fail = (status, message) => Object.assign(new Error(message), { status });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const missingTable = (error) => ['PGRST205', '42P01'].includes(error?.code);

const toEvaluatorProfile = (row) => ({
  disciplines: row?.disciplines || [],
  highestDegree: row?.highest_degree || '',
  qualifications: row?.qualifications || '',
});

// During rollout, existing reviewer assignments still work before the new table is created.
const listEvaluatorProfiles = async (db) => {
  const { data, error } = await db.from('evaluator_profiles').select('user_id, disciplines, highest_degree, qualifications');
  if (missingTable(error)) return [];
  if (error) throw fail(503, 'Unable to load evaluator profiles. Please try again.');
  return data || [];
};

const validateProfile = (input) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => !['disciplines', 'highestDegree', 'qualifications'].includes(key))) {
    throw fail(400, 'Provide disciplines, highest degree, and qualifications only.');
  }
  if (!Array.isArray(input.disciplines) || input.disciplines.length > 20
    || input.disciplines.some((tag) => typeof tag !== 'string' || !tag.trim() || tag.trim().length > 80 || tag.includes('\0'))) {
    throw fail(400, 'Provide up to 20 discipline tags, each between 1 and 80 characters.');
  }
  if (typeof input.highestDegree !== 'string' || input.highestDegree.trim().length > 120 || input.highestDegree.includes('\0')) {
    throw fail(400, 'Highest degree must be text of up to 120 characters.');
  }
  if (typeof input.qualifications !== 'string' || input.qualifications.trim().length > 5000 || input.qualifications.includes('\0')) {
    throw fail(400, 'Qualifications must be text of up to 5,000 characters.');
  }
  const tags = new Map();
  for (const tag of input.disciplines) {
    const label = tag.trim().replace(/\s+/g, ' ');
    if (!tags.has(label.toLowerCase())) tags.set(label.toLowerCase(), label);
  }
  return { disciplines: [...tags.values()], highest_degree: input.highestDegree.trim(), qualifications: input.qualifications.trim() };
};

const saveEvaluatorProfile = async (db, evaluatorId, input) => {
  if (!uuid.test(evaluatorId)) throw fail(400, 'Invalid evaluator ID.');
  const profile = validateProfile(input);
  const { data: person, error: personError } = await db.from('users').select('id').eq('id', evaluatorId).eq('role', 'EVALUATOR').maybeSingle();
  if (personError) throw fail(503, 'Unable to verify this evaluator. Please try again.');
  if (!person) throw fail(404, 'Evaluator account not found.');
  const { data, error } = await db.from('evaluator_profiles')
    .upsert({ user_id: evaluatorId, ...profile, updated_at: new Date().toISOString() }, { onConflict: 'user_id' })
    .select('disciplines, highest_degree, qualifications').single();
  if (missingTable(error)) throw fail(503, 'Evaluator profile storage has not been set up yet. Please contact your administrator.');
  if (error || !data) throw fail(503, 'Unable to save this evaluator profile. Please try again.');
  return toEvaluatorProfile(data);
};

module.exports = { listEvaluatorProfiles, saveEvaluatorProfile, toEvaluatorProfile };
