import { deriveResolutionPolicy } from './campaign-remedy-policy.js';
import {
  readResolutionPolicy,
  readActiveRemedyCodesByVersionIds,
} from './campaign-remedy-policy-reader.js';
import { ResolutionPolicyViolationError } from '../../shared/errors.js';
import { DrizzleAuditService } from '../staff/drizzle-audit-service.js';
import type { AuditService } from '../staff/audit-service.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  replacementPolicySchema,
  deliveryContactSchema,
  replacementItemsSchema,
  trackingNumberSchema,
} from '../../contracts/replacement-fulfillment.js';
import { evaluateReplacement, manifestDigest } from '../replacement-fulfillment/policy.js';
import {
  buildCarrierTrackingUrl,
  buildCarrierHomepageUrl,
} from '../replacement-fulfillment/tracking-link.js';
import type { ReplacementItem, ShipmentWriteResult } from '../replacement-fulfillment/types.js';
import { and, eq, sql } from 'drizzle-orm';

import type { DatabaseExecutor, DatabaseHandle } from '../../db/client.js';
import {
  adminAuditEvents,
  caseEvents,
  caseResolutions,
  recallCases,
  caseConsumers,
  campaignVersions,
  replacementDeliveryContactRevisions,
  shippingCarriers,
  idempotencyRecords,
  communications,
  outboxEvents,
} from '../../db/schema/index.js';
import type { SensitiveDataCryptoPort } from '../../platform/crypto/port.js';
import type { EmailTriggerService } from '../communications/email-trigger-service.js';
import type { AuditMetadata } from '../staff/audit-metadata.js';
import {
  ClaimConflictError,
  ClaimValidationError,
  DataIntegrityError,
  ResourceNotFoundError,
} from '../../shared/errors.js';
import type { StaffRole } from '../staff/permissions.js';
import type {
  ApproveResolutionInput,
  CancelResolutionInput,
  CaseResolution,
  CaseResolutionService,
  CaseResolutionStatus,
  CaseResolutionType,
  CompleteResolutionInput,
  RecordShipmentInput,
  RequestResolutionInput,
} from './service.js';

/**
 * Normalises a campaign remedy code to the resolution type this ledger tracks.
 *
 * The two are different vocabularies. A campaign names what the consumer asked
 * for; the ledger records how the remedy is fulfilled, which is either a payment
 * or a shipment. `repair` and `voucher` are fulfilled by posting something, so
 * they normalise to `replacement`.
 *
 * A code this ledger cannot fulfil fails closed instead of being classified.
 * The previous form — `remedyCode === 'refund' ? 'refund' : 'replacement'` —
 * classified every other code as a shipment, so a campaign offering disposal
 * instructions produced a case waiting to post a product the consumer had been
 * told to dispose of, with nothing in the flow having asked about disposal.
 * Consumer disposal is never a remedy option: it runs through the disposal task
 * surface, which gates it on eligibility, approved instructions and an issued
 * permission. Refusing the code here is what keeps the two vocabularies apart.
 */
export { resolutionTypeForRemedyCode } from './campaign-remedy-policy.js';

function toCaseResolution(row: typeof caseResolutions.$inferSelect): CaseResolution {
  return {
    workflowVersion: row.workflowVersion,
    replacementItems: row.replacementItems,
    carrierCode: row.carrierCode,
    carrierName: row.carrierName,
    shipmentId: row.shipmentId,
    shipmentRevision: row.shipmentRevision,
    id: row.id,
    caseId: row.caseId,
    requestedType: row.requestedType,
    requestedRemedyOptionId: row.requestedRemedyOptionId,
    approvedType: row.approvedType,
    status: row.status,
    refundAmountMinor: row.refundAmountMinor,
    currency: row.currency,
    approvedByStaffUserId: row.approvedByStaffUserId,
    approvedAt: row.approvedAt ? row.approvedAt.toISOString() : null,
    externalReference: row.externalReference,
    completedByStaffUserId: row.completedByStaffUserId,
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    trackingNumber: row.trackingNumber,
    shippedAt: row.shippedAt ? row.shippedAt.toISOString() : null,
    version: row.version,
  };
}

const ISO4217 = /^[A-Z]{3}$/;

/**
 * Drizzle-backed CaseResolutionModule. Approve/complete/cancel each open their
 * own transaction so the resolution write, the Case Event, and the Admin Audit
 * Event commit or roll back together (ADR redesign §5.1 / §10).
 */
export class DrizzleCaseResolutionService implements CaseResolutionService {
  constructor(
    private readonly handle: DatabaseHandle,
    private readonly crypto: SensitiveDataCryptoPort,
    private readonly emailTrigger?: EmailTriggerService,
    private readonly consumerWebBaseUrl = 'https://www.koiimporterinc.com',
    private readonly denialAudit: AuditService = new DrizzleAuditService(handle.db),
  ) {}

