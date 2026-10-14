const nodemailer = require('nodemailer');

const emailConfigured = () => {
  const port = Number(process.env.SMTP_PORT || 587);
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS && process.env.SMTP_FROM_EMAIL)
    && Number.isInteger(port) && port > 0 && port <= 65535
    && (!process.env.SMTP_SECURE || ['true', 'false'].includes(process.env.SMTP_SECURE));
};

const sendScreeningEmail = async ({ recipient, title, decision, pdf, idempotencyKey }) => {
  if (!emailConfigured()) throw Object.assign(new Error('Email delivery is not configured. Use portal delivery or contact your administrator.'), { status: 503 });
  const port = Number(process.env.SMTP_PORT || 587);
  const secure = process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : port === 465;
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST, port, secure, requireTLS: !secure,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    connectionTimeout: 30000, greetingTimeout: 30000, socketTimeout: 30000,
    disableFileAccess: true, disableUrlAccess: true,
  });
  let result;
  try {
    result = await transport.sendMail({
      from: process.env.SMTP_FROM_EMAIL,
      to: { name: recipient.name, address: recipient.email },
      subject: `WMSU preliminary screening result: ${title}`,
      text: `Dear ${recipient.name},\n\nYour concept proposal "${title}" ${decision === 'PASS' ? 'passed' : 'did not pass'} preliminary screening. Your official screening result letter is attached.\n\nPlease review the letter and coordinate with RPDU for any questions.\n\nResearch Project Development Unit\nWestern Mindanao State University`,
      headers: { 'X-WMSU-Dispatch-ID': idempotencyKey },
      attachments: [{ filename: 'WMSU-screening-result.pdf', content: pdf, contentType: 'application/pdf' }],
    });
  } catch (error) {
    const rejected = Number(error.responseCode) >= 400 || ['EAUTH', 'EDNS', 'ECONFIG', 'ETLS', 'EENVELOPE', 'EMESSAGE'].includes(error.code);
    throw Object.assign(new Error('SMTP did not confirm acceptance of the screening email.'), { code: rejected ? 'DELIVERY_REJECTED' : 'DELIVERY_UNCERTAIN' });
  }
  if (!result.accepted?.some((address) => address.toLowerCase() === recipient.email.toLowerCase()) || !result.messageId) {
    throw Object.assign(new Error('SMTP did not confirm acceptance of the screening email.'), { code: result.rejected?.length ? 'DELIVERY_REJECTED' : 'DELIVERY_UNCERTAIN' });
  }
  return result.messageId;
};

module.exports = { emailConfigured, sendScreeningEmail };
