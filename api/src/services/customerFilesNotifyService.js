/**
 * customerFilesNotifyService.js
 *
 * Sends the "New files available for your order" email to a customer, and
 * runs the job that sends it automatically after manufacturer uploads.
 *
 * Auto-notify rule:
 *   When a MANUFACTURER uploads customer files (photos/videos) to an order,
 *   wait until QUIET_MS has passed with no further manufacturer uploads on
 *   that order, then send ONE summary email to the customer.
 *
 *   "Already sent" is read from AlertEmailLog (category CUSTOMER_FILES): if
 *   any CUSTOMER_FILES row (manual button or auto, SENT or FAILED) exists for
 *   the order after the latest manufacturer upload, the order is skipped.
 *   A FAILED send is therefore not retried automatically; it shows on the
 *   audit Emails tab and can be re-sent with the Notify Customer button.
 *
 *   The job polls the database instead of holding timers in memory, so a
 *   PM2 restart during the quiet window does not lose the send.
 *
 *   Only uploads on or after AUTO_NOTIFY_SINCE are considered, so turning
 *   this on does not email customers about older uploads.
 */

import { logAlertEmail } from './alertEmailLogger.js';

const QUIET_MS = 2 * 60 * 60 * 1000;          // 2 hours with no new manufacturer uploads
const POLL_MS = 10 * 60 * 1000;               // check every 10 minutes
const FIRST_RUN_DELAY_MS = 60 * 1000;         // first check 1 minute after startup
const AUTO_NOTIFY_SINCE = new Date(
  process.env.CUSTOMER_FILES_AUTO_NOTIFY_SINCE || '2026-12-17T18:00:00Z'
);
const AUTO_NOTIFY_ENABLED = process.env.CUSTOMER_FILES_AUTO_NOTIFY !== 'off';
const AUTO_TRIGGER_NAME = 'Auto (manufacturer upload)';

/**
 * Send the customer-files summary email for one order and log it.
 *
 * @returns {Promise<{ ok: boolean, httpStatus: number, error?: string }>}
 */
export async function sendCustomerFilesEmail(prisma, orderId, {
  triggeredByUserId = null,
  triggeredByName = null,
  auto = false,
} = {}) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      account: true,
      customerDocuments: { where: { isComplete: true }, orderBy: { uploadedAt: 'desc' }, take: 50 },
    },
  });
  if (!order)                           return { ok: false, httpStatus: 404, error: 'Order not found' };
  if (!order.account?.email)            return { ok: false, httpStatus: 400, error: 'Customer has no email address' };
  if (!order.customerDocuments?.length) return { ok: false, httpStatus: 400, error: 'No files to notify about' };

  const company = await prisma.companySettings.findFirst();
  let salesRep = null;
  if (order.sku) salesRep = await prisma.user.findFirst({ where: { name: order.sku, isActive: true } });

  const fromEmail = salesRep?.email || company?.email || process.env.SES_FROM_EMAIL;
  const fromName  = salesRep?.name  || company?.companyName || 'Stealth Machine Tools';
  const docs = order.customerDocuments;
  const photoCount    = docs.filter(f => (f.category || 'documents') === 'photos').length;
  const videoCount    = docs.filter(f => (f.category || 'documents') === 'videos').length;
  const manualCount   = docs.filter(f => (f.category || 'documents') === 'manuals').length;
  const documentCount = docs.filter(f => (f.category || 'documents') === 'documents').length;
  const trackingUrl   = `${process.env.FRONTEND_URL || 'https://smt-orders.com'}/t/${order.trackingToken}`;
  const orderNumber   = order.id.slice(-8).toUpperCase();
  const customerName  = order.account.contactName || order.account.name || 'Customer';
  const companyName   = company?.companyName || 'Stealth Machine Tools';
  const companyPhone  = company?.phone  || '';
  const companyEmail  = company?.email  || '';

  const emailServiceModule = await import('./emailService.js');
  const emailService = emailServiceModule.default || emailServiceModule;
  const dbTemplate = await prisma.emailTemplate.findUnique({ where: { templateKey: 'customer_files' } });

  let subjectLine, html;
  if (dbTemplate) {
    const { wrapInBaseTemplate } = await import('./emailTemplates.js');
    const vars = { customerName, orderNumber, totalCount: String(docs.length), photoCount: String(photoCount), videoCount: String(videoCount), manualCount: String(manualCount), documentCount: String(documentCount), trackingUrl, companyName, companyPhone, companyEmail };
    const p = str => { let out = str; for (const [k, v] of Object.entries(vars)) out = out.replace(new RegExp('\\{\\{' + k + '\\}\\}', 'g'), v); return out; };
    subjectLine = p(dbTemplate.subject);
    const RED = '#dc2626', LIGHT = '#f5f5f5';
    html = wrapInBaseTemplate(
      `<tr bgcolor="${RED}"><td bgcolor="${RED}" style="background-color:${RED};padding:24px 30px;text-align:center;"><h1 style="margin:0;font-size:22px;font-weight:700;color:#ffffff;font-family:Arial,Helvetica,sans-serif;">New Files Available</h1></td></tr>` +
      `<tr><td bgcolor="#ffffff" style="padding:30px;color:#333333;font-size:15px;line-height:1.6;background-color:#ffffff;">${p(dbTemplate.bodyContent || '')}${dbTemplate.closingContent ? `<div style="margin-top:28px;padding-top:20px;border-top:1px solid #dddddd;">${p(dbTemplate.closingContent)}</div>` : ''}</td></tr>` +
      `<tr><td bgcolor="${LIGHT}" style="background-color:${LIGHT};padding:20px 30px;text-align:center;font-size:12px;color:#666666;">${p(dbTemplate.footerContent || `<p>${companyName}</p>`)}</td></tr>`,
      subjectLine
    );
  } else {
    const { getCustomerFilesEmailTemplate } = await import('./emailTemplates.js');
    subjectLine = 'New files available for your order';
    html = getCustomerFilesEmailTemplate({ customerName, orderNumber, photoCount, videoCount, manualCount, documentCount, totalCount: docs.length, trackingUrl, companyName, companyPhone, companyEmail });
  }

  let result;
  try {
    result = await emailService.sendEmail({ to: order.account.email, from: fromEmail, fromName, replyTo: fromEmail, subject: subjectLine, html });
  } catch (e) {
    result = { success: false, error: e.message };
  }

  // Record on the audit log's Emails tab. Awaited so the auto job sees the
  // row on its next pass; logAlertEmail never throws.
  await logAlertEmail({
    category: 'CUSTOMER_FILES',
    fromEmail,
    fromName,
    toEmail: order.account.email,
    toName: customerName,
    replyTo: fromEmail,
    subject: subjectLine,
    status: result?.success ? 'SENT' : 'FAILED',
    errorMessage: result?.success ? null : (result?.error || 'Unknown error'),
    sesMessageId: result?.messageId || null,
    orderId,
    triggeredByUserId,
    triggeredByName,
    metadata: { auto, totalCount: docs.length, photoCount, videoCount, manualCount, documentCount, customerName },
  });

  return result?.success
    ? { ok: true, httpStatus: 200 }
    : { ok: false, httpStatus: 500, error: result?.error || 'Failed to send notification' };
}

