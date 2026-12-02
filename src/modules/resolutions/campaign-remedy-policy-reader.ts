import { and, eq, inArray } from 'drizzle-orm';
import type { DatabaseExecutor } from '../../db/client.js';
import { campaignRemedyOptions, caseResolutions, recallCases } from '../../db/schema/index.js';
import { ResourceNotFoundError } from '../../shared/errors.js';
import { deriveResolutionPolicy, type ResolutionPolicy } from './campaign-remedy-policy.js';

export async function readActiveRemedyCodesByVersionIds(
  db: DatabaseExecutor,
  versionIds: readonly string[],
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  if (!versionIds.length) return result;
  const rows = await db
    .select({
      versionId: campaignRemedyOptions.campaignVersionId,
      code: campaignRemedyOptions.code,
    })
    .from(campaignRemedyOptions)
    .where(
      and(
        inArray(campaignRemedyOptions.campaignVersionId, [...new Set(versionIds)]),
        eq(campaignRemedyOptions.active, true),
      ),
    );
  for (const row of rows)
    result.set(row.versionId, [...(result.get(row.versionId) ?? []), row.code]);
  return result;
}

export async function readResolutionPolicy(
  db: DatabaseExecutor,
  caseId: string,
): Promise<ResolutionPolicy> {
  const [row] = await db
    .select({
      versionId: recallCases.campaignVersionId,
      requestedType: caseResolutions.requestedType,
      approvedType: caseResolutions.approvedType,
    })
    .from(recallCases)
    .leftJoin(caseResolutions, eq(caseResolutions.caseId, recallCases.id))
    .where(eq(recallCases.id, caseId))
    .limit(1);
  if (!row) throw new ResourceNotFoundError('Case was not found.');
  const codes = await readActiveRemedyCodesByVersionIds(db, [row.versionId]);
  return deriveResolutionPolicy({
    campaignVersionId: row.versionId,
    activeRemedyCodes: codes.get(row.versionId) ?? [],
    requestedType: row.requestedType,
    approvedType: row.approvedType,
  });
}
