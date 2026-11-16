// General notification mailer (no attachments). Same transport and environment as screeningMail.js,
// which is left untouched.
const nodemailer = require('nodemailer');
const { emailConfigured } = require('./screeningMail');

/** `attachments` (optional): `[{ filename, content: Buffer }]`; only in-memory content is accepted (file and URL access stay disabled). */
const sendNotificationEmail = async ({ recipient, subject, text, html, idempotencyKey, attachments }) => {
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
      subject, text, html,
      ...(Array.isArray(attachments) && attachments.length ? { attachments: attachments.filter((a) => Buffer.isBuffer(a?.content)).map((a) => ({ filename: a.filename, content: a.content })) } : {}),
      headers: { 'X-WMSU-Dispatch-ID': idempotencyKey },
    });
  } catch (error) {
    const rejected = Number(error.responseCode) >= 400 || ['EAUTH', 'EDNS', 'ECONFIG', 'ETLS', 'EENVELOPE', 'EMESSAGE'].includes(error.code);
    throw Object.assign(new Error('SMTP did not confirm acceptance of the notification email.'), { code: rejected ? 'DELIVERY_REJECTED' : 'DELIVERY_UNCERTAIN' });
  }
  if (!result.accepted?.some((address) => String(address).toLowerCase() === recipient.email.toLowerCase()) || !result.messageId) {
    throw Object.assign(new Error('SMTP did not confirm acceptance of the notification email.'), { code: result.rejected?.length ? 'DELIVERY_REJECTED' : 'DELIVERY_UNCERTAIN' });
  }
  return result.messageId;
};

module.exports = { emailConfigured, sendNotificationEmail };