/**
 * One pass of the auto-notify job. Exported for manual testing.
 */
export async function runCustomerFilesAutoNotify(prisma, now = new Date()) {
  const quietCutoff = new Date(now.getTime() - QUIET_MS);

  // Manufacturer uploads in the window we care about.
  const uploads = await prisma.customerDocument.findMany({
    where: {
      isComplete: true,
      uploadedAt: { gte: AUTO_NOTIFY_SINCE },
      uploadedBy: { role: 'MANUFACTURER' },
    },
    select: { orderId: true, uploadedAt: true },
  });
  if (!uploads.length) return { checked: 0, sent: 0 };

  // Latest manufacturer upload per order.
  const latestByOrder = new Map();
  for (const u of uploads) {
    const prev = latestByOrder.get(u.orderId);
    if (!prev || u.uploadedAt > prev) latestByOrder.set(u.orderId, u.uploadedAt);
  }

  let sent = 0;
  for (const [orderId, latestUpload] of latestByOrder) {
    // Still inside the quiet window: the manufacturer may be uploading more.
    if (latestUpload > quietCutoff) continue;

    // Already emailed (manually or automatically) since the latest upload.
    const alreadyLogged = await prisma.alertEmailLog.findFirst({
      where: { orderId, category: 'CUSTOMER_FILES', sentAt: { gte: latestUpload } },
      select: { id: true },
    });
    if (alreadyLogged) continue;

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: { isArchived: true, account: { select: { email: true } } },
    });
    if (!order || order.isArchived || !order.account?.email) continue;

    const r = await sendCustomerFilesEmail(prisma, orderId, { triggeredByName: AUTO_TRIGGER_NAME, auto: true });
    if (r.ok) sent++;
    console.log(`[CUSTOMER FILES AUTO] Order ${orderId}: ${r.ok ? 'sent' : 'failed - ' + r.error}`);
  }
  return { checked: latestByOrder.size, sent };
}

/**
 * Start the polling job. Call once at server startup.
 */
export function startCustomerFilesAutoNotify(prisma) {
  if (!AUTO_NOTIFY_ENABLED) {
    console.log('[CUSTOMER FILES AUTO] Disabled (CUSTOMER_FILES_AUTO_NOTIFY=off)');
    return;
  }
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runCustomerFilesAutoNotify(prisma);
    } catch (e) {
      console.error('[CUSTOMER FILES AUTO] Job error:', e.message);
    } finally {
      running = false;
    }
  };
  setTimeout(tick, FIRST_RUN_DELAY_MS);
  setInterval(tick, POLL_MS);
  console.log(`[CUSTOMER FILES AUTO] Started: quiet period ${QUIET_MS / 60000} min, uploads since ${AUTO_NOTIFY_SINCE.toISOString()}`);
}

export default { sendCustomerFilesEmail, runCustomerFilesAutoNotify, startCustomerFilesAutoNotify };