  async requestFromSubmission(tx: DatabaseExecutor, input: RequestResolutionInput): Promise<void> {
    await tx.insert(caseResolutions).values({
      caseId: input.caseId,
      requestedType: input.requestedType,
      requestedRemedyOptionId: input.requestedRemedyOptionId,
      workflowVersion: input.workflowVersion ?? null,
      replacementPolicy: input.replacementPolicy ?? null,
      status: 'requested',
      version: 1,
    });
    await tx.insert(caseEvents).values({
      caseId: input.caseId,
      eventType: 'resolution.requested',
      actorType: 'system',
      data: { resolutionType: input.requestedType, status: 'requested' },
    });
  }

  async approve(input: ApproveResolutionInput): Promise<CaseResolution> {
    const note = await this.crypto.encrypt(input.note);
    try {
      const result = await this.handle.transaction(async (tx) => {
        await tx
          .select({ id: recallCases.id })
          .from(recallCases)
          .where(eq(recallCases.id, input.caseId))
          .for('update');
        const locked = await this.lockForUpdate(tx, input.caseId);
        this.assertVersion(locked.version, input.expectedVersion);
        this.assertStatus(locked.status, 'requested', 'approved');

        const policy = await readResolutionPolicy(tx, input.caseId);
        const reason =
          policy.blockingReason ??
          policy.reviewReason ??
          (!policy.allowedApprovalTypes.includes(input.type)
            ? 'resolution_type_not_allowed'
            : null);
        if (reason) throw new ResolutionPolicyViolationError(reason);
        const resolutionType: CaseResolutionType = input.type;
        let refundAmountMinor: number | null = null;
        let currency: string | null = null;
        if (resolutionType === 'refund') {
          if (!input.refundAmountMinor || input.refundAmountMinor <= 0) {
            throw new ClaimValidationError('refundAmountMinor must be a positive integer.');
          }
          if (!input.currency || !ISO4217.test(input.currency)) {
            throw new ClaimValidationError('currency must be an uppercase ISO 4217 code.');
          }
          refundAmountMinor = input.refundAmountMinor;
          currency = input.currency;
        }

        const [updated] = await tx
          .update(caseResolutions)
          .set({
            approvedType: resolutionType,
            status: 'approved',
            refundAmountMinor,
            currency,
            approvedByStaffUserId: input.actorUserId,
            approvedAt: new Date(),
            approvalNoteEncrypted: note.value,
            approvalNoteKeyVersion: note.keyVersion,
            version: input.expectedVersion + 1,
            updatedAt: new Date(),
          })
          .where(eq(caseResolutions.id, locked.id))
          .returning();
        if (!updated) throw new DataIntegrityError('Resolution update returned no row.');

        await tx.insert(caseEvents).values({
          caseId: input.caseId,
          eventType: 'resolution.approved',
          actorType: 'staff',
          actorId: input.actorUserId,
          data: {
            resolutionType,
            ...(refundAmountMinor !== null ? { refundAmountMinor } : {}),
            ...(currency !== null ? { currency } : {}),
          },
        });
        await this.recordAudit(
          tx,
          input.actorUserId,
          input.actorRole,
          'resolution.approve',
          input.caseId,
          locked.id,
          {
            resolutionType,
            ...(refundAmountMinor !== null ? { refundAmountMinor } : {}),
            ...(currency !== null ? { currency } : {}),
          },
        );

        // Resolve case display fields for the approval email (03A/03B).
        const [caseInfo] = await tx
          .select({ publicReference: recallCases.publicReference, locale: recallCases.locale })
          .from(recallCases)
          .where(eq(recallCases.id, input.caseId));

        if (!caseInfo) {
          throw new ResourceNotFoundError(
            `Case ${input.caseId} not found for resolution approval.`,
          );
        }

        const templateKey =
          resolutionType === 'refund' ? 'refund_approved' : 'replacement_approved';
        const variables: Record<string, string> = { caseReference: caseInfo.publicReference };
        if (resolutionType === 'refund') {
          variables.refundAmount = (refundAmountMinor! / 100).toFixed(2);
          variables.refundCurrency = currency!;
        } else {
          variables.replacementItem =
            caseInfo.locale === 'es-US' ? 'Producto de reemplazo' : 'Replacement Product';
        }

        await this.emailTrigger?.trigger(tx, {
          caseId: input.caseId,
          templateKey,
          locale: caseInfo.locale,
          variables,
          deduplicationKey: `res-approve:${input.caseId}:${resolutionType}`,
          eventType: 'resolution.approval.requested',
        });

        return toCaseResolution(updated);
      });
      return result;
    } catch (error) {
      if (error instanceof ResolutionPolicyViolationError) {
        const [caseRow] = await this.handle.db
          .select({ reference: recallCases.publicReference })
          .from(recallCases)
          .where(eq(recallCases.id, input.caseId))
          .limit(1);
        if (!caseRow)
          throw new DataIntegrityError(
            'Resolution denial audit could not resolve the case reference.',
          );
        await this.denialAudit.record({
          actorUserId: input.actorUserId,
          actorRole: input.actorRole,
          action: 'resolution.approve',
          resourceType: 'case',
          resourceId: caseRow.reference,
          outcome: 'denied',
          reasonCode: error.reasonCode,
        });
      }
      throw error;
    }
  }

