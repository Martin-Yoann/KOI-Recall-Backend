/** Read-only operational classification. Never rewrites cases or published versions. */
import { writeFile } from 'node:fs/promises';
import { eq, sql } from 'drizzle-orm';
import { createDatabase } from '../src/db/client.js';
import {
  recallCampaigns,
  campaignVersions,
  recallCases,
  caseResolutions,
} from '../src/db/schema/index.js';
import { readActiveRemedyCodesByVersionIds } from '../src/modules/resolutions/campaign-remedy-policy-reader.js';
import { deriveResolutionPolicy } from '../src/modules/resolutions/campaign-remedy-policy.js';

const slug = process.argv[2];
const output = process.argv[3];
if (!slug || !output || !process.env.DATABASE_URL)
  throw new Error('Supply campaign slug, controlled output file, and DATABASE_URL.');
const handle = createDatabase(process.env.DATABASE_URL);
try {
  const report = await handle.transaction(async (tx) => {
    await tx.execute(sql`set transaction read only`);
    const [campaign] = await tx
      .select()
      .from(recallCampaigns)
      .where(eq(recallCampaigns.slug, slug))
      .limit(1);
    if (!campaign) throw new Error('Campaign not found.');
    const versions = await tx
      .select()
      .from(campaignVersions)
      .where(eq(campaignVersions.campaignId, campaign.id));
    const codes = await readActiveRemedyCodesByVersionIds(
      tx,
      versions.map((v) => v.id),
    );
    const rows = await tx
      .select({
        id: recallCases.id,
        caseReference: recallCases.publicReference,
        campaignVersionId: recallCases.campaignVersionId,
        caseStatus: recallCases.status,
        requestedType: caseResolutions.requestedType,
        approvedType: caseResolutions.approvedType,
        resolutionStatus: caseResolutions.status,
        hasShipment: sql<boolean>`${caseResolutions.shipmentId} is not null or ${caseResolutions.trackingNumber} is not null`,
      })
      .from(recallCases)
      .leftJoin(caseResolutions, eq(caseResolutions.caseId, recallCases.id))
      .where(eq(recallCases.campaignId, campaign.id));
    const cases = rows.map((row) => {
      const policy = deriveResolutionPolicy({
        campaignVersionId: row.campaignVersionId,
        activeRemedyCodes: codes.get(row.campaignVersionId) ?? [],
        requestedType: row.requestedType,
        approvedType: row.approvedType,
      });
      const classification =
        policy.blockingReason ?? policy.reviewReason ?? 'consistent_historical_fact';
      return {
        ...row,
        classification,
        blockingNewApproval:
          row.resolutionStatus === 'requested' && classification !== 'consistent_historical_fact',
        evidence: { caseReference: row.caseReference, campaignVersionId: row.campaignVersionId },
        responsibleRoles: {
          business: 'Owner',
          compliance: 'COMPLIANCE assigned by Owner',
          technical: 'Application maintainer',
          reviewer: 'Assigned case reviewer',
        },
        decision:
          classification === 'consistent_historical_fact'
            ? 'Preserve the recorded request, approval and fulfillment.'
            : 'Preserve facts; business/compliance decision is required before repair or enrollment.',
      };
    });
    return {
      observedAt: new Date().toISOString(),
      readOnly: true,
      campaign: {
        id: campaign.id,
        slug: campaign.slug,
        isTestData: campaign.isTestData,
        publishedVersionId: campaign.publishedVersionId,
      },
      versions: versions.map((v) => ({
        id: v.id,
        number: v.versionNumber,
        status: v.status,
        activeRemedies: codes.get(v.id) ?? [],
        hasFulfillmentPolicy: Boolean(v.replacementFulfillmentPolicy),
        approvalCount: v.approvals?.length ?? 0,
      })),
      summary: {
        cases: cases.length,
        configurationOrTypeAnomalies: cases.filter(
          (c) => c.classification !== 'consistent_historical_fact',
        ).length,
        blockingNewApprovals: cases.filter((c) => c.blockingNewApproval).length,
      },
      cases,
    };
  });
  await writeFile(output, JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify({ campaign: slug, ...report.summary, readOnly: true }));
} finally {
  await handle.close();
}
