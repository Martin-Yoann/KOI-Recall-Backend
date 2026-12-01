import { eq } from 'drizzle-orm';
import type { DatabaseExecutor } from '../../db/client.js';
import { caseResolutions, recallCases, shippingCarriers } from '../../db/schema/index.js';
import { projectReplacement } from './projection.js';
/** Caller must establish case ownership before invoking this reader. */
export async function readReplacementPublicView(db: DatabaseExecutor, caseId: string) {
  const [row] = await db
    .select({
      caseStatus: recallCases.status,
      workflowVersion: caseResolutions.workflowVersion,
      status: caseResolutions.status,
      approvedType: caseResolutions.approvedType,
      replacementItems: caseResolutions.replacementItems,
      shipmentId: caseResolutions.shipmentId,
      carrierCode: caseResolutions.carrierCode,
      carrierName: caseResolutions.carrierName,
      trackingNumber: caseResolutions.trackingNumber,
      shippedAt: caseResolutions.shippedAt,
    })
    .from(recallCases)
    .innerJoin(caseResolutions, eq(caseResolutions.caseId, recallCases.id))
    .where(eq(recallCases.id, caseId));
  if (!row) return null;
  const [carrier] = row.carrierCode
    ? await db.select().from(shippingCarriers).where(eq(shippingCarriers.code, row.carrierCode))
    : [];
  return projectReplacement(row, carrier);
}
