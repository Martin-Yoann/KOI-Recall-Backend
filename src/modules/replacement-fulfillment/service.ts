import { selectReplacementWindow, readReplacementRows } from './pagination.js';
import type { AuditService } from '../staff/audit-service.js';
import { DrizzleAuditService } from '../staff/drizzle-audit-service.js';
import { consoleSafeLogger } from '../../platform/observability/logger.js';
import { prepareReplacementDraft } from '../campaigns/replacement-draft.js';
import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { DatabaseExecutor, DatabaseHandle } from '../../db/client.js';
import {
  adminAuditEvents,
  campaignVersions,
  caseResolutions,
  recallCases,
  recallCampaigns,
  shippingCarriers,
  staffUsers,
  staffAccessPolicy,
  replacementShipmentImports,
  replacementShipmentImportRows,
  communications,
  outboxEvents,
  templateVersions,
} from '../../db/schema/index.js';
import type { SensitiveDataCryptoPort } from '../../platform/crypto/port.js';
import {
  ClaimConflictError,
  ClaimValidationError,
  ReplacementAccessDeniedError,
  ResourceNotFoundError,
  DataIntegrityError,
} from '../../shared/errors.js';
import type { StaffPrincipal } from '../staff/service.js';
import type { Permission } from '../staff/permissions.js';
import { effectivePermissions, readAccessPolicy } from '../staff/access-policy.js';
import { DrizzleCaseResolutionService } from '../resolutions/drizzle-case-resolution-service.js';
import {
  deliveryContactSchema,
  carrierSchema,
  replacementPolicySchema,
  shipmentInputSchema,
} from '../../contracts/replacement-fulfillment.js';
import { buildCarrierTrackingUrl, buildCarrierHomepageUrl } from './tracking-link.js';
import { evaluateReplacement, manifestDigest } from './policy.js';
import { csvDocument, parseShipmentCsv } from './import-parser.js';
import type { ReplacementItem, NormalizedShipmentRow } from './types.js';
export interface ReplacementFilter {
  campaignId?: string | undefined;
  caseReference?: string | undefined;
  trackingNumber?: string | undefined;
  approvedFrom?: string | undefined;
  approvedTo?: string | undefined;
  stage?: string | undefined;
  page?: number | undefined;
}
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export class ReplacementFulfillmentService {
  constructor(
    private handle: DatabaseHandle,
    private crypto: SensitiveDataCryptoPort,
    private resolutions: DrizzleCaseResolutionService,
    private readonly denialAudit: AuditService | null = new DrizzleAuditService(handle.db),
  ) {}
  async assertActor(
    tx: DatabaseExecutor,
    p: Pick<StaffPrincipal, 'userId'>,
    permissions: Permission[],
    forbiddenOnDenial = false,
  ) {
    const [user] = await tx
      .select()
      .from(staffUsers)
      .where(eq(staffUsers.id, p.userId))
      .for('share');
    const [policy] = await tx
      .select()
      .from(staffAccessPolicy)
      .where(eq(staffAccessPolicy.id, 1))
      .for('share');
    if ((!user || user.status !== 'active' || !policy) && forbiddenOnDenial)
      throw new ReplacementAccessDeniedError(
        'Staff access is no longer active.',
        !user || user.status !== 'active' ? 'account_inactive' : 'access_policy_unavailable',
        permissions[0],
      );
    if (!user || user.status !== 'active' || !policy)
      throw new ClaimValidationError('Staff access is no longer active.');
    const grants = effectivePermissions(
      readAccessPolicy(policy.policy),
      user.role,
      user.isOwner,
      user.accessRoleIds,
    );
    if (permissions.some((permission) => !grants.includes(permission)) && forbiddenOnDenial)
      throw new ReplacementAccessDeniedError(
        'Required replacement permissions were revoked.',
        'permissions_revoked',
        permissions.find((permission) => !grants.includes(permission)),
      );
    if (permissions.some((permission) => !grants.includes(permission)))
      throw new ClaimValidationError('Required replacement permissions were revoked.');
    return { userId: user.id, role: user.role, isOwner: user.isOwner };
  }
  async caseId(tx: DatabaseExecutor, reference: string) {
    const [c] = await tx
      .select({ id: recallCases.id })
      .from(recallCases)
      .where(eq(recallCases.publicReference, reference));
    if (!c) throw new ResourceNotFoundError('Case not found.');
    return c.id;
  }
  async state(tx: DatabaseExecutor, id: string) {
    const [row] = await tx
      .select({ c: recallCases, r: caseResolutions })
      .from(recallCases)
      .innerJoin(caseResolutions, eq(caseResolutions.caseId, recallCases.id))
      .where(eq(recallCases.id, id));
    if (!row) throw new ResourceNotFoundError('Replacement not found.');
    const contact = await this.resolutions.readEffectiveDeliveryContact(tx, id);
    const evaluation = evaluateReplacement({
      ...row.r,
      caseStatus: row.c.status,
      contactValid: deliveryContactSchema.safeParse(contact.contact).success,
    });
    const [campaign] = await tx
      .select({ slug: recallCampaigns.slug })
      .from(recallCampaigns)
      .where(eq(recallCampaigns.id, row.c.campaignId));
    return { ...row, campaignSlug: campaign?.slug ?? '', contact, ...evaluation };
  }
  private async matching(tx: DatabaseExecutor, f: ReplacementFilter, refs?: string[]) {
    const window = await selectReplacementWindow(
      tx,
      this.crypto,
      f,
      { offset: 0, limit: 1001, countAll: false },
      refs,
    );
    if (window.total > 1000)
      throw new ClaimValidationError('Narrow the export to at most 1000 cases.');
    return readReplacementRows(tx, this.crypto, window.ids);
  }
  async list(f: ReplacementFilter) {
    return this.handle.transaction(async (tx) => {
      await tx.execute(sql`set transaction isolation level repeatable read read only`);
      const page = Math.max(1, f.page ?? 1);
      const { ids, total } = await selectReplacementWindow(tx, this.crypto, f, {
        offset: (page - 1) * 25,
        limit: 25,
        countAll: true,
      });
      const currentRows = await readReplacementRows(tx, this.crypto, ids);
      const notices = currentRows.length
        ? await tx
            .select({ caseId: communications.caseId, status: communications.status })
            .from(communications)
            .where(
              and(
                inArray(
                  communications.caseId,
                  currentRows.map((s) => s.c.id),
                ),
                sql`${communications.messageKey} like 'replacement-%'`,
              ),
            )
            .orderBy(desc(communications.createdAt))
        : [];
      return {
        total,
        page,
        pageSize: 25,
        items: currentRows.map((s) => ({
          notificationStatus: notices.find((n) => n.caseId === s.c.id)?.status ?? null,
          caseReference: s.c.publicReference,
          campaignId: s.c.campaignId,
          campaignSlug: s.campaignSlug,
          caseStatus: s.c.status,
          stage: s.stage,
          blockers: s.blockers,
          version: s.r.version,
          workflowVersion: s.r.workflowVersion,
          replacementPolicy: s.r.replacementPolicy,
          replacementItems: s.r.replacementItems,
          approvedAt: s.r.approvedAt,
          carrierCode: s.r.carrierCode,
          carrierName: s.r.carrierName,
          trackingNumber: s.r.trackingNumber,
          shippedAt: s.r.shippedAt,
          shipmentId: s.r.shipmentId,
          shipmentRevision: s.r.shipmentRevision,
        })),
      };
    });
  }
  async detail(ref: string, p: StaffPrincipal) {
    return this.handle.transaction(async (tx) => {
      await this.assertActor(tx, p, ['case.detail.read_pii_raw']);
      const s = await this.state(tx, await this.caseId(tx, ref));
      await this.audit(tx, p, 'replacement.contact.read', ref, {});
      const notifications = await tx
        .select({
          id: communications.id,
          status: communications.status,
          messageKey: communications.messageKey,
          updatedAt: communications.updatedAt,
        })
        .from(communications)
        .where(
          and(
            eq(communications.caseId, s.c.id),
            sql`${communications.messageKey} like 'replacement-%'`,
          ),
        )
        .orderBy(desc(communications.createdAt));
      return {
        resolution: {
          id: s.r.id,
          version: s.r.version,
          workflowVersion: s.r.workflowVersion,
          replacementItems: s.r.replacementItems,
          carrierCode: s.r.carrierCode,
          carrierName: s.r.carrierName,
          trackingNumber: s.r.trackingNumber,
          shippedAt: s.r.shippedAt,
          shipmentId: s.r.shipmentId,
          shipmentRevision: s.r.shipmentRevision,
        },
        contact: s.contact.contact,
        stage: s.stage,
        blockers: s.blockers,
        notifications,
      };
    });
  }
  async enrollLegacy(
    ref: string,
    input: { policyVersionId: string; expectedVersion: number; reason: string },
    p: StaffPrincipal,
  ) {
    return this.handle.transaction(async (tx) => {
      const actor = await this.assertActor(tx, p, [
        'replacement.shipment.write',
        'case.detail.read_pii_raw',
      ]);
      if (!actor.isOwner)
        throw new ClaimValidationError('Only the Owner may enroll a verified legacy case.');
      return this.resolutions.adoptVerifiedLegacy(tx, {
        ...input,
        caseId: await this.caseId(tx, ref),
        actorUserId: actor.userId,
        actorRole: actor.role,
      });
    });
  }
  async update(
    ref: string,
    input: {
      expectedVersion: number;
      items?: ReplacementItem[];
      contact?: unknown;
      reason?: string;
    },
    p: StaffPrincipal,
    context?: { requestId?: string },
  ) {
    // The resolution writer uses this same transaction, including permission and case locks.
    try {
      return await this.handle.transaction(async (tx) => {
        const actor = await this.assertActor(
          tx,
          p,
          [
            ...(input.items ? ['case.status.transition' as const] : []),
            ...(input.contact
              ? ['replacement.shipment.write' as const, 'case.detail.read_pii_raw' as const]
              : []),
          ],
          true,
        );
        if (Boolean(input.items) === Boolean(input.contact))
          throw new ClaimValidationError('Update either approved quantity or delivery contact.');
        const service = new DrizzleCaseResolutionService(
          { ...this.handle, db: tx as never, transaction: async (work) => work(tx) },
          this.crypto,
        );
        return service.updateReplacementDetails({
          ...input,
          caseId: await this.caseId(tx, ref),
          actorUserId: actor.userId,
          actorRole: actor.role,
        });
      });
    } catch (error) {
      if (error instanceof ReplacementAccessDeniedError) {
        // Awaiting the transaction above guarantees rollback and lock release first.
        // This adapter is rooted at the independent database, never the nested writer tx.
        try {
          if (!this.denialAudit) throw new Error('audit_unavailable', { cause: error });
          await this.denialAudit.record({
            actorUserId: p.userId,
            actorRole: p.role,
            action:
              error.permission ??
              (input.items ? 'case.status.transition' : 'replacement.shipment.write'),
            resourceType: 'case',
            resourceId: ref,
            outcome: 'denied',
            reasonCode: error.reasonCode,
          });
        } catch {
          consoleSafeLogger.error('Replacement denial audit failed', {
            ...(context?.requestId ? { requestId: context.requestId } : {}),
            errorCode: 'audit_write_failed',
          });
          throw new DataIntegrityError(
            'The denied operation could not be recorded in the audit log.',
          );
        }
      }
      throw error;
    }
  }
  async ship(
    ref: string,
    input: z.infer<typeof shipmentInputSchema>,
    p: StaffPrincipal,
    key: string,
    correctionReason?: string,
  ) {
    if (!key || key.length > 160)
      throw new ClaimValidationError('A unique Idempotency-Key is required.');
    return this.handle.transaction(async (tx) => {
      await this.assertActor(tx, p, [
        correctionReason ? 'replacement.shipment.correct' : 'replacement.shipment.write',
      ]);
      return this.resolutions.recordReplacementShipmentInTransaction(tx, {
        caseId: await this.caseId(tx, ref),
        carrierCode: input.carrierCode,
        trackingNumber: input.trackingNumber,
        expectedVersion: input.expectedVersion,
        ...(input.shippedAt ? { shippedAt: new Date(input.shippedAt) } : {}),
        actorUserId: p.userId,
        actorRole: p.role,
        idempotencyKey: key,
        ...(correctionReason ? { correctionReason } : {}),
      });
    });
  }
  async export(
    f: ReplacementFilter,
    refs: string[] | undefined,
    p: StaffPrincipal,
    template = false,
  ) {
    if (refs && (!refs.length || refs.length > 1000 || new Set(refs).size !== refs.length))
      throw new ClaimValidationError('Select 1 to 1000 unique cases.');
    return this.handle.transaction(async (tx) => {
      await this.assertActor(tx, p, ['replacement.export', 'case.detail.read_pii_raw']);
      const all = await this.matching(tx, { ...f, stage: 'pending' }, refs);
      const valid = all.filter((s) => s.exportable);
      if (valid.length > 1000)
        throw new ClaimValidationError('Narrow the export to at most 1000 cases.');
      if (refs && (all.length !== refs.length || valid.length !== refs.length)) {
        const validReferences = new Set(valid.map((s) => s.c.publicReference));
        throw new ClaimValidationError(
          `Selected cases are not exportable: ${refs.filter((ref) => !validReferences.has(ref)).join(', ')}. Refresh the queue and review missing information.`,
        );
      }
      const rows = template
        ? [
            ['case_reference', 'carrier_code', 'tracking_number', 'shipped_at'],
            ...valid.map((s) => [
              s.c.publicReference,
              s.r.replacementPolicy?.defaultCarrierCode ?? '',
              '',
              '',
            ]),
          ]
        : [
            [
              'case_reference',
              'line_id',
              'replacement_sku',
              'replacement_name',
              'quantity',
              'first_name',
              'last_name',
              'phone',
              'address_line_1',
              'address_line_2',
              'city',
              'state',
              'postal_code',
              'country_code',
            ],
            ...valid.map((s) => {
              const contact = deliveryContactSchema.parse(s.contact.contact);
              const item = s.r.replacementItems![0]!;
              return [
                s.c.publicReference,
                item.lineId,
                item.replacementSku,
                item.replacementName,
                item.quantity,
                contact.firstName,
                contact.lastName,
                contact.phone ?? '',
                contact.address.line1,
                contact.address.line2 ?? '',
                contact.address.city,
                contact.address.state,
                contact.address.postalCode,
                contact.address.countryCode,
              ];
            }),
          ];
      await this.audit(
        tx,
        p,
        template ? 'replacement.template.download' : 'replacement.export',
        'replacement',
        { rowCount: valid.length },
      );
      return csvDocument(rows);
    });
  }
  async retryNotification(ref: string, p: StaffPrincipal) {
    return this.handle.transaction(async (tx) => {
      await this.assertActor(tx, p, ['replacement.shipment.write']);
      const caseId = await this.caseId(tx, ref);
      await tx.select().from(recallCases).where(eq(recallCases.id, caseId)).for('update');
      const [r] = await tx
        .select()
        .from(caseResolutions)
        .where(eq(caseResolutions.caseId, caseId))
        .for('update');
      if (!r?.shipmentId) throw new ClaimValidationError('No replacement shipment exists.');
      const key =
        r.shipmentRevision === 1
          ? `replacement-shipped:${r.shipmentId}:1`
          : `replacement-shipment-corrected:${r.shipmentId}:${r.shipmentRevision}`;
      const [event] = await tx
        .select()
        .from(outboxEvents)
        .where(eq(outboxEvents.deduplicationKey, key))
        .for('update');
      const [comm] = await tx
        .select()
        .from(communications)
        .where(eq(communications.messageKey, key))
        .for('update');
      if (!event || !comm) throw new ResourceNotFoundError('Shipment notification not found.');
      if (
        ['pending', 'dead_letter', 'failed'].includes(event.status) &&
        ['queued', 'failed'].includes(comm.status)
      ) {
        await tx
          .update(outboxEvents)
          .set({
            status: 'pending',
            attempts: 0,
            availableAt: new Date(),
            lockedAt: null,
            lastErrorCode: null,
          })
          .where(eq(outboxEvents.id, event.id));
        await tx
          .update(communications)
          .set({ status: 'queued', providerErrorCode: null, updatedAt: new Date() })
          .where(eq(communications.id, comm.id));
        await this.audit(tx, p, 'replacement.notification.retry', ref, {});
        return { communicationId: comm.id, status: 'queued' };
      }
      return { communicationId: comm.id, status: comm.status };
    });
  }
  async carriers() {
    return this.handle.db.select().from(shippingCarriers).orderBy(shippingCarriers.name);
  }
  async saveCarrier(input: z.infer<typeof carrierSchema>, p: StaffPrincipal) {
    const carrier = carrierSchema.parse(input);
    if (carrier.trackingUrlTemplate && !buildCarrierTrackingUrl(carrier, '001Test'))
      throw new ClaimValidationError(
        'Tracking template must use one trackingNumber placeholder and an official HTTPS host.',
      );
    if (carrier.trackingHomepageUrl && !buildCarrierHomepageUrl(carrier))
      throw new ClaimValidationError('Use an official HTTPS homepage.');
    return this.handle.transaction(async (tx) => {
      const actor = await this.assertActor(tx, p, []);
      if (!actor.isOwner) throw new ClaimValidationError('Only the Owner can maintain carriers.');
      await tx
        .insert(shippingCarriers)
        .values(carrier)
        .onConflictDoUpdate({
          target: shippingCarriers.code,
          set: { ...carrier, updatedAt: new Date() },
        });
      await this.audit(tx, p, 'replacement.carrier.update', carrier.code, {});
      return carrier;
    });
  }
  async prepareDraft(slug: string, p: StaffPrincipal) {
    return this.handle.transaction(async (tx) => {
      await this.assertActor(tx, p, ['campaign.publish']);
      const result = await prepareReplacementDraft(tx, slug);
      if (result.created) await this.audit(tx, p, 'replacement.policy.draft', result.versionId, {});
      return result;
    });
  }
  async campaignPolicy(slug: string) {
    return this.handle.db
      .select({
        id: campaignVersions.id,
        versionNumber: campaignVersions.versionNumber,
        status: campaignVersions.status,
        policy: campaignVersions.replacementFulfillmentPolicy,
      })
      .from(campaignVersions)
      .innerJoin(recallCampaigns, eq(recallCampaigns.id, campaignVersions.campaignId))
      .where(eq(recallCampaigns.slug, slug))
      .orderBy(desc(campaignVersions.versionNumber));
  }
  async savePolicy(slug: string, versionId: string, input: unknown, p: StaffPrincipal) {
    const policy = replacementPolicySchema.parse(input);
    return this.handle.transaction(async (tx) => {
      await this.assertActor(tx, p, ['campaign.publish']);
      const [v] = await tx
        .select({ v: campaignVersions })
        .from(campaignVersions)
        .innerJoin(recallCampaigns, eq(recallCampaigns.id, campaignVersions.campaignId))
        .where(and(eq(recallCampaigns.slug, slug), eq(campaignVersions.id, versionId)))
        .for('update', { of: campaignVersions });
      if (!v || v.v.status !== 'draft')
        throw new ClaimValidationError('Only a draft campaign version can be configured.');
      if (policy.defaultCarrierCode) {
        const [carrier] = await tx
          .select()
          .from(shippingCarriers)
          .where(eq(shippingCarriers.code, policy.defaultCarrierCode));
        if (!carrier?.enabled) throw new ClaimValidationError('Choose an enabled default carrier.');
      }
      for (const key of ['replacement_shipped_v1', 'replacement_shipment_corrected_v1']) {
        const [t] = await tx
          .select({ id: templateVersions.id })
          .from(templateVersions)
          .where(and(eq(templateVersions.templateKey, key), eq(templateVersions.locale, 'en-US')));
        if (!t)
          throw new ClaimValidationError(
            'Install replacement email templates before enabling the policy.',
          );
      }
      await tx
        .update(campaignVersions)
        .set({ replacementFulfillmentPolicy: policy, updatedAt: new Date() })
        .where(eq(campaignVersions.id, versionId));
      await this.audit(tx, p, 'replacement.policy.update', versionId, {});
      return policy;
    });
  }
  async preview(csv: string, p: StaffPrincipal) {
    const rows = parseShipmentCsv(csv);
    return this.handle.transaction(async (tx) => {
      await this.assertActor(tx, p, ['replacement.shipment.write']);
      const [job] = await tx
        .insert(replacementShipmentImports)
        .values({
          fileHash: digest(csv),
          actorUserId: p.userId,
          expiresAt: new Date(Date.now() + 30 * 60000),
        })
        .returning();
      const results = [];
      for (let index = 0; index < rows.length; index++) {
        const raw = rows[index]!;
        let normalized: NormalizedShipmentRow | undefined;
        let code: string | null = null;
        try {
          const s = await this.state(tx, await this.caseId(tx, raw.case_reference));
          const carrierCode = raw.carrier_code || s.r.replacementPolicy?.defaultCarrierCode || '';
          const shippedAt =
            raw.shipped_at ||
            (s.r.shipmentId &&
            s.r.carrierCode === carrierCode &&
            s.r.trackingNumber === raw.tracking_number
              ? s.r.shippedAt!.toISOString()
              : new Date().toISOString());
          const parsed = shipmentInputSchema.parse({
            carrierCode,
            trackingNumber: raw.tracking_number,
            shippedAt,
            expectedVersion: s.r.version,
          });
          if (new Date(shippedAt).getTime() > Date.now()) throw new Error('future');
          const [carrier] = await tx
            .select()
            .from(shippingCarriers)
            .where(eq(shippingCarriers.code, carrierCode));
          const same =
            s.r.shipmentId &&
            s.r.carrierCode === carrierCode &&
            s.r.trackingNumber === parsed.trackingNumber &&
            s.r.shippedAt!.getTime() === new Date(shippedAt).getTime();
          if (!same && !carrier?.enabled) throw new Error('carrier');
          if (!same && !s.shippable) throw new Error('not_ready');
          normalized = {
            rowNumber: index + 1,
            caseReference: raw.case_reference,
            carrierCode,
            trackingNumber: parsed.trackingNumber,
            shippedAt,
            shippedAtProvided: Boolean(raw.shipped_at),
            expectedVersion: s.r.version,
            manifestDigest: manifestDigest(s.r.replacementItems, s.r.deliveryContactRevisionId),
          };
        } catch (error) {
          if (error instanceof z.ZodError)
            code = `invalid_${String(error.issues[0]?.path[0] ?? 'input')}`;
          else if (error instanceof ResourceNotFoundError) code = 'case_not_found';
          else if (error instanceof Error && error.message === 'carrier')
            code = 'carrier_disabled_or_missing';
          else if (error instanceof Error && error.message === 'future')
            code = 'shipment_time_in_future';
          else if (error instanceof Error && error.message === 'not_ready') code = 'case_not_ready';
          else code = 'invalid_or_not_ready';
        }
        const encrypted = await this.crypto.encrypt(JSON.stringify(normalized ?? raw));
        await tx.insert(replacementShipmentImportRows).values({
          importId: job!.id,
          rowNumber: index + 1,
          encryptedInput: encrypted.value,
          keyVersion: encrypted.keyVersion,
          expectedVersion: normalized?.expectedVersion,
          manifestDigest: normalized?.manifestDigest,
          outcome: code ? 'validation_error' : null,
          errorCode: code,
        });
        results.push({
          rowNumber: index + 1,
          caseReference: raw.case_reference,
          valid: !code,
          errorCode: code,
        });
      }
      await this.audit(tx, p, 'replacement.import.preview', job!.id, { rowCount: rows.length });
      return { id: job!.id, expiresAt: job!.expiresAt, rows: results };
    });
  }
  async commit(id: string, p: StaffPrincipal, key: string) {
    if (!key || key.length > 160) throw new ClaimValidationError('Idempotency-Key required.');
    return this.handle.transaction(async (tx) => {
      await this.assertActor(tx, p, ['replacement.shipment.write']);
      const [job] = await tx
        .select()
        .from(replacementShipmentImports)
        .where(eq(replacementShipmentImports.id, id))
        .for('update');
      if (!job || job.actorUserId !== p.userId)
        throw new ResourceNotFoundError('Import not found.');
      if (job.status !== 'preview') {
        if (job.idempotencyKeyHash !== digest(key))
          throw new ClaimConflictError('Import already committed with another key.');
        return { id, status: job.status };
      }
      if (job.expiresAt.getTime() <= Date.now())
        throw new ClaimValidationError('Preview expired. Upload the file again.');
      await tx
        .update(replacementShipmentImports)
        .set({ status: 'queued', committedAt: new Date(), idempotencyKeyHash: digest(key) })
        .where(eq(replacementShipmentImports.id, id));
      await this.audit(tx, p, 'replacement.import.commit', id, {});
      return { id, status: 'queued' };
    });
  }
  async progress(id: string, p: StaffPrincipal, download = false) {
    const [job] = await this.handle.db
      .select()
      .from(replacementShipmentImports)
      .where(eq(replacementShipmentImports.id, id));
    if (!job || (job.actorUserId !== p.userId && !p.isOwner))
      throw new ResourceNotFoundError('Import not found.');
    const rows = await this.handle.db
      .select()
      .from(replacementShipmentImportRows)
      .where(eq(replacementShipmentImportRows.importId, id))
      .orderBy(replacementShipmentImportRows.rowNumber);
    if (download) {
      const data = [['row_number', 'case_reference', 'outcome', 'error_code']];
      for (const row of rows) {
        const input = JSON.parse(
          await this.crypto.decrypt({ value: row.encryptedInput, keyVersion: row.keyVersion }),
        ) as { caseReference?: string; case_reference?: string };
        data.push([
          String(row.rowNumber),
          input.caseReference ?? input.case_reference ?? '',
          row.outcome ?? 'pending',
          row.errorCode ?? '',
        ]);
      }
      return csvDocument(data);
    }
    return {
      id,
      status: job.status,
      total: rows.length,
      completed: rows.filter((r) => r.outcome).length,
      rows: rows.map((r) => ({
        rowNumber: r.rowNumber,
        outcome: r.outcome ?? 'pending',
        errorCode: r.errorCode,
      })),
    };
  }
  async runBatch() {
    const start = Date.now();
    let claimed = 0,
      recorded = 0,
      unchanged = 0,
      failed = 0;
    while (claimed < 50 && Date.now() - start < 20000) {
      const lease = await this.handle.transaction(async (tx) => {
        const [row] = await tx
          .select({
            row: replacementShipmentImportRows,
            actorUserId: replacementShipmentImports.actorUserId,
          })
          .from(replacementShipmentImportRows)
          .innerJoin(
            replacementShipmentImports,
            eq(replacementShipmentImports.id, replacementShipmentImportRows.importId),
          )
          .where(
            and(
              inArray(replacementShipmentImports.status, ['queued', 'processing']),
              isNull(replacementShipmentImportRows.outcome),
              or(
                isNull(replacementShipmentImportRows.leaseUntil),
                lte(replacementShipmentImportRows.leaseUntil, new Date()),
              ),
            ),
          )
          .for('update', { of: replacementShipmentImportRows, skipLocked: true })
          .limit(1);
        if (!row) return null;
        const token = randomUUID();
        await tx
          .update(replacementShipmentImportRows)
          .set({
            leaseToken: token,
            leaseUntil: new Date(Date.now() + 120000),
            attempts: sql`${replacementShipmentImportRows.attempts}+1`,
          })
          .where(eq(replacementShipmentImportRows.id, row.row.id));
        await tx
          .update(replacementShipmentImports)
          .set({ status: 'processing' })
          .where(eq(replacementShipmentImports.id, row.row.importId));
        return { ...row, token };
      });
      if (!lease) break;
      claimed++;
      try {
        const outcome = await this.handle.transaction(async (tx) => {
          const [row] = await tx
            .select()
            .from(replacementShipmentImportRows)
            .where(
              and(
                eq(replacementShipmentImportRows.id, lease.row.id),
                eq(replacementShipmentImportRows.leaseToken, lease.token),
                gt(replacementShipmentImportRows.leaseUntil, new Date()),
                isNull(replacementShipmentImportRows.outcome),
              ),
            )
            .for('update');
          if (!row) return 'lost';
          const actor = await this.assertActor(tx, { userId: lease.actorUserId }, [
            'replacement.shipment.write',
          ]);
          const input = JSON.parse(
            await this.crypto.decrypt({ value: row.encryptedInput, keyVersion: row.keyVersion }),
          ) as NormalizedShipmentRow;
          const { shippedAt, shippedAtProvided, ...shipmentInput } = input;
          const result = await this.resolutions.recordReplacementShipmentInTransaction(tx, {
            ...shipmentInput,
            caseId: await this.caseId(tx, input.caseReference),
            // Only an explicit false means the CSV omitted its date. Keep older
            // rows without the marker conservative; do not invent their intent.
            // The writer chooses/reuses an omitted date under the case lock.
            ...(shippedAtProvided === false ? {} : { shippedAt: new Date(shippedAt) }),
            actorUserId: actor.userId,
            actorRole: actor.role,
          });
          await tx
            .update(replacementShipmentImportRows)
            .set({
              outcome: result.outcome,
              completedAt: new Date(),
              leaseUntil: null,
              leaseToken: null,
            })
            .where(eq(replacementShipmentImportRows.id, row.id));
          return result.outcome;
        });
        if (outcome === 'recorded') recorded++;
        if (outcome === 'unchanged') unchanged++;
      } catch (error) {
        failed++;
        await this.handle.db
          .update(replacementShipmentImportRows)
          .set({
            outcome: error instanceof ClaimConflictError ? 'conflict' : 'failed',
            errorCode: error instanceof ClaimConflictError ? 'conflict' : 'execution_rejected',
            completedAt: new Date(),
            leaseUntil: null,
          })
          .where(
            and(
              eq(replacementShipmentImportRows.id, lease.row.id),
              eq(replacementShipmentImportRows.leaseToken, lease.token),
              isNull(replacementShipmentImportRows.outcome),
            ),
          );
      }
    }
    await this.handle.db.execute(
      sql`update replacement_shipment_imports i set status='completed' where i.status in ('queued','processing') and not exists (select 1 from replacement_shipment_import_rows r where r.import_id=i.id and r.outcome is null)`,
    );
    return { claimed, recorded, unchanged, failed };
  }
  private async audit(
    tx: DatabaseExecutor,
    p: Pick<StaffPrincipal, 'userId' | 'role'>,
    action: string,
    resourceId: string,
    metadata: Record<string, unknown>,
  ) {
    await tx.insert(adminAuditEvents).values({
      actorUserId: p.userId,
      actorRole: p.role,
      action,
      resourceType: 'replacement',
      resourceId,
      outcome: 'success',
      metadata,
    });
  }
}