  async recordExternalCompletion(input: CompleteResolutionInput): Promise<CaseResolution> {
    const note = await this.crypto.encrypt(input.note);
    return this.handle.transaction(async (tx) => {
      const locked = await this.lockForUpdate(tx, input.caseId);
      this.assertVersion(locked.version, input.expectedVersion);
      if (locked.workflowVersion === 'no_return_v1' && locked.approvedType === 'replacement')
        throw new ClaimValidationError('Record the complete replacement shipment instead.');
      this.assertStatus(locked.status, 'approved', 'externally_completed');

      const [updated] = await tx
        .update(caseResolutions)
        .set({
          status: 'externally_completed',
          externalReference: input.externalReference ?? null,
          completionNoteEncrypted: note.value,
          completionNoteKeyVersion: note.keyVersion,
          completedByStaffUserId: input.actorUserId,
          completedAt: new Date(),
          version: input.expectedVersion + 1,
          updatedAt: new Date(),
        })
        .where(eq(caseResolutions.id, locked.id))
        .returning();
      if (!updated) throw new DataIntegrityError('Resolution update returned no row.');

      await tx.insert(caseEvents).values({
        caseId: input.caseId,
        eventType: 'resolution.externally_completed',
        actorType: 'staff',
        actorId: input.actorUserId,
        data: {
          ...(input.externalReference ? { externalReference: input.externalReference } : {}),
        },
      });
      await this.recordAudit(
        tx,
        input.actorUserId,
        input.actorRole,
        'resolution.complete',
        input.caseId,
        locked.id,
        {
          ...(input.externalReference ? { externalReference: input.externalReference } : {}),
        },
      );

      // 05 refund_completed — the money-side fact is only emailed once the
      // external completion is recorded, and never for replacements.
      if (updated.approvedType === 'refund') {
        const [caseInfo] = await tx
          .select({ publicReference: recallCases.publicReference, locale: recallCases.locale })
          .from(recallCases)
          .where(eq(recallCases.id, input.caseId));
        if (!caseInfo) {
          throw new ResourceNotFoundError(
            `Case ${input.caseId} not found for resolution completion.`,
          );
        }
        await this.emailTrigger?.trigger(tx, {
          caseId: input.caseId,
          templateKey: 'refund_completed',
          locale: caseInfo.locale,
          variables: {
            caseReference: caseInfo.publicReference,
            refundAmount: ((updated.refundAmountMinor ?? 0) / 100).toFixed(2),
            refundCurrency: updated.currency ?? '',
            referenceLine: input.externalReference ? `Reference: ${input.externalReference}` : '',
          },
          deduplicationKey: `res-complete:${input.caseId}`,
          eventType: 'resolution.completion.requested',
        });
      }

      return toCaseResolution(updated);
    });
  }

  async recordShipment(input: RecordShipmentInput): Promise<CaseResolution> {
    const trackingNumber = input.trackingNumber.trim();
    if (trackingNumber.length < 3 || trackingNumber.length > 120) {
      throw new ClaimValidationError('trackingNumber must be 3-120 characters.');
    }
    return this.handle.transaction(async (tx) => {
      const locked = await this.lockForUpdate(tx, input.caseId);
      this.assertVersion(locked.version, input.expectedVersion);
      if (locked.workflowVersion === 'no_return_v1')
        throw new ClaimValidationError(
          'Use the replacement fulfillment shipment form with carrier and idempotency key.',
        );
      this.assertStatus(locked.status, 'approved', 'record a shipment');
      if (locked.approvedType !== 'replacement') {
        throw new ClaimValidationError(
          'A shipment can only be recorded for an approved replacement resolution.',
        );
      }

      const shippedAt = input.shippedAt ?? new Date();
      const [updated] = await tx
        .update(caseResolutions)
        .set({
          trackingNumber,
          shippedAt,
          version: input.expectedVersion + 1,
          updatedAt: new Date(),
        })
        .where(eq(caseResolutions.id, locked.id))
        .returning();
      if (!updated) throw new DataIntegrityError('Resolution update returned no row.');

      await tx.insert(caseEvents).values({
        caseId: input.caseId,
        eventType: 'replacement.shipped',
        actorType: 'staff',
        actorId: input.actorUserId,
        data: { trackingNumber, shippedAt: shippedAt.toISOString() },
      });
      await this.recordAudit(
        tx,
        input.actorUserId,
        input.actorRole,
        'resolution.ship',
        input.caseId,
        locked.id,
        { trackingNumber },
      );

      // 06 replacement_shipped — requires this authoritative shipment fact;
      // approval alone never claims shipment.
      const [caseInfo] = await tx
        .select({ publicReference: recallCases.publicReference, locale: recallCases.locale })
        .from(recallCases)
        .where(eq(recallCases.id, input.caseId));
      if (!caseInfo) {
        throw new ResourceNotFoundError(`Case ${input.caseId} not found for shipment recording.`);
      }
      await this.emailTrigger?.trigger(tx, {
        caseId: input.caseId,
        templateKey: 'shipment_shipped',
        locale: caseInfo.locale,
        variables: { caseReference: caseInfo.publicReference, trackingNumber },
        deduplicationKey: `res-ship:${input.caseId}:${trackingNumber}`,
        eventType: 'replacement.shipment.requested',
      });

      return toCaseResolution(updated);
    });
  }

