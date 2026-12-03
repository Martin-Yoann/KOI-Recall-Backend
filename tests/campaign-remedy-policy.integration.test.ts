import 'dotenv/config';
import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseHandle } from '../src/db/client.js';
import {
  adminAuditEvents,
  campaignRemedyOptions,
  campaignVersions,
  caseConsumers,
  caseEvents,
  caseResolutions,
  communications,
  idempotencyRecords,
  incidents,
  reportabilityReviews,
  outboxEvents,
  recallCampaigns,
  recallCases,
  shippingCarriers,
  staffUsers,
  staffAccessPolicy,
} from '../src/db/schema/index.js';
import { createApp } from '../src/app.js';
import { createPlaceholderRegistry } from '../src/composition.js';
import { loadConfig } from '../src/config/env.js';
import { ReplacementFulfillmentService } from '../src/modules/replacement-fulfillment/service.js';
import { defaultAccessPolicy, OWNER_EMAIL } from '../src/modules/staff/access-policy.js';
import { DrizzleAdminService } from '../src/modules/admin/drizzle-admin-service.js';
import { DrizzleAuditService } from '../src/modules/staff/drizzle-audit-service.js';
import { DrizzleCaseResolutionService } from '../src/modules/resolutions/drizzle-case-resolution-service.js';
import {
  readResolutionPolicy,
  readActiveRemedyCodesByVersionIds,
} from '../src/modules/resolutions/campaign-remedy-policy-reader.js';
import { deriveResolutionPolicy } from '../src/modules/resolutions/campaign-remedy-policy.js';
import { EmailTriggerService } from '../src/modules/communications/email-trigger-service.js';
import { DrizzleCommunicationQueueService } from '../src/modules/communications/queue-service.js';
import { NodeSensitiveDataCrypto } from '../src/platform/crypto/node-sensitive-data-crypto.js';
import type { StaffService, StaffPrincipal } from '../src/modules/staff/service.js';
import type { StaffRole } from '../src/modules/staff/permissions.js';
import { assertLocalIntegrationDatabase } from './helpers/db-guard.js';

const enabled = process.env.RUN_DB_INTEGRATION === 'true' && Boolean(process.env.DATABASE_URL);
assertLocalIntegrationDatabase(process.env.DATABASE_URL);
const policy = {
  workflowVersion: 'no_return_v1' as const,
  returnRequired: false as const,
  replacementSku: 'CDM-CMUL-4ML-018-CT-05',
  replacementName: 'Joint rehearsal replacement',
  quantityRule: 'approved_quantity' as const,
  defaultCarrierCode: null,
};

