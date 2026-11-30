// api/scripts/backfillReferences.js
// One-time (safe to re-run): add every board customer with a delivered machine
// to the customer reference map, then place their pins.
//
//   cd /var/www/order-tracker/api && node scripts/backfillReferences.js

import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { syncAllDeliveredAccounts, geocodeReference } from '../src/services/referenceService.js';

const prisma = new PrismaClient();

async function main() {
  const added = await syncAllDeliveredAccounts(prisma, { force: true });
  console.log(`Added ${added} customer(s) to the reference map.`);

  const pending = await prisma.referenceCustomer.findMany({
    where: { isActive: true, geocodeStatus: { in: ['PENDING', 'FAILED'] } },
    select: { id: true, companyName: true },
  });
  console.log(`Placing ${pending.length} pin(s)...`);
  let ok = 0, failed = [];
  for (const p of pending) {
    const r = await geocodeReference(prisma, p.id);
    if (r?.latitude != null) ok++; else failed.push(p.companyName);
  }
  console.log(`Placed ${ok} pin(s).`);
  if (failed.length) console.log(`Needs location (${failed.length}): ${failed.join(', ')}`);
}

main()
  .catch(e => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
