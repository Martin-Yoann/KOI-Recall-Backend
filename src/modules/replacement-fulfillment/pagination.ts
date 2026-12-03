import { and, count, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { DatabaseExecutor } from '../../db/client.js';
import {
  caseConsumers,
  caseResolutions,
  recallCampaigns,
  recallCases,
  replacementDeliveryContactRevisions,
} from '../../db/schema/index.js';
import type { SensitiveDataCryptoPort } from '../../platform/crypto/port.js';
import { DataIntegrityError } from '../../shared/errors.js';
import { deliveryContactSchema } from '../../contracts/replacement-fulfillment.js';
import { evaluateReplacement } from './policy.js';
import type { ReplacementFilter } from './service.js';

const contactColumns = {
  keyVersion: caseConsumers.keyVersion,
  firstNameEncrypted: caseConsumers.firstNameEncrypted,
  lastNameEncrypted: caseConsumers.lastNameEncrypted,
  phoneEncrypted: caseConsumers.phoneEncrypted,
  addressEncrypted: caseConsumers.addressEncrypted,
};
const revisionColumns = {
  encryptedContact: replacementDeliveryContactRevisions.encryptedContact,
  keyVersion: replacementDeliveryContactRevisions.keyVersion,
};
interface ContactSource {
  deliveryContactRevisionId: string | null;
  consumer: Pick<typeof caseConsumers.$inferSelect, keyof typeof contactColumns> | null;
  revision: Pick<
    typeof replacementDeliveryContactRevisions.$inferSelect,
    keyof typeof revisionColumns
  > | null;
}
async function readContact(row: ContactSource, crypto: SensitiveDataCryptoPort): Promise<unknown> {
  if (row.deliveryContactRevisionId) {
    if (!row.revision) throw new DataIntegrityError('Delivery revision is missing.');
    return JSON.parse(
      await crypto.decrypt({
        value: row.revision.encryptedContact,
        keyVersion: row.revision.keyVersion,
      }),
    ) as unknown;
  }
  if (!row.consumer) return null;
  const consumer = row.consumer;
  const decrypt = (value: string) => crypto.decrypt({ value, keyVersion: consumer.keyVersion });
  const [firstName, lastName, phone, address] = await Promise.all([
    decrypt(consumer.firstNameEncrypted),
    decrypt(consumer.lastNameEncrypted),
    consumer.phoneEncrypted ? decrypt(consumer.phoneEncrypted) : Promise.resolve(''),
    decrypt(consumer.addressEncrypted),
  ]);
  return { firstName, lastName, phone, address: JSON.parse(address) as unknown };
}
function conditions(f: ReplacementFilter, refs?: string[]) {
  return and(
    eq(caseResolutions.requestedType, 'replacement'),
    ...(['pending', 'missing_info'].includes(f.stage ?? '')
      ? [
          eq(caseResolutions.workflowVersion, 'no_return_v1'),
          eq(caseResolutions.status, 'approved'),
          eq(caseResolutions.approvedType, 'replacement'),
          eq(recallCases.status, 'approved'),
          isNull(caseResolutions.shipmentId),
        ]
      : []),
    ...(f.stage === 'legacy_review'
      ? [sql`${caseResolutions.workflowVersion} is distinct from 'no_return_v1'`]
      : []),
    ...(f.stage === 'shipped'
      ? [
          eq(caseResolutions.workflowVersion, 'no_return_v1'),
          sql`${caseResolutions.shipmentId} is not null`,
        ]
      : []),
    ...(refs ? [inArray(recallCases.publicReference, refs)] : []),
    ...(f.campaignId ? [eq(recallCases.campaignId, f.campaignId)] : []),
    ...(f.caseReference
      ? [eq(recallCases.publicReference, f.caseReference.trim().toUpperCase())]
      : []),
    ...(f.trackingNumber ? [eq(caseResolutions.trackingNumber, f.trackingNumber.trim())] : []),
    ...(f.approvedFrom ? [sql`${caseResolutions.approvedAt} >= ${new Date(f.approvedFrom)}`] : []),
    ...(f.approvedTo ? [sql`${caseResolutions.approvedAt} <= ${new Date(f.approvedTo)}`] : []),
  );
}

/** Only contact-dependent stages require a bounded scan of encrypted contact fields.
 * SQL owns all other filtering, ordering and pagination. No per-case SELECTs.
 * The caller keeps count, scan and page hydration in one consistent transaction.
 */
export async function selectReplacementWindow(
  tx: DatabaseExecutor,
  crypto: SensitiveDataCryptoPort,
  f: ReplacementFilter,
  window: { offset: number; limit: number; countAll: boolean },
  refs?: string[],
) {
  const where = conditions(f, refs);
  if (!['pending', 'missing_info'].includes(f.stage ?? '')) {
    if (f.stage && !['shipped', 'legacy_review'].includes(f.stage)) return { ids: [], total: 0 };
    const [summary] = await tx
      .select({ total: count() })
      .from(recallCases)
      .innerJoin(caseResolutions, eq(caseResolutions.caseId, recallCases.id))
      .where(where);
    const page = await tx
      .select({ id: recallCases.id })
      .from(recallCases)
      .innerJoin(caseResolutions, eq(caseResolutions.caseId, recallCases.id))
      .where(where)
      .orderBy(desc(recallCases.submittedAt), desc(recallCases.id))
      .limit(window.limit)
      .offset(window.offset);
    return { ids: page.map((row) => row.id), total: summary?.total ?? 0 };
  }
  const oneItem = sql<boolean>`jsonb_array_length(case when jsonb_typeof(${caseResolutions.replacementItems}) = 'array' then ${caseResolutions.replacementItems} else '[]'::jsonb end) = 1`;
  const ids: string[] = [];
  let total = 0,
    cursor: string | undefined;
  for (;;) {
    const batch = await tx
      .select({
        id: recallCases.id,
        oneItem,
        deliveryContactRevisionId: caseResolutions.deliveryContactRevisionId,
        consumer: contactColumns,
        revision: revisionColumns,
      })
      .from(recallCases)
      .innerJoin(caseResolutions, eq(caseResolutions.caseId, recallCases.id))
      .leftJoin(caseConsumers, eq(caseConsumers.caseId, recallCases.id))
      .leftJoin(
        replacementDeliveryContactRevisions,
        and(
          eq(replacementDeliveryContactRevisions.id, caseResolutions.deliveryContactRevisionId),
          eq(replacementDeliveryContactRevisions.resolutionId, caseResolutions.id),
        ),
      )
      .where(
        and(
          where,
          f.stage === 'pending' ? oneItem : undefined,
          cursor
            ? sql`(${recallCases.submittedAt},${recallCases.id}) < (select cursor_case.submitted_at, cursor_case.id from recall_cases cursor_case where cursor_case.id = ${cursor}::uuid)`
            : undefined,
        ),
      )
      .orderBy(desc(recallCases.submittedAt), desc(recallCases.id))
      .limit(200);
    if (!batch.length) break;
    const matches = await Promise.all(
      batch.map(async (row) => {
        const ready =
          row.oneItem && deliveryContactSchema.safeParse(await readContact(row, crypto)).success;
        return f.stage === 'pending' ? ready : !ready;
      }),
    );
    for (let index = 0; index < batch.length; index++) {
      if (!matches[index]) continue;
      if (total >= window.offset && ids.length < window.limit) ids.push(batch[index]!.id);
      total++;
      if (!window.countAll && total >= window.offset + window.limit) return { ids, total };
    }
    cursor = batch[batch.length - 1]!.id;
    if (batch.length < 200) break;
  }
  return { ids, total };
}

/** Hydrate only the selected page/export, not the entire candidate population. */
export async function readReplacementRows(
  tx: DatabaseExecutor,
  crypto: SensitiveDataCryptoPort,
  ids: string[],
) {
  if (!ids.length) return [];
  const rows = await tx
    .select({
      c: recallCases,
      r: caseResolutions,
      campaignSlug: recallCampaigns.slug,
      consumer: contactColumns,
      revision: revisionColumns,
    })
    .from(recallCases)
    .innerJoin(caseResolutions, eq(caseResolutions.caseId, recallCases.id))
    .innerJoin(recallCampaigns, eq(recallCampaigns.id, recallCases.campaignId))
    .leftJoin(caseConsumers, eq(caseConsumers.caseId, recallCases.id))
    .leftJoin(
      replacementDeliveryContactRevisions,
      and(
        eq(replacementDeliveryContactRevisions.id, caseResolutions.deliveryContactRevisionId),
        eq(replacementDeliveryContactRevisions.resolutionId, caseResolutions.id),
      ),
    )
    .where(inArray(recallCases.id, ids))
    .orderBy(desc(recallCases.submittedAt), desc(recallCases.id));
  return Promise.all(
    rows.map(async (row) => {
      const contact = await readContact(
        { ...row, deliveryContactRevisionId: row.r.deliveryContactRevisionId },
        crypto,
      );
      return {
        c: row.c,
        r: row.r,
        campaignSlug: row.campaignSlug,
        contact: { contact, contactRevisionId: row.r.deliveryContactRevisionId },
        ...evaluateReplacement({
          ...row.r,
          caseStatus: row.c.status,
          contactValid: deliveryContactSchema.safeParse(contact).success,
        }),
      };
    }),
  );
}