  async cancel(input: CancelResolutionInput): Promise<CaseResolution> {
    const note = await this.crypto.encrypt(input.note);
    return this.handle.transaction(async (tx) => {
      await tx
        .select({ id: recallCases.id })
        .from(recallCases)
        .where(eq(recallCases.id, input.caseId))
        .for('update');
      const locked = await this.lockForUpdate(tx, input.caseId);
      this.assertVersion(locked.version, input.expectedVersion);

      if (locked.status === 'approved' && !input.actorIsAdministrator) {
        throw new ClaimValidationError('Only an administrator may cancel an approved resolution.');
      }
      if (locked.status !== 'requested' && locked.status !== 'approved') {
        throw new ClaimValidationError(
          `Resolution in status '${locked.status}' cannot be cancelled.`,
        );
      }

      const [updated] = await tx
        .update(caseResolutions)
        .set({
          status: 'cancelled',
          completionNoteEncrypted: note.value,
          completionNoteKeyVersion: note.keyVersion,
          version: input.expectedVersion + 1,
          updatedAt: new Date(),
        })
        .where(eq(caseResolutions.id, locked.id))
        .returning();
      if (!updated) throw new DataIntegrityError('Resolution update returned no row.');

      await tx.insert(caseEvents).values({
        caseId: input.caseId,
        eventType: 'resolution.cancelled',
        actorType: 'staff',
        actorId: input.actorUserId,
        data: {},
      });
      await this.recordAudit(
        tx,
        input.actorUserId,
        input.actorRole,
        'resolution.cancel',
        input.caseId,
        locked.id,
        {},
      );

      return toCaseResolution(updated);
    });
  }

  async getForCase(caseId: string): Promise<CaseResolution | null> {
    const [row] = await this.handle.db
      .select()
      .from(caseResolutions)
      .where(eq(caseResolutions.caseId, caseId))
      .limit(1);
    return row ? toCaseResolution(row) : null;
  }

  async readEffectiveDeliveryContact(
    tx: DatabaseExecutor,
    caseId: string,
  ): Promise<{ contact: unknown; contactRevisionId: string | null }> {
    const [r] = await tx.select().from(caseResolutions).where(eq(caseResolutions.caseId, caseId));
    if (r?.deliveryContactRevisionId) {
      const [revision] = await tx
        .select()
        .from(replacementDeliveryContactRevisions)
        .where(
          and(
            eq(replacementDeliveryContactRevisions.id, r.deliveryContactRevisionId),
            eq(replacementDeliveryContactRevisions.resolutionId, r.id),
          ),
        );
      if (!revision) throw new DataIntegrityError('Delivery revision is missing.');
      return {
        contact: JSON.parse(
          await this.crypto.decrypt({
            value: revision.encryptedContact,
            keyVersion: revision.keyVersion,
          }),
        ) as unknown,
        contactRevisionId: revision.id,
      };
    }
    const [c] = await tx.select().from(caseConsumers).where(eq(caseConsumers.caseId, caseId));
    if (!c) return { contact: null, contactRevisionId: null };
    const decrypt = (value: string) => this.crypto.decrypt({ value, keyVersion: c.keyVersion });
    const [firstName, lastName, phone, address] = await Promise.all([
      decrypt(c.firstNameEncrypted),
      decrypt(c.lastNameEncrypted),
      c.phoneEncrypted ? decrypt(c.phoneEncrypted) : Promise.resolve(''),
      decrypt(c.addressEncrypted),
    ]);
    return {
      contact: { firstName, lastName, phone, address: JSON.parse(address) as unknown },
      contactRevisionId: null,
    };
  }

