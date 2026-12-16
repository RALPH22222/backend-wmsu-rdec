const { createHash, randomBytes, randomInt } = require('node:crypto');
const rules = require('./pipelineRules');
const { toEvaluatorProfile } = require('./evaluatorProfiles');
const { escapeHtml } = require('./letterTemplates');

const mailDefaults = {
  emailConfigured: (...args) => require('./screeningMail').emailConfigured(...args),
  sendNotificationEmail: (...args) => require('./notificationMail').sendNotificationEmail(...args),
};

const fail = (status, message) => Object.assign(new Error(message), { status });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const one = (value) => (Array.isArray(value) ? value[0] : value) || null;
const fullName = (person) => (person ? [person.first_name, person.middle_name, person.last_name, person.suffix].filter(Boolean).join(' ') : '');
const CLOSE_DELAY_MS = 12 * 60 * 60 * 1000;
const INVITE_TTL_MS = 5 * 60 * 1000;
const EMAIL_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,128}$/;
const EMAIL_LOCAL_PATTERN = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const EMAIL_DOMAIN_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const NAME_CHARS_PATTERN = /^[\p{L}\s'.-]+$/u;
const HAS_LETTER_PATTERN = /\p{L}/u;
const WMSU_EMAIL_PATTERN = /^[^@\s]+@wmsu\.edu\.ph$/i;
const missingTable = (error) => ['PGRST205', '42P01'].includes(error?.code);
const hashInvitationToken = (token) => createHash('sha256').update(String(token)).digest('hex');
const portalUrl = (origin) => {
  const configured = (process.env.FRONTEND_URL || '').trim().replace(/\/$/, '');
  if (configured) return configured;
  if (typeof origin === 'string' && /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/i.test(origin.trim())) {
    return origin.trim().replace(/\/$/, '');
  }
  return 'http://localhost:5173';
};
const formatManilaDateTime = (value) => {
  const ms = Date.parse(value);
  return Number.isFinite(ms)
    ? new Intl.DateTimeFormat('en-PH', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Manila' }).format(new Date(ms))
    : '';
};

const capitalizeFirstLetter = (value) =>
  value.replace(/^(\s*)(\p{Ll})/u, (_, leading, first) => `${leading}${first.toUpperCase()}`);

const isValidEmail = (raw) => {
  if (typeof raw !== 'string') return false;
  const email = raw.trim().toLowerCase();
  if (!email || email.length > 254) return false;
  const parts = email.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  return local.length <= 64 && EMAIL_LOCAL_PATTERN.test(local) && EMAIL_DOMAIN_PATTERN.test(domain);
};

const temporaryAccountState = (person, nowMs = Date.now()) => {
  const closesAt = person?.evaluator_closes_at || null;
  if (!person?.is_temporary_evaluator) {
    if (closesAt) {
      const closeMs = Date.parse(closesAt);
      if (Number.isFinite(closeMs) && nowMs >= closeMs) {
        return { isTemporary: false, status: 'DEACTIVATED', closesAt, reopenedAt: null };
      }
      if (Number.isFinite(closeMs)) {
        return { isTemporary: false, status: 'CLOSING_SOON', closesAt, reopenedAt: null };
      }
    }
    return { isTemporary: false, status: 'PERMANENT', closesAt: null, reopenedAt: null };
  }
  const reopenedAt = person.evaluator_reopened_at || null;
  if (closesAt) {
    const closeMs = Date.parse(closesAt);
    if (Number.isFinite(closeMs) && nowMs >= closeMs) {
      return { isTemporary: true, status: reopenedAt ? 'REOPEN_PENDING' : 'CLOSED', closesAt, reopenedAt };
    }
    if (Number.isFinite(closeMs)) {
      return { isTemporary: true, status: 'CLOSING_SOON', closesAt, reopenedAt };
    }
  }
  return { isTemporary: true, status: 'ACTIVE', closesAt: null, reopenedAt };
};

const isTemporaryEvaluatorClosed = (person, nowMs = Date.now()) => {
  const { status } = temporaryAccountState(person, nowMs);
  return status === 'CLOSED' || status === 'REOPEN_PENDING' || status === 'DEACTIVATED';
};

const CLOSED_ACCOUNT_MESSAGE = 'Your temporary evaluator account has been deactivated 12 hours after evaluation completion. Ask the RPDU Head to reactivate your account.';
const DEACTIVATED_ACCOUNT_MESSAGE = 'Your evaluator account has been deactivated. Ask the RPDU Head to reactivate your account.';
const evaluatorClosedMessage = (person) => (person?.is_temporary_evaluator ? CLOSED_ACCOUNT_MESSAGE : DEACTIVATED_ACCOUNT_MESSAGE);

const normalizeSpecializations = (raw) => {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  const tags = new Map();
  for (const item of items) {
    if (typeof item !== 'string') throw fail(400, 'Specialization must be text.');
    const label = item.trim().replace(/\s+/g, ' ');
    if (!label) continue;
    if (label.length > 80 || /[\x00-\x1f]/.test(label)) {
      throw fail(400, 'Each specialization must be 1 to 80 characters without control characters.');
    }
    if (!tags.has(label.toLowerCase())) tags.set(label.toLowerCase(), label);
  }
  const list = [...tags.values()];
  if (list.length === 0 || list.length > 20) {
    throw fail(400, 'Enter between 1 and 20 specialization tags.');
  }
  return list;
};

const cleanPersonName = (value, label, required) => {
  if (value == null || value === '') {
    if (required) throw fail(400, `${label} is required.`);
    return null;
  }
  if (typeof value !== 'string') throw fail(400, `${label} must be text.`);
  const text = value.trim().replace(/\s+/g, ' ');
  if (!text) {
    if (required) throw fail(400, `${label} is required.`);
    return null;
  }
  const max = required ? 100 : 50;
  if (text.length > max || /[\x00-\x1f]/.test(text)) {
    throw fail(400, `${label} must be at most ${max} characters.`);
  }
  if (!NAME_CHARS_PATTERN.test(text) || !HAS_LETTER_PATTERN.test(text)) {
    throw fail(400, `${label} may only contain letters, spaces, periods, hyphens, and apostrophes.`);
  }
  return capitalizeFirstLetter(text);
};

const validateEmailField = (raw) => {
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!isValidEmail(email)) {
    throw fail(400, 'Enter a valid email address (for example, name@domain.com) for the temporary evaluator.');
  }
  return email;
};

const validateTemporaryEvaluatorInput = (input) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => !['firstName', 'middleInitial', 'lastName', 'email', 'specialization'].includes(key))) {
    throw fail(400, 'Provide first name, optional middle initial, last name, email, and specialization only.');
  }
  const firstName = cleanPersonName(input.firstName, 'First name', true);
  const middleInitial = cleanPersonName(input.middleInitial, 'Middle initial', false);
  const lastName = cleanPersonName(input.lastName, 'Last name', true);
  const email = validateEmailField(input.email);
  const specializations = normalizeSpecializations(input.specialization);
  return { firstName, middleInitial, lastName, email, specializations };
};

