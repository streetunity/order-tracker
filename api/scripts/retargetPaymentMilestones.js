// api/scripts/retargetPaymentMilestones.js
// Moves existing 50/40/10 customer payment milestones to the current trigger stages:
//   40% Progress Payment: QC        -> SHIPPING  (Preparing Container)
//   10% Final Payment:    DELIVERED -> COMPLETED (Training Complete)
// Only rows that have not fired yet and are not paid are touched. Rows whose order
// has already reached the new stage are marked due now, since that stage is past.
// Commission payouts are not touched.
//
// Run from the api/ directory:
//   node scripts/retargetPaymentMilestones.js           (dry run, changes nothing)
//   node scripts/retargetPaymentMilestones.js --apply   (writes the changes)
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { STAGES } from '../src/state.js';

const MAP = { QC: 'SHIPPING', DELIVERED: 'COMPLETED' };
const APPLY = process.argv.includes('--apply');
const prisma = new PrismaClient();

async function main() {
  const rows = await prisma.invoicePaymentSchedule.findMany({
    where: {
      triggerStage: { in: Object.keys(MAP) },
      triggeredAt: null,
      status: { not: 'PAID' },
      invoice: { isDeleted: false },
    },
    include: { invoice: { select: { invoiceNumber: true, orderId: true } } },
    orderBy: [{ invoiceId: 'asc' }, { sortOrder: 'asc' }],
  });

  const alreadyFired = await prisma.invoicePaymentSchedule.count({
    where: { triggerStage: { in: Object.keys(MAP) }, triggeredAt: { not: null } },
  });

  console.log(`${APPLY ? 'APPLY' : 'DRY RUN'}: ${rows.length} unfired milestone row(s) to retarget.`);
  console.log(`(${alreadyFired} row(s) already fired under the old stages are left as is.)\n`);

  const now = new Date();
  let retargeted = 0;
  let dueNow = 0;

  for (const row of rows) {
    const newStage = MAP[row.triggerStage];
    let items = [];
    if (row.invoice.orderId) {
      items = await prisma.orderItem.findMany({
        where: { orderId: row.invoice.orderId, archivedAt: null },
        select: { currentStage: true },
      });
    }
    const reached = items.length > 0 &&
      items.every(i => STAGES.indexOf(i.currentStage) >= STAGES.indexOf(newStage));
    const stages = items.map(i => i.currentStage).join(', ') || 'no order yet';

    console.log(
      `${row.invoice.invoiceNumber}  ${row.description}  ${row.triggerStage} -> ${newStage}` +
      `${reached ? '  [stage already reached: due now]' : ''}  items: ${stages}`
    );

    if (APPLY) {
      await prisma.invoicePaymentSchedule.update({
        where: { id: row.id },
        data: reached
          ? { triggerStage: newStage, triggeredAt: now, dueDate: now }
          : { triggerStage: newStage },
      });
    }
    retargeted++;
    if (reached) dueNow++;
  }

  console.log(`\n${APPLY ? 'Updated' : 'Would update'} ${retargeted} row(s); ${dueNow} ${APPLY ? 'marked' : 'would be marked'} due now.`);
  if (!APPLY) console.log('Re-run with --apply to write these changes.');
}

main()
  .catch(e => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