  async adoptVerifiedLegacy(
    tx: DatabaseExecutor,
    input: {
      caseId: string;
      policyVersionId: string;
      expectedVersion: number;
      reason: string;
      actorUserId: string;
      actorRole: StaffRole;
    },
  ) {
    const [c] = await tx
      .select()
      .from(recallCases)
      .where(eq(recallCases.id, input.caseId))
      .for('update');
    if (!c) throw new ResourceNotFoundError('Case not found.');
    const r = await this.lockForUpdate(tx, c.id);
    this.assertVersion(r.version, input.expectedVersion);
    if (
      r.workflowVersion ||
      r.shipmentId ||
      r.trackingNumber ||
      r.status !== 'approved' ||
      r.approvedType !== 'replacement' ||
      c.status !== 'approved'
    )
      throw new ClaimValidationError(
        'Only verified approved unshipped legacy replacements can be enrolled. Incomplete historical shipment facts require manual review.',
      );
    const [version] = await tx
      .select()
      .from(campaignVersions)
      .where(
        and(
          eq(campaignVersions.id, input.policyVersionId),
          eq(campaignVersions.campaignId, c.campaignId),
          eq(campaignVersions.status, 'published'),
        ),
      )
      .for('share');
    if (!version)
      throw new ClaimValidationError(
        'Select a published replacement policy from the same campaign.',
      );
    const active =
      (await readActiveRemedyCodesByVersionIds(tx, [version.id])).get(version.id) ?? [];
    const targetPolicy = deriveResolutionPolicy({
      campaignVersionId: version.id,
      activeRemedyCodes: active,
      requestedType: 'replacement',
      approvedType: 'replacement',
    });
    if (targetPolicy.status !== 'ready' || !active.includes('replacement'))
      throw new ResolutionPolicyViolationError(
        targetPolicy.blockingReason ?? 'resolution_type_not_allowed',
      );
    const policy = replacementPolicySchema.parse(version.replacementFulfillmentPolicy);
    const reason = await this.crypto.encrypt(input.reason);
    const now = new Date();
    const [updated] = await tx
      .update(caseResolutions)
      .set({
        workflowVersion: 'no_return_v1',
        replacementPolicy: policy,
        replacementItems: null,
        version: r.version + 1,
        updatedAt: now,
      })
      .where(eq(caseResolutions.id, r.id))
      .returning();
    await tx.update(recallCases).set({ updatedAt: now }).where(eq(recallCases.id, c.id));
    await tx.insert(caseEvents).values({
      caseId: c.id,
      eventType: 'replacement.legacy.verified_enrollment',
      actorType: 'staff',
      actorId: input.actorUserId,
      data: {
        policyVersionId: version.id,
        reasonEncrypted: reason.value,
        reasonKeyVersion: reason.keyVersion,
      },
    });
    await this.recordAudit(
      tx,
      input.actorUserId,
      input.actorRole,
      'replacement.legacy.enroll',
      c.id,
      r.id,
      { campaignVersionId: version.id },
    );
    return toCaseResolution(updated!);
  }