const validateInvitationEmailInput = (input) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => key !== 'email')) {
    throw fail(400, 'Provide only the evaluator email address.');
  }
  return validateEmailField(input.email);
};

const validateCompletedInvitationInput = (input) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => !['firstName', 'middleInitial', 'lastName', 'specialization', 'password'].includes(key))) {
    throw fail(400, 'Provide first name, optional middle initial, last name, specialization, and password only.');
  }
  const firstName = cleanPersonName(input.firstName, 'First name', true);
  const middleInitial = cleanPersonName(input.middleInitial, 'Middle initial', false);
  const lastName = cleanPersonName(input.lastName, 'Last name', true);
  const specializations = normalizeSpecializations(input.specialization);
  const password = typeof input.password === 'string' ? input.password : '';
  if (password.length < 8 || password.length > 128 || /[\x00-\x1f]/.test(password) || !password.trim()) {
    throw fail(400, 'Password must be between 8 and 128 characters.');
  }
  return { firstName, middleInitial, lastName, specializations, password };
};

const generateTemporaryPassword = () => {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%^&*';
  const all = upper + lower + digits + symbols;
  const pick = (pool) => pool[randomInt(pool.length)];
  const chars = [pick(upper), pick(lower), pick(digits), pick(symbols)];
  while (chars.length < 14) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
};

