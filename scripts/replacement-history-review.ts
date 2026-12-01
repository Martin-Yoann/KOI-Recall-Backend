import 'dotenv/config';
import { eq } from 'drizzle-orm';
import { createDatabase } from '../src/db/client.js';
import { caseResolutions, recallCases } from '../src/db/schema/index.js';
const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required. This script only reads data.');
const handle = createDatabase(url);
try {
  const rows = await handle.db
    .select({
      reference: recallCases.publicReference,
      workflow: caseResolutions.workflowVersion,
      status: caseResolutions.status,
      approvedType: caseResolutions.approvedType,
      carrier: caseResolutions.carrierCode,
      tracking: caseResolutions.trackingNumber,
      date: caseResolutions.shippedAt,
    })
    .from(caseResolutions)
    .innerJoin(recallCases, eq(recallCases.id, caseResolutions.caseId))
    .where(eq(caseResolutions.approvedType, 'replacement'));
  console.log(
    JSON.stringify(
      {
        dryRun: true,
        records: rows
          .filter((r) => r.workflow === null)
          .map((r) => ({
            caseReference: r.reference,
            category: r.tracking
              ? r.carrier && r.date
                ? 'complete_historical_facts'
                : 'tracking_requires_review'
              : r.status === 'externally_completed'
                ? 'completed_without_shipping_facts'
                : 'unshipped_legacy',
          })),
      },
      null,
      2,
    ),
  );
} finally {
  await handle.close();
}