  async updateReplacementDetails(input: {
    caseId: string;
    expectedVersion: number;
    actorUserId: string;
    actorRole: StaffRole;
    items?: ReplacementItem[];
    contact?: unknown;
    reason?: string;
  }) {
    return this.handle.transaction(async (tx) => {
      const [c] = await tx
        .select()
        .from(recallCases)
        .where(eq(recallCases.id, input.caseId))
        .for('update');
      const r = await this.lockForUpdate(tx, input.caseId);
      this.assertVersion(r.version, input.expectedVersion);
      if (
        !c ||
        c.status !== 'approved' ||
        r.workflowVersion !== 'no_return_v1' ||
        r.status !== 'approved' ||
        r.approvedType !== 'replacement' ||
        r.shipmentId
      )
        throw new ClaimValidationError('Only approved unshipped replacements can be edited.');
      let contactRevisionId = r.deliveryContactRevisionId;
      let items = r.replacementItems;
      if (input.items) {
        if (
          !input.reason?.trim() ||
          input.reason.trim().length < 10 ||
          input.reason.trim().length > 1000
        )
          throw new ClaimValidationError('Provide an approval reason of 10 to 1000 characters.');
        items = replacementItemsSchema.parse(input.items);
        if (
          !r.replacementPolicy?.replacementSku ||
          items[0]!.replacementSku !== r.replacementPolicy.replacementSku ||
          items[0]!.replacementName !== r.replacementPolicy.replacementName
        )
          throw new ClaimValidationError(
            'The replacement product must match the policy captured at submission.',
          );
        // Quantity corrections cannot replace the previously captured product line.
        items = [{ ...items[0]!, lineId: r.replacementItems?.[0]?.lineId ?? items[0]!.lineId }];
      }
      if (input.contact) {
        const contact = deliveryContactSchema.parse(input.contact);
        if (!input.reason?.trim() || input.reason.trim().length < 10)
          throw new ClaimValidationError(
            'Provide a delivery correction reason of at least 10 characters.',
          );
        const [encrypted, reason] = await Promise.all([
          this.crypto.encrypt(JSON.stringify(contact)),
          this.crypto.encrypt(input.reason.trim()),
        ]);
        const [revision] = await tx
          .insert(replacementDeliveryContactRevisions)
          .values({
            resolutionId: r.id,
            revision: r.version + 1,
            encryptedContact: encrypted.value,
            keyVersion: encrypted.keyVersion,
            encryptedReason: reason.value,
            actorUserId: input.actorUserId,
          })
          .returning();
        contactRevisionId = revision!.id;
      }
      const approvalReason = input.items ? await this.crypto.encrypt(input.reason!.trim()) : null;
      const now = new Date();
      const [updated] = await tx
        .update(caseResolutions)
        .set({
          replacementItems: items,
          deliveryContactRevisionId: contactRevisionId,
          version: r.version + 1,
          updatedAt: now,
        })
        .where(eq(caseResolutions.id, r.id))
        .returning();
      await tx.update(recallCases).set({ updatedAt: now }).where(eq(recallCases.id, c.id));
      await tx.insert(caseEvents).values({
        caseId: c.id,
        eventType: input.contact
          ? 'replacement.delivery_contact.corrected'
          : 'replacement.items.confirmed',
        actorType: 'staff',
        actorId: input.actorUserId,
        data: {
          version: r.version + 1,
          ...(items ? { items } : {}),
          ...(input.items
            ? {
                previousQuantity: r.replacementItems?.[0]?.quantity ?? null,
                quantity: items?.[0]?.quantity,
              }
            : {}),
          contactRevisionId,
          ...(approvalReason
            ? { reasonEncrypted: approvalReason.value, reasonKeyVersion: approvalReason.keyVersion }
            : {}),
        },
      });
      await this.recordAudit(
        tx,
        input.actorUserId,
        input.actorRole,
        'replacement.details.update',
        c.id,
        r.id,
        {
          fields: input.contact ? ['deliveryContact'] : ['replacementItems'],
          quantity: items?.[0]?.quantity,
          ...(input.items ? { previousQuantity: r.replacementItems?.[0]?.quantity ?? null } : {}),
        },
      );
      return toCaseResolution(updated!);
    });
  }