const createTemporaryEvaluatorAccount = async (db, { firstName, middleInitial, lastName, email, specializations, password, storeTemporaryPassword = true }) => {
  const { data: existing, error: existingError } = await db.from('users').select('id').ilike('email', email).maybeSingle();
  if (existingError) throw fail(503, 'Unable to verify existing accounts. Please try again.');
  if (existing) throw fail(409, 'An account with this email address already exists.');

  if (!db.auth?.admin?.createUser) throw fail(503, 'Auth administration is unavailable.');

  // Record a short-lived server-only invite so the DB signup trigger permits non-@wmsu.edu.ph evaluators.
  let inviteRecorded = false;
  const inviteResult = await db.from('temporary_evaluator_invites')
    .upsert({ email, created_at: new Date().toISOString(), expires_at: new Date(Date.now() + INVITE_TTL_MS).toISOString() }, { onConflict: 'email' });
  if (inviteResult?.error) {
    if (!missingTable(inviteResult.error)) {
      throw fail(503, `Unable to prepare temporary evaluator invite: ${inviteResult.error.message}`);
    }
    if (!WMSU_EMAIL_PATTERN.test(email)) {
      throw fail(503, 'External temporary evaluator emails require applying the latest temporary_evaluators.sql migration in Supabase.');
    }
  } else {
    inviteRecorded = true;
  }

  let authData;
  let authError;
  try {
    ({ data: authData, error: authError } = await db.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: {
        first_name: firstName,
        middle_name: middleInitial,
        last_name: lastName,
        role: 'EVALUATOR',
        is_temporary_evaluator: true,
      },
    }));
  } finally {
    if (inviteRecorded) {
      await Promise.resolve(db.from('temporary_evaluator_invites').delete().eq('email', email)).catch(() => {});
    }
  }

  if (authError || !authData?.user?.id) {
    const duplicate = /already|exists|registered/i.test(authError?.message || '');
    throw fail(duplicate ? 409 : 503, duplicate ? 'An account with this email address already exists.' : `Unable to create temporary evaluator login: ${authError?.message || 'unknown error'}`);
  }

  const userId = authData.user.id;
  try {
    const { data: person, error: userError } = await db.from('users')
      .upsert({
        id: userId,
        email,
        role: 'EVALUATOR',
        first_name: firstName,
        middle_name: middleInitial,
        last_name: lastName,
        is_temporary_evaluator: true,
        evaluator_closes_at: null,
        evaluator_reopened_at: null,
        evaluator_temp_password: storeTemporaryPassword ? password : null,
      }, { onConflict: 'id' })
      .select('id, first_name, middle_name, last_name, suffix, email, college_department, created_at, is_temporary_evaluator, evaluator_closes_at, evaluator_reopened_at, evaluator_temp_password')
      .single();
    if (userError || !person) throw fail(503, `Unable to save temporary evaluator account: ${userError?.message || 'unknown error'}`);

    const nowIso = new Date().toISOString();
    const { data: profile, error: profileError } = await db.from('evaluator_profiles')
      .upsert({ user_id: userId, disciplines: specializations, highest_degree: '', qualifications: '', updated_at: nowIso }, { onConflict: 'user_id' })
      .select('disciplines, highest_degree, qualifications')
      .single();
    if (profileError || !profile) throw fail(503, `Unable to save evaluator specialization: ${profileError?.message || 'unknown error'}`);

    return {
      id: person.id,
      name: fullName(person),
      email: person.email,
      department: person.college_department || '',
      createdAt: person.created_at || nowIso,
      activeLoad: 0,
      totalProposals: 0,
      pendingEvaluations: 0,
      completedEvaluations: 0,
      remainingProposals: [],
      ...toEvaluatorProfile(profile),
      isTemporary: true,
      accountStatus: 'ACTIVE',
      closesAt: null,
      reopenedAt: null,
      ...(storeTemporaryPassword ? { temporaryPassword: person.evaluator_temp_password || password } : {}),
    };
  } catch (error) {
    if (db.auth?.admin?.deleteUser) {
      await db.auth.admin.deleteUser(userId).catch((cleanupError) => console.warn(`Temporary evaluator cleanup failed for ${userId}:`, cleanupError?.message));
    }
    throw error;
  }
};

const createTemporaryEvaluator = async (db, { body, password } = {}) => {
  const { firstName, middleInitial, lastName, email, specializations } = validateTemporaryEvaluatorInput(body);
  const temporaryPassword = password || generateTemporaryPassword();
  const evaluator = await createTemporaryEvaluatorAccount(db, {
    firstName,
    middleInitial,
    lastName,
    email,
    specializations,
    password: temporaryPassword,
    storeTemporaryPassword: true,
  });
  return { evaluator, credentials: { email, temporaryPassword } };
};

