const { escapeHtml } = require('./letterTemplates');

function screeningEmailTemplate({ recipient, title, decision, comments }) {
  const passed = decision === 'PASS';
  const result = passed ? 'Passed preliminary screening' : 'Did not pass preliminary screening';
  const feedback = typeof comments === 'string' && comments.trim() ? comments.trim() : 'No additional screening comments were recorded.';
  const next = passed
    ? 'Please prepare and submit your detailed research proposal using the prescribed institutional template. Review the RPDU comments above and address the applicable recommendations in your submission. Passing preliminary screening does not constitute final funding approval.'
    : 'Please review the RPDU comments above and the attached result letter. Your proposal cannot proceed to detailed submission at this stage. Coordinate with RPDU for clarification and guidance on any permitted revision or resubmission.';
  const intro = `Thank you for submitting your concept proposal to the Research Development and Evaluation Center. Following preliminary screening by the Research Project Development Unit (RPDU), we wish to inform you of the result below.`;
  const closing = 'For questions about this result or the screening comments, please coordinate with RPDU through your usual university contact channels.';
  const multiline = (value) => escapeHtml(value).replace(/\r?\n/g, '<br>');
  return {
    subject: `WMSU RDEC | ${passed ? 'Passed' : 'Did not pass'} preliminary screening | ${title}`,
    text: `Dear ${recipient.name},\n\n${intro}\n\nProposal: ${title}\nResult: ${result}\n\nRPDU screening comments\n${feedback}\n\nNext steps\n${next}\n\nAttachment: WMSU-screening-result.pdf — Preliminary Screening Result Letter\n\n${closing}\n\nRespectfully,\nResearch Project Development Unit\nResearch Development and Evaluation Center\nWestern Mindanao State University`,
    html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Preliminary screening result</title></head>
<body style="margin:0;padding:0;background:#f5f5f4;color:#17202d;font-family:Arial,Helvetica,sans-serif;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f5f5f4;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:640px;background:#ffffff;">
<tr><td style="padding:28px 24px;background:#8b1026;color:#ffffff;"><p style="margin:0 0 8px;font-size:16px;font-weight:bold;">Western Mindanao State University</p><p style="margin:0;font-size:13px;line-height:1.6;">Research Development and Evaluation Center<br>Research Project Development Unit</p></td></tr>
<tr><td style="padding:28px 24px;font-size:15px;line-height:1.7;overflow-wrap:anywhere;word-break:break-word;">
<h1 style="margin:0 0 24px;font-size:24px;line-height:1.3;color:#17202d;">Preliminary Screening Result</h1>
<p style="margin:0 0 16px;">Dear ${escapeHtml(recipient.name)},</p><p style="margin:0 0 24px;">${intro}</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f5f5f4;"><tr><td style="padding:20px;"><p style="margin:0 0 6px;font-size:13px;color:#475569;">Concept proposal</p><p style="margin:0 0 16px;font-weight:bold;">${escapeHtml(title)}</p><p style="margin:0;font-weight:bold;color:${passed ? '#166534' : '#8b1026'};">${result}</p></td></tr></table>
<h2 style="margin:28px 0 12px;font-size:18px;">RPDU screening comments</h2>
<div style="padding:18px;background:#f8fafc;color:#334155;">${multiline(feedback)}</div>
<h2 style="margin:28px 0 12px;font-size:18px;">Next steps</h2><p style="margin:0 0 24px;">${next}</p>
<p style="margin:0 0 8px;font-weight:bold;">Attached: Preliminary Screening Result Letter</p><p style="margin:0 0 24px;font-size:13px;color:#475569;">Open WMSU-screening-result.pdf for the formal result and signatory details.</p>
<p style="margin:0 0 24px;">${closing}</p><p style="margin:0;">Respectfully,<br><strong>Research Project Development Unit</strong><br>Western Mindanao State University</p>
</td></tr><tr><td style="padding:20px 24px;background:#f5f5f4;font-size:12px;line-height:1.6;color:#475569;">This notification concerns your concept proposal's preliminary screening result. Please retain this email and its attachment for your records.</td></tr>
</table></td></tr></table></body></html>`,
  };
}

module.exports = { screeningEmailTemplate };