describe.skipIf(!enabled)(
  'campaign remedy joint acceptance (real PostgreSQL)',
  { timeout: 30000 },
  () => {
    let handle: DatabaseHandle, writer: DrizzleCaseResolutionService, admin: DrizzleAdminService;
    const crypto = new NodeSensitiveDataCrypto(
      Buffer.alloc(32, 21).toString('base64'),
      Buffer.alloc(32, 22).toString('base64'),
    );
    const campaign = randomUUID();
    const versions = {
      refund: randomUUID(),
      replacement: randomUUID(),
      empty: randomUUID(),
      unknown: randomUUID(),
      dual: randomUUID(),
    };
    const actors = { reviewer: randomUUID(), admin: randomUUID(), owner: randomUUID() };
    const cases: Array<{ id: string; ref: string }> = [];
    let exportOwner: StaffPrincipal;
    let createdPolicy = false;
    const exportAuditIds: string[] = [];
    const carrier = `joint-${randomBytes(4).toString('hex')}`;
    const slug = `joint-${randomBytes(6).toString('hex')}`;

    beforeAll(async () => {
      handle = createDatabase(process.env.DATABASE_URL!);
      writer = new DrizzleCaseResolutionService(
        handle,
        crypto,
        new EmailTriggerService(new DrizzleCommunicationQueueService()),
      );
      admin = new DrizzleAdminService({
        db: handle.db,
        crypto,
        resolutions: writer,
        consumerWebBaseUrl: 'https://example.invalid',
      });
      const [existingOwner] = await handle.db
        .select()
        .from(staffUsers)
        .where(eq(staffUsers.isOwner, true))
        .limit(1);
      const owner =
        existingOwner ??
        (
          await handle.db
            .insert(staffUsers)
            .values({
              email: OWNER_EMAIL,
              emailLookupHash: randomUUID(),
              displayName: 'Joint export Owner',
              role: 'ADMIN',
              isOwner: true,
            })
            .returning()
        )[0]!;
      exportOwner = {
        userId: owner.id,
        role: 'ADMIN',
        isOwner: true,
        email: OWNER_EMAIL,
        displayName: 'Joint export Owner',
        sessionId: randomUUID(),
      };
      const insertedPolicy = await handle.db
        .insert(staffAccessPolicy)
        .values({ id: 1, policy: defaultAccessPolicy() })
        .onConflictDoNothing()
        .returning();
      createdPolicy = insertedPolicy.length > 0;
      await handle.db.insert(staffUsers).values(
        Object.entries(actors).map(([role, id]) => ({
          id,
          email: `${id}@example.invalid`,
          emailLookupHash: id,
          displayName: `Joint ${role}`,
          role: role === 'reviewer' ? ('MANAGER' as const) : ('ADMIN' as const),
        })),
      );
      await handle.db
        .insert(recallCampaigns)
        .values({ id: campaign, slug, code: randomBytes(8).toString('hex'), isTestData: true });
      await handle.db.insert(campaignVersions).values(
        Object.values(versions).map((id, index) => ({
          id,
          campaignId: campaign,
          versionNumber: index + 1,
          status: 'published' as const,
          replacementFulfillmentPolicy: policy,
        })),
      );
      await handle.db
        .update(recallCampaigns)
        .set({ publishedVersionId: versions.replacement })
        .where(eq(recallCampaigns.id, campaign));
      await handle.db.insert(campaignRemedyOptions).values([
        {
          campaignVersionId: versions.refund,
          code: 'refund',
          displayName: 'Refund',
          active: true,
        },
        {
          campaignVersionId: versions.replacement,
          code: 'replacement',
          displayName: 'Replacement',
          active: true,
        },
        {
          campaignVersionId: versions.replacement,
          code: 'refund',
          displayName: 'Inactive refund',
          active: false,
        },
        {
          campaignVersionId: versions.unknown,
          code: 'unrecognized',
          displayName: 'Unknown',
          active: true,
        },
        ...['refund', 'replacement'].map((code) => ({
          campaignVersionId: versions.dual,
          code,
          displayName: code,
          active: true,
        })),
      ]);
      await handle.db.insert(shippingCarriers).values({
        code: carrier,
        name: 'Joint test carrier',
        enabled: true,
        officialHosts: ['example.invalid'],
        trackingUrlTemplate: null,
      });
    });

    afterAll(async () => {
      if (!handle) return;
      const ids = cases.map((c) => c.id),
        refs = cases.map((c) => c.ref);
      if (ids.length) {
        await handle.db
          .delete(reportabilityReviews)
          .where(inArray(reportabilityReviews.caseId, ids));
        await handle.db.delete(incidents).where(inArray(incidents.caseId, ids));
        await handle.db.delete(idempotencyRecords).where(inArray(idempotencyRecords.caseId, ids));
        await handle.db.delete(outboxEvents).where(inArray(outboxEvents.aggregateId, ids));
        await handle.db.delete(communications).where(inArray(communications.caseId, ids));
        await handle.db.delete(caseEvents).where(inArray(caseEvents.caseId, ids));
        await handle.db.delete(caseResolutions).where(inArray(caseResolutions.caseId, ids));
        await handle.db.delete(caseConsumers).where(inArray(caseConsumers.caseId, ids));
        await handle.db.delete(recallCases).where(inArray(recallCases.id, ids));
        await handle.db.delete(adminAuditEvents).where(inArray(adminAuditEvents.resourceId, refs));
      }
      await handle.db.delete(recallCampaigns).where(eq(recallCampaigns.id, campaign));
      await handle.db.delete(shippingCarriers).where(eq(shippingCarriers.code, carrier));
      await handle.db.delete(staffUsers).where(inArray(staffUsers.id, Object.values(actors)));
      if (exportAuditIds.length)
        await handle.db
          .delete(adminAuditEvents)
          .where(inArray(adminAuditEvents.id, exportAuditIds));
      // The protected Owner is a database-wide fixture. Keep it until the disposable
      // test database is dropped; production identity protections also apply in CI.
      if (createdPolicy)
        await handle.db.delete(staffAccessPolicy).where(eq(staffAccessPolicy.id, 1));
      await handle.close();
    });

    async function makeCase(
      version: string,
      requested: 'replacement' | 'refund' = 'replacement',
      noReturn = false,
    ) {
      const id = randomUUID(),
        ref = `KOI-${randomBytes(2).toString('hex').toUpperCase()}-${randomBytes(4).toString('hex').toUpperCase()}`;
      cases.push({ id, ref });
      await handle.db.insert(recallCases).values({
        id,
        publicReference: ref,
        campaignId: campaign,
        campaignVersionId: version,
        status: 'approved',
        locale: 'en-US',
      });
      const encrypted = await crypto.encrypt('Synthetic');
      const address = await crypto.encrypt(
        JSON.stringify({
          line1: '1 Test Road',
          city: 'Test City',
          state: 'CA',
          postalCode: '90001',
          countryCode: 'US',
        }),
      );
      await handle.db.insert(caseConsumers).values({
        caseId: id,
        keyVersion: encrypted.keyVersion,
        firstNameEncrypted: encrypted.value,
        lastNameEncrypted: encrypted.value,
        emailEncrypted: encrypted.value,
        emailLookupHash: id,
        addressLookupHash: id,
        addressEncrypted: address.value,
        countryCode: 'US',
      });
      await handle.db.insert(caseResolutions).values({
        caseId: id,
        requestedType: requested,
        workflowVersion: noReturn ? 'no_return_v1' : null,
        replacementPolicy: noReturn ? policy : null,
      });
      return { id, ref };
    }
    async function snapshot(id: string) {
      return {
        resolution: await writer.getForCase(id),
        events: await handle.db.select().from(caseEvents).where(eq(caseEvents.caseId, id)),
        mail: await handle.db.select().from(communications).where(eq(communications.caseId, id)),
        outbox: await handle.db.select().from(outboxEvents).where(eq(outboxEvents.aggregateId, id)),
      };
    }
    function principal(token: keyof typeof actors): StaffPrincipal {
      return {
        userId: actors[token],
        role: token === 'reviewer' ? 'MANAGER' : 'ADMIN',
        isOwner: token === 'owner',
        sessionId: randomUUID(),
        email: `${actors[token]}@example.invalid`,
        displayName: 'Joint reviewer',
        permissions: ['case.status.transition'],
      };
    }
    function app() {
      const base = createPlaceholderRegistry();
      const staff = {
        resolveSession: (token: string) =>
          Promise.resolve(
            token in actors
              ? { ...principal(token as keyof typeof actors), expiresAt: '2099-01-01T00:00:00Z' }
              : null,
          ),
        touchSession: () => Promise.resolve(),
      } as unknown as StaffService;
      return createApp({
        config: loadConfig({}),
        registry: {
          ...base,
          platform: { ...base.platform, crypto },
          services: { ...base.services, admin, staff, audit: new DrizzleAuditService(handle.db) },
        },
      });
    }

    it.each(['submitted', 'escalated', 'triage', 'under_review', 'need_info'] as const)(
      'R1: %s retains its primary action with matching list/detail snapshots',
      async (status) => {
        for (const version of [versions.empty, versions.unknown, versions.refund]) {
          const c = await makeCase(version);
          const pending = status !== 'need_info';
          await handle.db
            .update(recallCases)
            .set({ status, incidentFlag: pending, subtype: pending ? 'injury_hazard' : 'standard' })
            .where(eq(recallCases.id, c.id));
          if (pending) {
            const encrypted = await crypto.encrypt('Isolated R1 safety review fixture');
            const [incident] = await handle.db
              .insert(incidents)
              .values({
                caseId: c.id,
                answer: 'yes',
                eventTypes: ['injury'],
                narrativeKeyVersion: encrypted.keyVersion,
                narrativeEncrypted: encrypted.value,
                occurredDateUnknown: true,
                companyObtainedAt: new Date(),
              })
              .returning();
            await handle.db
              .insert(reportabilityReviews)
              .values({ caseId: c.id, incidentId: incident!.id, status: 'pending' });
          }
          const before = await snapshot(c.id);
          const list = await admin.listCases({ search: c.ref, limit: 10 });
          const listed = list.cases.find((item) => item.caseReference === c.ref)!.workflow!;
          expect(listed.currentStage).toBe(
            pending ? 'compliance_review' : 'awaiting_consumer_information',
          );
          expect(listed.nextAction).toBe(
            pending
              ? 'Complete the safety incident reportability review.'
              : 'Wait for and verify requested additional information.',
          );
          expect(listed.allowedActions).not.toContain('resolution:approve');
          expect(listed.blockingReasons.length).toBeGreaterThan(0);
          for (const piiLevel of ['masked', 'raw'] as const) {
            for (const reader of [
              admin,
              new DrizzleAdminService({
                db: handle.db,
                crypto,
                consumerWebBaseUrl: 'https://example.invalid',
              }),
            ]) {
              const detail = await reader.getCaseDetail({
                caseReference: c.ref,
                viewerRole: 'MANAGER',
                piiLevel,
              });
              expect(detail!.workflow).toEqual(listed);
            }
          }
          expect(await snapshot(c.id)).toEqual(before);
        }
      },
    );

    it('AC-03/04: pinned and inactive remedies agree between batch/single readers and list/detail at both PII tiers', async () => {
      const batch = await readActiveRemedyCodesByVersionIds(handle.db, [
        ...Object.values(versions),
        versions.replacement,
      ]);
      for (const [version, requested] of [
        [versions.refund, 'refund'],
        [versions.replacement, 'replacement'],
        [versions.empty, 'replacement'],
        [versions.unknown, 'replacement'],
        [versions.replacement, 'refund'],
      ] as const) {
        const c = await makeCase(version, requested);
        const single = await readResolutionPolicy(handle.db, c.id);
        expect(
          deriveResolutionPolicy({
            campaignVersionId: version,
            activeRemedyCodes: batch.get(version) ?? [],
            requestedType: requested,
            approvedType: null,
          }),
        ).toEqual(single);
        const list = await admin.listCases({ search: c.ref, limit: 10 });
        for (const piiLevel of ['masked', 'raw'] as const) {
          const detail = await admin.getCaseDetail({
            caseReference: c.ref,
            viewerRole: 'MANAGER',
            piiLevel,
          });
          expect(detail!.resolutionPolicy).toEqual(single);
          expect(detail!.workflow).toEqual(list.cases[0]!.workflow);
          const withoutWriter = new DrizzleAdminService({
            db: handle.db,
            crypto,
            consumerWebBaseUrl: 'https://example.invalid',
          });
          const readonlyDetail = await withoutWriter.getCaseDetail({
            caseReference: c.ref,
            viewerRole: 'MANAGER',
            piiLevel,
          });
          expect(readonlyDetail!.workflow).toEqual(detail!.workflow);
        }
        if (version === versions.refund) expect(single.allowedApprovalTypes).toEqual(['refund']);
        if (version === versions.replacement)
          expect(single.allowedApprovalTypes).toEqual(['replacement']);
        if (single.status === 'blocked' || single.reviewReason)
          expect(list.cases[0]!.workflow!.allowedActions).not.toContain('resolution:approve');
        if (single.reviewReason)
          expect(list.cases[0]!.workflow!.blockingReasons).toContain(
            'resolution_policy_review_required',
          );
      }
    });

    it.each(['reviewer', 'admin', 'owner'] as const)(
      'AC-02: %s cannot approve refund on either replacement workflow; no business writes or queued mail',
      async (token) => {
        for (const noReturn of [false, true]) {
          const c = await makeCase(versions.replacement, 'replacement', noReturn),
            before = await snapshot(c.id);
          const r = await app().request(`/admin/cases/${c.ref}/resolution/approve`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              type: 'refund',
              note: 'Joint rehearsal denied approval',
              expectedVersion: 1,
              refundAmountMinor: 100,
              currency: 'USD',
            }),
          });
          expect(r.status).toBe(422);
          expect(await r.json()).toMatchObject({
            type: expect.stringContaining('resolution-policy-violation') as unknown,
          });
          expect(await snapshot(c.id)).toEqual(before);
          const audits = await handle.db
            .select()
            .from(adminAuditEvents)
            .where(
              and(eq(adminAuditEvents.resourceId, c.ref), eq(adminAuditEvents.outcome, 'denied')),
            );
          expect(audits).toHaveLength(1);
          expect(audits[0]!.reasonCode).toBe('resolution_type_not_allowed');
          expect(JSON.stringify(audits)).not.toContain('Joint rehearsal denied approval');
        }
      },
    );
    it('AC-01/03: valid old refund and new replacement approvals commit one notification each', async () => {
      for (const [version, type] of [
        [versions.refund, 'refund'],
        [versions.replacement, 'replacement'],
      ] as const) {
        const c = await makeCase(version, type);
        await writer.approve({
          caseId: c.id,
          type,
          expectedVersion: 1,
          actorUserId: actors.reviewer,
          actorRole: 'MANAGER',
          note: 'Joint rehearsal valid approval',
          ...(type === 'refund' ? { refundAmountMinor: 100, currency: 'USD' } : {}),
        });
        const result = await snapshot(c.id);
        expect(result.resolution!.approvedType).toBe(type);
        expect(result.mail).toHaveLength(1);
        expect(result.outbox).toHaveLength(1);
      }
    });
    it('AC-13: old Ship and Complete endpoints cannot bypass no-return fulfillment', async () => {
      const c = await makeCase(versions.replacement, 'replacement', true);
      await writer.approve({
        caseId: c.id,
        type: 'replacement',
        expectedVersion: 1,
        actorUserId: actors.owner,
        actorRole: 'ADMIN',
        note: 'Joint no-return valid approval',
      });
      const before = await snapshot(c.id);
      for (const [path, body] of [
        ['complete', { note: 'Cannot bypass shipment gate', expectedVersion: 2 }],
        ['shipment', { trackingNumber: 'JOINTOLD123', expectedVersion: 2 }],
      ] as const) {
        const r = await app().request(`/admin/cases/${c.ref}/resolution/${path}`, {
          method: 'POST',
          headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(r.status).toBe(422);
        expect(await snapshot(c.id)).toEqual(before);
      }
    });
    it('AC-10/15: stale version stays 409 and cancellation preserves the recorded request and version binding', async () => {
      const c = await makeCase(versions.replacement, 'refund');
      await expect(
        writer.approve({
          caseId: c.id,
          type: 'refund',
          expectedVersion: 99,
          actorUserId: actors.owner,
          actorRole: 'ADMIN',
          note: 'Joint stale approval',
          refundAmountMinor: 100,
          currency: 'USD',
        }),
      ).rejects.toMatchObject({ status: 409 });
      const result = await writer.cancel({
        caseId: c.id,
        expectedVersion: 1,
        actorUserId: actors.owner,
        actorRole: 'ADMIN',
        actorIsAdministrator: true,
        note: 'Business withdrawal explicitly recorded',
      });
      expect(result).toMatchObject({
        status: 'cancelled',
        requestedType: 'refund',
        approvedType: null,
      });
      const [row] = await handle.db.select().from(recallCases).where(eq(recallCases.id, c.id));
      expect(row!.campaignVersionId).toBe(versions.replacement);
      expect((await snapshot(c.id)).outbox).toHaveLength(0);
    });
    it('AC-11/14: verified cross-version legacy enrollment ships and replays despite its old refund-only version', async () => {
      const c = await makeCase(versions.refund);
      await handle.db
        .update(caseResolutions)
        .set({
          status: 'approved',
          approvedType: 'replacement',
          approvedByStaffUserId: actors.owner,
          approvedAt: new Date(),
        })
        .where(eq(caseResolutions.caseId, c.id));
      await handle.transaction((tx) =>
        writer.adoptVerifiedLegacy(tx, {
          caseId: c.id,
          policyVersionId: versions.replacement,
          expectedVersion: 1,
          reason: 'Verified unshipped historical commitment',
          actorUserId: actors.owner,
          actorRole: 'ADMIN',
        }),
      );
      expect((await snapshot(c.id)).mail).toHaveLength(0);
      await writer.updateReplacementDetails({
        caseId: c.id,
        expectedVersion: 2,
        items: [
          {
            lineId: randomUUID(),
            replacementSku: policy.replacementSku,
            replacementName: policy.replacementName,
            quantity: 1,
          },
        ],
        reason: 'Reviewer confirmed the historical quantity',
        actorUserId: actors.owner,
        actorRole: 'ADMIN',
      });
      const fulfillment = new ReplacementFulfillmentService(handle, crypto, writer);
      const beforeExport = await snapshot(c.id);
      const auditBefore = new Set(
        (
          await handle.db
            .select({ id: adminAuditEvents.id })
            .from(adminAuditEvents)
            .where(eq(adminAuditEvents.actorUserId, exportOwner.userId))
        ).map((a) => a.id),
      );
      try {
        const csv = await fulfillment.export({}, [c.ref], exportOwner);
        expect(csv).toContain(policy.replacementSku);
        expect(csv).toContain(c.ref);
        expect(await snapshot(c.id)).toEqual(beforeExport);
      } finally {
        const auditAfter = await handle.db
          .select({ id: adminAuditEvents.id })
          .from(adminAuditEvents)
          .where(eq(adminAuditEvents.actorUserId, exportOwner.userId));
        exportAuditIds.push(...auditAfter.filter((a) => !auditBefore.has(a.id)).map((a) => a.id));
      }
      const input = {
        caseId: c.id,
        expectedVersion: 3,
        carrierCode: carrier,
        trackingNumber: 'JOINT123456',
        actorUserId: actors.owner,
        actorRole: 'ADMIN' as StaffRole,
        idempotencyKey: 'joint-shipment',
      };
      const first = await handle.transaction((tx) =>
        writer.recordReplacementShipmentInTransaction(tx, input),
      );
      expect(first.outcome).toBe('recorded');
      const after = await snapshot(c.id);
      expect(
        (
          await handle.transaction((tx) =>
            writer.recordReplacementShipmentInTransaction(tx, {
              ...input,
              idempotencyKey: 'joint-replay',
            }),
          )
        ).outcome,
      ).toBe('unchanged');
      expect(await snapshot(c.id)).toEqual(after);
      expect(after.mail).toHaveLength(1);
      expect((await readResolutionPolicy(handle.db, c.id)).reviewReason).toBe(
        'approved_type_mismatch',
      );
    });
  },
);