const buildEvaluatorInvitationEmail = ({ email, link, expiresAt }) => {
  const expiresLabel = formatManilaDateTime(expiresAt);
  const subject = 'WMSU RDEC | Temporary Evaluator Account Invitation';
  const text = [
    'Dear Evaluator,',
    '',
    'You have been invited by the Research Project Development Unit (RPDU) of Western Mindanao State University to set up a temporary evaluator account.',
    '',
    `Open this link to enter your name, specialization, and password for ${email}:`,
    link,
    '',
    ...(expiresLabel ? [`This invitation link expires on ${expiresLabel} (Philippine time).`, ''] : []),
    'Please note: Once all evaluations assigned to your account are submitted and no proposals remain, the account automatically deactivates after 12 hours unless reactivated by RPDU.',
    '',
    'Respectfully,',
    'Research Project Development Unit',
    'Research Development and Evaluation Center',
    'Western Mindanao State University',
  ].join('\n');

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Temporary Evaluator Account Invitation</title></head>
<body style="margin:0;padding:0;background:#f5f5f4;color:#17202d;font-family:Arial,Helvetica,sans-serif;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f5f5f4;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:640px;background:#ffffff;">
<tr><td style="padding:28px 24px;background:#8b1026;color:#ffffff;"><p style="margin:0 0 8px;font-size:16px;font-weight:bold;">Western Mindanao State University</p><p style="margin:0;font-size:13px;line-height:1.6;">Research Development and Evaluation Center<br>Research Project Development Unit</p></td></tr>
<tr><td style="padding:28px 24px;font-size:15px;line-height:1.7;overflow-wrap:anywhere;word-break:break-word;">
<h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;color:#17202d;">Temporary Evaluator Invitation</h1>
<p style="margin:0 0 16px;">Dear Evaluator,</p>
<p style="margin:0 0 16px;">You have been invited by the Research Project Development Unit (RPDU) to create a temporary evaluator account for <strong>${escapeHtml(email)}</strong>.</p>
<p style="margin:0 0 20px;">Use the button below to complete your profile with your name, specialization, and chosen password.</p>
<p style="margin:0 0 24px;"><a href="${escapeHtml(link)}" style="display:inline-block;padding:12px 20px;background:#C8102E;color:#ffffff;text-decoration:none;font-weight:bold;">Set up evaluator account</a></p>
<p style="margin:0 0 16px;font-size:13px;color:#475569;">Or copy and open this link: ${escapeHtml(link)}</p>
${expiresLabel ? `<p style="margin:0 0 16px;font-size:13px;color:#475569;">This single-use link expires on <strong>${escapeHtml(expiresLabel)}</strong> (Philippine time).</p>` : ''}
<p style="margin:0 0 24px;font-size:13px;color:#475569;">Once all assigned evaluations are submitted and no proposals remain, your evaluator account will automatically deactivate after 12 hours unless reactivated by RPDU.</p>
<p style="margin:0;">Respectfully,<br><strong>Research Project Development Unit</strong><br>Western Mindanao State University</p>
</td></tr></table></td></tr></table></body></html>`;

  return { subject, text, html };
};

const sendTemporaryEvaluatorInvitation = async (db, { body, actorId, origin } = {}, deps = mailDefaults) => {
  const email = validateInvitationEmailInput(body);
  if (!deps.emailConfigured()) {
    throw fail(503, 'Email delivery is not configured. Configure SMTP settings or create the temporary evaluator account directly.');
  }

  const { data: existing, error: existingError } = await db.from('users').select('id').ilike('email', email).maybeSingle();
  if (existingError) throw fail(503, 'Unable to verify existing accounts. Please try again.');
  if (existing) throw fail(409, 'An account with this email address already exists.');

  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + EMAIL_INVITE_TTL_MS).toISOString();
  const token = randomBytes(32).toString('base64url');
  const tokenHash = hashInvitationToken(token);

  const revokePrior = await db.from('temporary_evaluator_email_invitations')
    .update({ revoked_at: nowIso })
    .ilike('email', email)
    .is('accepted_at', null)
    .is('revoked_at', null);
  if (revokePrior?.error) {
    if (missingTable(revokePrior.error)) {
      throw fail(503, 'Email invitations require applying the latest temporary_evaluators.sql migration in Supabase.');
    }
    throw fail(503, `Unable to update existing invitations: ${revokePrior.error.message}`);
  }

  const { data: createdInvite, error: insertError } = await db.from('temporary_evaluator_email_invitations')
    .insert({ email, token_hash: tokenHash, invited_by: actorId, created_at: nowIso, expires_at: expiresAt })
    .select('id, email, created_at, expires_at')
    .single();
  if (insertError || !createdInvite) {
    if (missingTable(insertError)) {
      throw fail(503, 'Email invitations require applying the latest temporary_evaluators.sql migration in Supabase.');
    }
    throw fail(503, `Unable to save temporary evaluator invitation: ${insertError?.message || 'unknown error'}`);
  }

  const inviteUrl = `${portalUrl(origin)}/evaluator-invite?token=${encodeURIComponent(token)}`;
  const mail = buildEvaluatorInvitationEmail({ email, link: inviteUrl, expiresAt: createdInvite.expires_at });
  try {
    await deps.sendNotificationEmail({
      recipient: { name: email, email },
      ...mail,
      idempotencyKey: `temp-evaluator-invite-${createdInvite.id}`,
    });
  } catch (error) {
    await Promise.resolve(db.from('temporary_evaluator_email_invitations').delete().eq('id', createdInvite.id)).catch(() => {});
    throw fail(503, error?.message || 'Unable to send invitation email. Please verify SMTP settings and try again.');
  }

  return {
    invitation: {
      id: createdInvite.id,
      email: createdInvite.email,
      createdAt: createdInvite.created_at,
      expiresAt: createdInvite.expires_at,
      emailStatus: 'SENT',
    },
    inviteUrl,
  };
};

const listPendingTemporaryEvaluatorInvitations = async (db, now = new Date()) => {
  const nowIso = now.toISOString();
  const cleanup = await Promise.resolve(
    db.from('temporary_evaluator_email_invitations')
      .delete()
      .is('accepted_at', null)
      .lte('expires_at', nowIso),
  ).catch(() => ({ error: null }));
  if (cleanup?.error && missingTable(cleanup.error)) return [];

  const { data, error } = await db.from('temporary_evaluator_email_invitations')
    .select('id, email, created_at, expires_at')
    .is('accepted_at', null)
    .is('revoked_at', null)
    .gt('expires_at', nowIso)
    .order('created_at', { ascending: false });
  if (error) {
    if (missingTable(error)) return [];
    throw fail(503, `Unable to load pending evaluator invitations: ${error.message}`);
  }
  const nowMs = now.getTime();
  return (data || [])
    .filter((row) => Date.parse(row.expires_at) > nowMs)
    .map((row) => ({
      id: row.id,
      email: row.email,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    }));
};

const revokeTemporaryEvaluatorInvitation = async (db, invitationId) => {
  if (!uuid.test(invitationId)) throw fail(400, 'Invalid invitation ID.');
  const { data, error } = await db.from('temporary_evaluator_email_invitations')
    .update({ revoked_at: new Date().toISOString() })
    .eq('id', invitationId)
    .is('accepted_at', null)
    .is('revoked_at', null)
    .select('id')
    .maybeSingle();
  if (error) {
    if (missingTable(error)) throw fail(503, 'Email invitations require applying the latest temporary_evaluators.sql migration in Supabase.');
    throw fail(503, `Unable to cancel invitation: ${error.message}`);
  }
  if (!data) throw fail(404, 'Pending invitation not found.');
  return { id: data.id };
};

const resolveInvitationByToken = async (db, token, now = new Date()) => {
  if (typeof token !== 'string' || !INVITE_TOKEN_PATTERN.test(token.trim())) {
    throw fail(404, 'This invitation link is invalid or has expired.');
  }
  const tokenHash = hashInvitationToken(token.trim());
  const { data: invite, error } = await db.from('temporary_evaluator_email_invitations')
    .select('id, email, created_at, expires_at, accepted_at, revoked_at')
    .eq('token_hash', tokenHash)
    .maybeSingle();
  if (error) {
    if (missingTable(error)) throw fail(503, 'Email invitations are not available until the database migration is applied.');
    throw fail(503, `Unable to verify invitation: ${error.message}`);
  }
  if (!invite) throw fail(404, 'This invitation link is invalid or has expired.');
  if (invite.accepted_at) throw fail(409, 'This invitation link has already been used. Please sign in with your email and password.');
  if (invite.revoked_at) throw fail(410, 'This invitation link is no longer active. Please ask RPDU for a new invitation.');
  if (Date.parse(invite.expires_at) <= now.getTime()) {
    throw fail(410, 'This invitation link has expired. Please ask the RPDU Head to send a new invitation.');
  }

  const { data: existing, error: userError } = await db.from('users').select('id').ilike('email', invite.email).maybeSingle();
  if (userError) throw fail(503, 'Unable to verify invitation status. Please try again.');
  if (existing) throw fail(409, 'An account for this email already exists. Please sign in.');

  return invite;
};

const getTemporaryEvaluatorInvitation = async (db, token, now = new Date()) => {
  const invite = await resolveInvitationByToken(db, token, now);
  return { email: invite.email, createdAt: invite.created_at, expiresAt: invite.expires_at };
};

const completeTemporaryEvaluatorInvitation = async (db, { token, body } = {}, now = new Date()) => {
  const { firstName, middleInitial, lastName, specializations, password } = validateCompletedInvitationInput(body);
  const invite = await resolveInvitationByToken(db, token, now);
  const claimIso = now.toISOString();

  const { data: claimed, error: claimError } = await db.from('temporary_evaluator_email_invitations')
    .update({ accepted_at: claimIso })
    .eq('id', invite.id)
    .is('accepted_at', null)
    .is('revoked_at', null)
    .gt('expires_at', claimIso)
    .select('id')
    .maybeSingle();
  if (claimError) throw fail(503, `Unable to confirm invitation: ${claimError.message}`);
  if (!claimed) throw fail(409, 'This invitation link has already been used, cancelled, or expired.');

  let evaluator;
  try {
    evaluator = await createTemporaryEvaluatorAccount(db, {
      firstName,
      middleInitial,
      lastName,
      email: invite.email.trim().toLowerCase(),
      specializations,
      password,
      storeTemporaryPassword: false,
    });
  } catch (error) {
    if (error?.status !== 409) {
      await Promise.resolve(db.from('temporary_evaluator_email_invitations')
        .update({ accepted_at: null })
        .eq('id', invite.id)
        .eq('accepted_at', claimIso)).catch(() => {});
    }
    throw error;
  }

  await Promise.resolve(db.from('temporary_evaluator_email_invitations')
    .update({ accepted_user_id: evaluator.id })
    .eq('id', invite.id)).catch((err) => console.warn(`Unable to record accepted_user_id for invite ${invite.id}:`, err?.message));

  return { evaluator, email: evaluator.email };
};

const EVALUATOR_REVIEWS_SELECT = 'id, evaluator_id, detailed_proposal_id, proposal:detailed_proposals!technical_reviews_detailed_proposal_id_fkey(id, status, current_round, concept:concept_proposals!detailed_proposals_concept_proposal_id_fkey(title), external:external_funding_requests!detailed_proposals_external_funding_request_id_fkey(title)), submissions:technical_review_submissions(round)';

const summarizeEvaluatorReviews = (reviews = []) => {
  let pendingCount = 0;
  let completedCount = 0;
  let submittedCount = 0;
  let activeLoad = 0;
  const remainingProposals = [];
  const totalProposals = (reviews || []).length;
  for (const review of reviews || []) {
    const proposal = one(review.proposal);
    const submissions = Array.isArray(review.submissions) ? review.submissions : [];
    submittedCount += submissions.length;
    if (!proposal || rules.isClosed(proposal.status)) {
      completedCount += 1;
      continue;
    }
    activeLoad += 1;
    const round = Number(proposal.current_round || 1);
    const hasCurrentSubmission = submissions.some((s) => Number(s.round) === round);
    if (!hasCurrentSubmission) {
      pendingCount += 1;
      remainingProposals.push({
        id: proposal.id || review.detailed_proposal_id || review.id || '',
        title: one(proposal.concept)?.title || one(proposal.external)?.title || 'Assigned research proposal',
        status: proposal.status || 'UNDER_REVIEW',
        currentRound: round,
      });
    } else {
      completedCount += 1;
    }
  }
  return { pendingCount, completedCount, submittedCount, activeLoad, totalProposals, remainingProposals };
};

const countPendingEvaluatorWork = async (db, evaluatorId) => {
  const { data: reviews, error } = await db.from('technical_reviews')
    .select(EVALUATOR_REVIEWS_SELECT)
    .eq('evaluator_id', evaluatorId);
  if (error) throw fail(503, `Unable to read evaluator workload: ${error.message}`);
  return summarizeEvaluatorReviews(reviews || []);
};

const formatEvaluatorRosterItem = ({ person, profile, workload, state, includeTempCredentials = true }) => ({
  id: person.id,
  name: fullName(person),
  email: person.email,
  department: one(person.departments)?.name || person.college_department || '',
  ...(person.created_at ? { createdAt: person.created_at } : {}),
  activeLoad: workload.activeLoad,
  totalProposals: workload.totalProposals,
  pendingEvaluations: workload.pendingCount,
  completedEvaluations: workload.completedCount,
  remainingProposals: workload.remainingProposals,
  ...toEvaluatorProfile(profile),
  ...(state.isTemporary ? {
    isTemporary: true,
    accountStatus: state.status,
    closesAt: state.closesAt,
    reopenedAt: state.reopenedAt,
    ...(includeTempCredentials && person.evaluator_temp_password ? { temporaryPassword: person.evaluator_temp_password } : {}),
  } : state.status === 'DEACTIVATED' || state.status === 'CLOSING_SOON' ? {
    isTemporary: false,
    accountStatus: state.status,
    closesAt: state.closesAt,
    reopenedAt: null,
  } : {
    accountStatus: 'PERMANENT',
  }),
});

const syncAfterEvaluationChange = async (db, evaluatorId, now = new Date()) => {
  if (!evaluatorId) return null;
  const { data: person, error } = await db.from('users')
    .select('id, role, is_temporary_evaluator, evaluator_closes_at, evaluator_reopened_at, evaluator_manually_deactivated')
    .eq('id', evaluatorId)
    .maybeSingle();
  if (error) throw fail(503, `Unable to verify evaluator status: ${error.message}`);
  if (!person || person.role !== 'EVALUATOR') return null;
  if (person.evaluator_manually_deactivated) return null; // the Head closed this account; never reschedule it

  const { pendingCount, submittedCount } = await countPendingEvaluatorWork(db, evaluatorId);
  if (pendingCount === 0 && submittedCount > 0) {
    const closesAt = new Date(now.getTime() + CLOSE_DELAY_MS).toISOString();
    const { error: updateError } = await db.from('users')
      .update({ evaluator_closes_at: closesAt, evaluator_reopened_at: null })
      .eq('evaluator_manually_deactivated', false)
      .eq('id', evaluatorId);
    if (updateError) throw fail(503, `Unable to schedule evaluator deactivation: ${updateError.message}`);
    return { evaluator_closes_at: closesAt };
  }
  return null;
};

const activateForProposalAssignment = async (db, evaluatorId) => {
  if (!evaluatorId) return;
  const { error } = await db.from('users')
    .update({ evaluator_closes_at: null, evaluator_reopened_at: null, evaluator_manually_deactivated: false })
    .eq('id', evaluatorId)
    .eq('role', 'EVALUATOR');
  if (error) throw fail(503, `Unable to activate evaluator account: ${error.message}`);
};

/**
 * A new revision round gives every seated evaluator work again, so accounts that closed themselves between rounds reopen.
 * Accounts the Head deactivated stay closed. Best effort: the revision is already saved, and the Head can reactivate by hand.
 */
const reopenForNewRound = async (db, evaluatorIds) => {
  const ids = [...new Set((evaluatorIds || []).filter(Boolean))];
  if (!ids.length) return;
  try {
    const { error } = await db.from('users')
      .update({ evaluator_closes_at: null, evaluator_reopened_at: null })
      .in('id', ids)
      .eq('role', 'EVALUATOR')
      .eq('evaluator_manually_deactivated', false);
    if (error) throw error;
  } catch (error) {
    console.warn(`Unable to reopen evaluator accounts for the new round: ${error.message}`);
  }
};

const reopenTemporaryEvaluator = async (db, evaluatorId, now = new Date()) => {
  if (!uuid.test(evaluatorId)) throw fail(400, 'Invalid evaluator ID.');
  const { data: person, error } = await db.from('users')
    .select('id, role, first_name, middle_name, last_name, suffix, email, college_department, created_at, is_temporary_evaluator, evaluator_closes_at, evaluator_reopened_at, evaluator_temp_password, departments:department_id(name)')
    .eq('id', evaluatorId)
    .maybeSingle();
  if (error) throw fail(503, `Unable to read evaluator account: ${error.message}`);
  if (!person || person.role !== 'EVALUATOR') throw fail(404, 'Evaluator account not found.');
  if (!person.is_temporary_evaluator) throw fail(409, 'Only temporary evaluator accounts can be reopened.');

  const state = temporaryAccountState(person, now.getTime());
  if (state.status === 'REOPEN_PENDING') {
    throw fail(409, 'This account is already marked for reopening. Assign a proposal to activate login.');
  }
  if (state.status !== 'CLOSED') {
    throw fail(409, 'This temporary evaluator account is still active.');
  }

  const workload = await countPendingEvaluatorWork(db, evaluatorId);
  const patch = workload.pendingCount > 0
    ? { evaluator_closes_at: null, evaluator_reopened_at: null, evaluator_manually_deactivated: false }
    : { evaluator_reopened_at: now.toISOString(), evaluator_manually_deactivated: false };

  const { error: updateError } = await db.from('users').update(patch).eq('id', evaluatorId);
  if (updateError) throw fail(503, `Unable to reopen temporary evaluator account: ${updateError.message}`);

  const { data: profile } = await db.from('evaluator_profiles')
    .select('disciplines, highest_degree, qualifications')
    .eq('user_id', evaluatorId)
    .maybeSingle();

  const updatedState = temporaryAccountState({ ...person, ...patch }, now.getTime());
  return {
    activatedImmediately: workload.pendingCount > 0,
    evaluator: formatEvaluatorRosterItem({ person: { ...person, ...patch }, profile, workload, state: updatedState, includeTempCredentials: true }),
  };
};

const deactivateEvaluator = async (db, evaluatorId, now = new Date()) => {
  if (!uuid.test(evaluatorId)) throw fail(400, 'Invalid evaluator ID.');
  const { data: person, error } = await db.from('users')
    .select('id, role, first_name, middle_name, last_name, suffix, email, college_department, created_at, is_temporary_evaluator, evaluator_closes_at, evaluator_reopened_at, evaluator_temp_password, departments:department_id(name)')
    .eq('id', evaluatorId)
    .maybeSingle();
  if (error) throw fail(503, `Unable to read evaluator account: ${error.message}`);
  if (!person || person.role !== 'EVALUATOR') throw fail(404, 'Evaluator account not found.');

  const currentState = temporaryAccountState(person, now.getTime());
  if (currentState.status === 'DEACTIVATED' || currentState.status === 'CLOSED') {
    throw fail(409, 'This evaluator account is already deactivated.');
  }

  const patch = { evaluator_closes_at: now.toISOString(), evaluator_reopened_at: null, evaluator_manually_deactivated: true };
  const { error: updateError } = await db.from('users').update(patch).eq('id', evaluatorId);
  if (updateError) throw fail(503, `Unable to deactivate evaluator account: ${updateError.message}`);

  const [workload, { data: profile }] = await Promise.all([
    countPendingEvaluatorWork(db, evaluatorId),
    db.from('evaluator_profiles').select('disciplines, highest_degree, qualifications').eq('user_id', evaluatorId).maybeSingle(),
  ]);

  const updatedPerson = { ...person, ...patch };
  const updatedState = temporaryAccountState(updatedPerson, now.getTime());
  return {
    evaluator: formatEvaluatorRosterItem({ person: updatedPerson, profile, workload, state: updatedState, includeTempCredentials: true }),
  };
};

const reactivateEvaluator = async (db, evaluatorId, now = new Date()) => {
  if (!uuid.test(evaluatorId)) throw fail(400, 'Invalid evaluator ID.');
  const { data: person, error } = await db.from('users')
    .select('id, role, first_name, middle_name, last_name, suffix, email, college_department, created_at, is_temporary_evaluator, evaluator_closes_at, evaluator_reopened_at, evaluator_temp_password, departments:department_id(name)')
    .eq('id', evaluatorId)
    .maybeSingle();
  if (error) throw fail(503, `Unable to read evaluator account: ${error.message}`);
  if (!person || person.role !== 'EVALUATOR') throw fail(404, 'Evaluator account not found.');

  const currentState = temporaryAccountState(person, now.getTime());
  if (currentState.status === 'PERMANENT' || currentState.status === 'ACTIVE') {
    throw fail(409, 'This evaluator account is already active.');
  }

  const patch = { evaluator_closes_at: null, evaluator_reopened_at: null, evaluator_manually_deactivated: false };
  const { error: updateError } = await db.from('users').update(patch).eq('id', evaluatorId);
  if (updateError) throw fail(503, `Unable to reactivate evaluator account: ${updateError.message}`);

  const [workload, { data: profile }] = await Promise.all([
    countPendingEvaluatorWork(db, evaluatorId),
    db.from('evaluator_profiles').select('disciplines, highest_degree, qualifications').eq('user_id', evaluatorId).maybeSingle(),
  ]);

  const updatedPerson = { ...person, ...patch };
  const updatedState = temporaryAccountState(updatedPerson, now.getTime());
  return {
    evaluator: formatEvaluatorRosterItem({ person: updatedPerson, profile, workload, state: updatedState, includeTempCredentials: true }),
  };
};

module.exports = {
  CLOSE_DELAY_MS,
  EMAIL_INVITE_TTL_MS,
  CLOSED_ACCOUNT_MESSAGE,
  DEACTIVATED_ACCOUNT_MESSAGE,
  EVALUATOR_REVIEWS_SELECT,
  portalUrl,
  temporaryAccountState,
  isTemporaryEvaluatorClosed,
  evaluatorClosedMessage,
  summarizeEvaluatorReviews,
  formatEvaluatorRosterItem,
  validateTemporaryEvaluatorInput,
  validateInvitationEmailInput,
  validateCompletedInvitationInput,
  generateTemporaryPassword,
  createTemporaryEvaluator,
  sendTemporaryEvaluatorInvitation,
  listPendingTemporaryEvaluatorInvitations,
  revokeTemporaryEvaluatorInvitation,
  getTemporaryEvaluatorInvitation,
  completeTemporaryEvaluatorInvitation,
  countPendingEvaluatorWork,
  syncAfterEvaluationChange,
  activateForProposalAssignment,
  reopenForNewRound,
  reopenTemporaryEvaluator,
  deactivateEvaluator,
  reactivateEvaluator,
};