  async recordReplacementShipmentInTransaction(
    tx: DatabaseExecutor,
    input: {
      caseId: string;
      carrierCode: string;
      trackingNumber: string;
      shippedAt?: Date;
      expectedVersion: number;
      manifestDigest?: string;
      actorUserId: string;
      actorRole: StaffRole;
      correctionReason?: string;
      idempotencyKey?: string;
    },
  ): Promise<ShipmentWriteResult> {
    const [c] = await tx
      .select()
      .from(recallCases)
      .where(eq(recallCases.id, input.caseId))
      .for('update');
    if (!c) throw new ResourceNotFoundError('Case not found.');
    const r = await this.lockForUpdate(tx, input.caseId);
    if (r.workflowVersion !== 'no_return_v1' || r.approvedType !== 'replacement')
      throw new ClaimValidationError('This replacement is not enrolled in the new workflow.');
    const tracking = trackingNumberSchema.parse(input.trackingNumber);
    const correction = Boolean(input.correctionReason);
    const endpoint = `replacement-${correction ? 'correct' : 'ship'}:${input.actorUserId}:${c.id}`;
    const keyHash = input.idempotencyKey
      ? createHash('sha256').update(input.idempotencyKey).digest('hex')
      : null;
    const requestHash = createHash('sha256')
      .update(
        JSON.stringify({
          carrierCode: input.carrierCode,
          trackingNumber: tracking,
          shippedAt: input.shippedAt?.toISOString() ?? null,
          correctionReason: input.correctionReason ?? null,
        }),
      )
      .digest('hex');
    if (keyHash) {
      const [saved] = await tx
        .select()
        .from(idempotencyRecords)
        .where(
          and(eq(idempotencyRecords.endpoint, endpoint), eq(idempotencyRecords.keyHash, keyHash)),
        );
      if (saved) {
        if (saved.requestHash !== requestHash)
          throw new ClaimConflictError(
            'The idempotency key was already used for different shipment data.',
          );
        return saved.responseBody as unknown as ShipmentWriteResult;
      }
    }
    const shippedAt =
      input.shippedAt ??
      (r.shipmentId && r.carrierCode === input.carrierCode && r.trackingNumber === tracking
        ? r.shippedAt!
        : new Date());
    if (!Number.isFinite(shippedAt.getTime()) || shippedAt.getTime() > Date.now())
      throw new ClaimValidationError('Shipment date must not be in the future.');
    if (
      r.shipmentId &&
      r.carrierCode === input.carrierCode &&
      r.trackingNumber === tracking &&
      r.shippedAt?.getTime() === shippedAt.getTime()
    ) {
      const unchanged: ShipmentWriteResult = {
        outcome: 'unchanged',
        resolution: toCaseResolution(r),
        shipmentId: r.shipmentId,
        shipmentRevision: r.shipmentRevision,
      };
      if (keyHash)
        await tx.insert(idempotencyRecords).values({
          endpoint,
          keyHash,
          requestHash,
          statusCode: 200,
          responseBody: unchanged as unknown as Record<string, unknown>,
          caseId: c.id,
          expiresAt: new Date(Date.now() + 30 * 86400000),
        });
      return unchanged;
    }
    this.assertVersion(r.version, input.expectedVersion);
    if (correction) {
      if (
        !r.shipmentId ||
        r.status !== 'externally_completed' ||
        input.correctionReason!.trim().length < 10
      )
        throw new ClaimValidationError(
          'A shipped replacement and a correction reason are required.',
        );
    } else if (r.shipmentId)
      throw new ClaimConflictError('Shipment already recorded. Use a correction.');
    const contact = await this.readEffectiveDeliveryContact(tx, c.id);
    if (
      input.manifestDigest &&
      input.manifestDigest !== manifestDigest(r.replacementItems, r.deliveryContactRevisionId)
    )
      throw new ClaimConflictError('Replacement details changed after preview.');
    const eligibility = evaluateReplacement({
      ...r,
      caseStatus: c.status,
      contactValid: deliveryContactSchema.safeParse(contact.contact).success,
    });
    if (!correction && !eligibility.shippable)
      throw new ClaimValidationError(
        `Replacement is not ready: ${eligibility.blockers.join(', ')}.`,
      );
    const [carrier] = await tx
      .select()
      .from(shippingCarriers)
      .where(eq(shippingCarriers.code, input.carrierCode))
      .for('share');
    if (!carrier?.enabled) throw new ClaimValidationError('Choose an enabled shipping carrier.');
    // Serialize number ownership even when two different case rows are locked.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${carrier.code + ':' + tracking}, 0))`,
    );
    const [existing] = await tx
      .select({ id: caseResolutions.id })
      .from(caseResolutions)
      .where(
        and(
          eq(caseResolutions.carrierCode, carrier.code),
          eq(caseResolutions.trackingNumber, tracking),
          sql`${caseResolutions.shipmentId} is not null`,
          sql`${caseResolutions.caseId} <> ${c.id}`,
        ),
      );
    if (existing)
      throw new ClaimConflictError('This carrier and tracking number belong to another case.');
    const shipmentId = r.shipmentId ?? randomUUID();
    const shipmentRevision = r.shipmentRevision + 1;
    const now = new Date();
    if (correction) {
      const oldKey =
        r.shipmentRevision === 1
          ? `replacement-shipped:${shipmentId}:1`
          : `replacement-shipment-corrected:${shipmentId}:${r.shipmentRevision}`;
      const oldEvents = await tx
        .select()
        .from(outboxEvents)
        .where(eq(outboxEvents.deduplicationKey, oldKey))
        .for('update');
      for (const old of oldEvents) {
        if (old.status === 'pending' || old.status === 'dead_letter') {
          await tx
            .update(outboxEvents)
            .set({ status: 'cancelled', processedAt: now })
            .where(eq(outboxEvents.id, old.id));
          await tx
            .update(communications)
            .set({ status: 'cancelled', updatedAt: now })
            .where(eq(communications.messageKey, oldKey));
        }
      }
    }
    const [updated] = await tx
      .update(caseResolutions)
      .set({
        carrierCode: carrier.code,
        carrierName: carrier.name,
        trackingNumber: tracking,
        shippedAt,
        shipmentId,
        shipmentRevision,
        status: 'externally_completed',
        completedByStaffUserId: input.actorUserId,
        completedAt: r.completedAt ?? now,
        version: r.version + 1,
        updatedAt: now,
      })
      .where(eq(caseResolutions.id, r.id))
      .returning();
    await tx.update(recallCases).set({ updatedAt: now }).where(eq(recallCases.id, c.id));
    const reason = input.correctionReason
      ? await this.crypto.encrypt(input.correctionReason)
      : null;
    await tx.insert(caseEvents).values({
      caseId: c.id,
      eventType: correction ? 'replacement.shipment.corrected' : 'replacement.shipped',
      actorType: 'staff',
      actorId: input.actorUserId,
      data: {
        shipmentId,
        shipmentRevision,
        carrierCode: carrier.code,
        carrierName: carrier.name,
        trackingNumber: tracking,
        shippedAt: shippedAt.toISOString(),
        ...(correction
          ? {
              previous: {
                carrierCode: r.carrierCode,
                trackingNumber: r.trackingNumber,
                shippedAt: r.shippedAt?.toISOString(),
              },
              reasonEncrypted: reason!.value,
              reasonKeyVersion: reason!.keyVersion,
            }
          : {}),
      },
    });
    await this.recordAudit(
      tx,
      input.actorUserId,
      input.actorRole,
      correction ? 'replacement.shipment.correct' : 'replacement.shipment.write',
      c.id,
      r.id,
      { trackingNumber: tracking, quantity: r.replacementItems?.[0]?.quantity },
    );
    if (!this.emailTrigger)
      throw new DataIntegrityError('Transactional shipment notifications are not configured.');
    await this.emailTrigger.trigger(tx, {
      caseId: c.id,
      templateKey: correction ? 'replacement_shipment_corrected_v1' : 'replacement_shipped_v1',
      locale: c.locale,
      variables: {
        caseReference: c.publicReference,
        replacementItemsText: (r.replacementItems ?? [])
          .map((i) => `${i.replacementName} x ${i.quantity}`)
          .join('; '),
        carrierName: carrier.name,
        trackingNumber: tracking,
        shippedAtText: shippedAt.toISOString(),
        trackingUrl: buildCarrierTrackingUrl(carrier, tracking) ?? '',
        trackingHomepageUrl: buildCarrierHomepageUrl(carrier) ?? '',
        actionUrl: `${this.consumerWebBaseUrl}/lookup?caseReference=${encodeURIComponent(c.publicReference)}`,
        noReturnText:
          c.locale === 'es-US'
            ? 'No es necesario devolver el producto anterior.'
            : 'You do not need to return your old product.',
      },
      deduplicationKey: correction
        ? `replacement-shipment-corrected:${shipmentId}:${shipmentRevision}`
        : `replacement-shipped:${shipmentId}:1`,
      eventType: 'replacement.shipment.requested',
    });
    const result: ShipmentWriteResult = {
      outcome: 'recorded',
      resolution: toCaseResolution(updated!),
      shipmentId,
      shipmentRevision,
    };
    if (keyHash)
      await tx.insert(idempotencyRecords).values({
        endpoint,
        keyHash,
        requestHash,
        statusCode: 200,
        responseBody: result as unknown as Record<string, unknown>,
        caseId: c.id,
        expiresAt: new Date(Date.now() + 30 * 86400000),
      });
    return result;
  }

  private async lockForUpdate(
    tx: DatabaseExecutor,
    caseId: string,
  ): Promise<typeof caseResolutions.$inferSelect> {
    const [row] = await tx
      .select()
      .from(caseResolutions)
      .where(eq(caseResolutions.caseId, caseId))
      .for('update')
      .limit(1);
    if (!row) throw new ResourceNotFoundError('Case Resolution was not found.');
    return row;
  }

  private assertVersion(actual: number, expected: number): void {
    if (actual !== expected) {
      throw new ClaimConflictError(
        `Resolution version conflict: expected ${expected}, found ${actual}.`,
      );
    }
  }

  private assertStatus(
    actual: CaseResolutionStatus,
    expected: CaseResolutionStatus,
    action: string,
  ): void {
    if (actual !== expected) {
      throw new ClaimValidationError(
        `Resolution must be '${expected}' to ${action}, but is '${actual}'.`,
      );
    }
  }

  private async recordAudit(
    tx: DatabaseExecutor,
    actorUserId: string,
    actorRole: StaffRole,
    action: string,
    caseId: string,
    resolutionId: string,
    metadata: AuditMetadata,
  ): Promise<void> {
    // Resolution actions share the case-scoped audit identity (resourceType
    // 'case', resourceId = public reference) so per-case audit queries — the
    // case detail trail, /access filters — see them alongside status
    // transitions. The touched resolution stays identified in metadata.
    const [caseRow] = await tx
      .select({ reference: recallCases.publicReference })
      .from(recallCases)
      .where(eq(recallCases.id, caseId))
      .limit(1);
    if (!caseRow)
      throw new DataIntegrityError('Resolution audit could not resolve the case reference.');
    await tx.insert(adminAuditEvents).values({
      actorUserId,
      actorRole,
      action,
      resourceType: 'case',
      resourceId: caseRow.reference,
      outcome: 'success',
      metadata: { ...metadata, resolutionId },
    });
  }
}
