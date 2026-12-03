import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseHandle } from '../src/db/client.js';
import {
  caseResolutions,
  recallCases,
  shippingCarriers,
  staffUsers,
  staffAccessPolicy,
  replacementDeliveryContactRevisions,
  replacementShipmentImports,
  replacementShipmentImportRows,
  adminAuditEvents,
} from '../src/db/schema/index.js';
import { DrizzleCaseService } from '../src/modules/cases/drizzle-case-service.js';
import { DrizzleCaseResolutionService } from '../src/modules/resolutions/drizzle-case-resolution-service.js';
import { ReplacementFulfillmentService } from '../src/modules/replacement-fulfillment/service.js';
import { DrizzleCommunicationQueueService } from '../src/modules/communications/queue-service.js';
import { EmailTriggerService } from '../src/modules/communications/email-trigger-service.js';
import { NodeSensitiveDataCrypto } from '../src/platform/crypto/node-sensitive-data-crypto.js';
import { defaultAccessPolicy } from '../src/modules/staff/access-policy.js';
import type { StaffPrincipal } from '../src/modules/staff/service.js';
import {
  createClaimFixture,
  cleanupClaimFixture,
  loadAggregate,
  type ClaimFixture,
} from './helpers/case-fixture.js';
import { createApp } from '../src/app.js';
import { createPlaceholderRegistry } from '../src/composition.js';
import { loadConfig } from '../src/config/env.js';
import type { StaffService } from '../src/modules/staff/service.js';
import { readReplacementPublicView } from '../src/modules/replacement-fulfillment/public-reader.js';
import { assertLocalIntegrationDatabase } from './helpers/db-guard.js';
const enabled = process.env.RUN_DB_INTEGRATION === 'true' && Boolean(process.env.DATABASE_URL);
assertLocalIntegrationDatabase(process.env.DATABASE_URL);
const crypto = new NodeSensitiveDataCrypto(
  Buffer.alloc(32, 3).toString('base64'),
  Buffer.alloc(32, 4).toString('base64'),
);
const policy = {
  workflowVersion: 'no_return_v1' as const,
  returnRequired: false as const,
  replacementSku: 'CDM-CMUL-4ML-018-CT-05',
  replacementName: 'Test replacement',
  quantityRule: 'approved_quantity' as const,
  defaultCarrierCode: 'test-carrier',
};
describe.skipIf(!enabled)(
  'R2 quantity approval authorization and audit',
  { timeout: 30000 },
  () => {
    let originalAccessPolicy: typeof staffAccessPolicy.$inferSelect;
    const reviewerId = randomUUID(),
      logisticsId = randomUUID();
    let reviewer: StaffPrincipal, logistics: StaffPrincipal;
    let handle: DatabaseHandle;
    let fixture: ClaimFixture;
    let id: string;
    let ref: string;
    let principal: StaffPrincipal;
    let writer: DrizzleCaseResolutionService;
    let service: ReplacementFulfillmentService;
    beforeAll(async () => {
      handle = createDatabase(process.env.DATABASE_URL!);
      let [owner] = await handle.db.select().from(staffUsers).where(eq(staffUsers.isOwner, true));
      if (!owner) {
        [owner] = await handle.db
          .insert(staffUsers)
          .values({
            email: 'admin@koi-platform.com',
            emailLookupHash: 'replacement-test-owner',
            displayName: 'Owner',
            role: 'ADMIN',
            isOwner: true,
          })
          .returning();
      }
      principal = {
        userId: owner!.id,
        role: 'ADMIN',
        isOwner: true,
        sessionId: randomUUID(),
        email: owner!.email,
        displayName: 'Owner',
      };
      await handle.db
        .insert(staffAccessPolicy)
        .values({ id: 1, policy: defaultAccessPolicy() })
        .onConflictDoNothing();
      await handle.db
        .insert(shippingCarriers)
        .values({
          code: 'test-carrier',
          name: 'Test carrier',
          enabled: true,
          officialHosts: ['carrier.example'],
          trackingUrlTemplate: 'https://carrier.example/track?n={trackingNumber}',
        })
        .onConflictDoNothing();
      const [storedPolicy] = await handle.db
        .select()
        .from(staffAccessPolicy)
        .where(eq(staffAccessPolicy.id, 1));
      originalAccessPolicy = storedPolicy!;
      const updatedPolicy = structuredClone(originalAccessPolicy.policy);
      updatedPolicy.roles.role_r2review = {
        name: 'R2 reviewer',
        permissions: ['case.status.transition'],
      };
      updatedPolicy.roles.role_r2logistics = {
        name: 'R2 logistics',
        permissions: ['replacement.shipment.write', 'case.detail.read_pii_raw'],
      };
      await handle.db
        .update(staffAccessPolicy)
        .set({ policy: updatedPolicy })
        .where(eq(staffAccessPolicy.id, 1));
      await handle.db.insert(staffUsers).values([
        {
          id: reviewerId,
          email: reviewerId + '@example.invalid',
          emailLookupHash: reviewerId,
          displayName: 'R2 reviewer',
          role: 'MANAGER',
          accessRoleIds: ['role_r2review'],
        },
        {
          id: logisticsId,
          email: logisticsId + '@example.invalid',
          emailLookupHash: logisticsId,
          displayName: 'R2 logistics',
          role: 'MANAGER',
          accessRoleIds: ['role_r2logistics'],
        },
      ]);
      reviewer = {
        ...principal,
        userId: reviewerId,
        role: 'MANAGER',
        isOwner: false,
        email: reviewerId + '@example.invalid',
        permissions: ['case.status.transition'],
      };
      logistics = {
        ...reviewer,
        userId: logisticsId,
        permissions: ['replacement.shipment.write', 'case.detail.read_pii_raw'],
      };
      writer = new DrizzleCaseResolutionService(
        handle,
        crypto,
        new EmailTriggerService(new DrizzleCommunicationQueueService()),
        'https://web.example',
      );
      service = new ReplacementFulfillmentService(handle, crypto, writer);
    });
    beforeEach(async () => {
      fixture = await createClaimFixture(handle);
      const queue = new DrizzleCommunicationQueueService();
      const submitted = await new DrizzleCaseService({
        handle,
        crypto,
        resolutions: writer,
        notifications: queue,
        malwareScanRequired: false,
      }).submit(fixture.command({ body: fixture.body({ remedyCode: 'replacement' }) }));
      ref = submitted.caseReference;
      id = (await loadAggregate(handle, ref)).case.id;
      await handle.db.update(recallCases).set({ status: 'approved' }).where(eq(recallCases.id, id));
      await handle.db
        .update(caseResolutions)
        .set({
          workflowVersion: 'no_return_v1',
          replacementPolicy: policy,
          status: 'approved',
          approvedType: 'replacement',
          approvedByStaffUserId: principal.userId,
          approvedAt: new Date(),
          replacementItems: [
            {
              lineId: randomUUID(),
              replacementSku: policy.replacementSku,
              replacementName: policy.replacementName,
              quantity: 3,
            },
          ],
        })
        .where(eq(caseResolutions.caseId, id));
    });
    afterEach(async () => {
      const jobs = await handle.db
        .select()
        .from(replacementShipmentImports)
        .where(eq(replacementShipmentImports.actorUserId, principal.userId));
      for (const job of jobs)
        await handle.db
          .delete(replacementShipmentImportRows)
          .where(eq(replacementShipmentImportRows.importId, job.id));
      await handle.db
        .delete(replacementShipmentImports)
        .where(eq(replacementShipmentImports.actorUserId, principal.userId));
      const [r] = await handle.db
        .select()
        .from(caseResolutions)
        .where(eq(caseResolutions.caseId, id));
      if (r)
        await handle.db
          .delete(replacementDeliveryContactRevisions)
          .where(eq(replacementDeliveryContactRevisions.resolutionId, r.id));
      await handle.db.delete(adminAuditEvents).where(eq(adminAuditEvents.resourceId, ref));
      await cleanupClaimFixture(handle, fixture);
    });
    afterAll(async () => {
      await handle.db.delete(shippingCarriers).where(eq(shippingCarriers.code, 'test-carrier'));
      await handle.db
        .update(staffAccessPolicy)
        .set({ policy: originalAccessPolicy.policy })
        .where(eq(staffAccessPolicy.id, 1));
      await handle.db.delete(staffUsers).where(inArray(staffUsers.id, [reviewerId, logisticsId]));
      await handle.close();
    });
    const shipment = () => ({
      carrierCode: 'test-carrier',
      trackingNumber: '000ABC123',
      expectedVersion: 1,
    });

    const reason = 'Reviewer verified two eligible units; consumer note must stay private.';
    const update = (overrides = {}) => ({
      expectedVersion: 1,
      reason,
      items: [
        {
          lineId: randomUUID(),
          replacementSku: policy.replacementSku,
          replacementName: policy.replacementName,
          quantity: 2,
        },
      ],
      ...overrides,
    });
    async function snapshot() {
      const [resolution] = await handle.db
        .select()
        .from(caseResolutions)
        .where(eq(caseResolutions.caseId, id));
      const aggregate = await loadAggregate(handle, ref);
      const audit = await handle.db
        .select()
        .from(adminAuditEvents)
        .where(eq(adminAuditEvents.resourceId, ref));
      return {
        resolution,
        events: aggregate.events,
        mail: aggregate.communications,
        outbox: aggregate.outbox,
        audit,
      };
    }
    function appFor(actor: StaffPrincipal) {
      const registry = createPlaceholderRegistry();
      registry.services.replacements = service;
      registry.services.staff = {
        resolveSession: () => Promise.resolve({ ...actor, expiresAt: '2099-01-01T00:00:00Z' }),
        touchSession: async () => {},
      } as unknown as StaffService;
      registry.services.audit = { record: async () => {} } as never;
      return createApp({
        registry,
        config: loadConfig({ APP_ENV: 'local', CORS_ALLOWED_ORIGINS: 'http://localhost:3000' }),
      });
    }
    function request(actor: StaffPrincipal, body: unknown) {
      return appFor(actor).request(`/admin/cases/${ref}/resolution/replacement-items`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer isolated', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }
    it.each([
      { contact: {}, expectedVersion: 1, reason },
      { contact: 'PRIVATE_ADDRESS_SECRET_TOKEN', expectedVersion: 1, reason },
      { expectedVersion: 1, reason },
      { contact: {}, expectedVersion: 1, reason: 'short' },
      { contact: {}, expectedVersion: '1', reason },
    ])('R6 rejects invalid delivery contact without database side effects %#', async (body) => {
      const before = await snapshot();
      const response = await appFor(principal).request(
        `/admin/cases/${ref}/resolution/delivery-contact`,
        {
          method: 'PUT',
          headers: { Authorization: 'Bearer isolated', 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
      );
      expect(response.status).toBe(422);
      expect(response.headers.get('content-type')).toContain('application/problem+json');
      const problem: unknown = await response.json();
      expect(problem).toMatchObject({
        status: 422,
        requestId: response.headers.get('x-request-id'),
      });
      expect(JSON.stringify(problem)).not.toContain('PRIVATE_ADDRESS_SECRET_TOKEN');
      expect(await snapshot()).toEqual(before);
      expect(
        await handle.db
          .select()
          .from(replacementDeliveryContactRevisions)
          .where(eq(replacementDeliveryContactRevisions.resolutionId, before.resolution!.id)),
      ).toEqual([]);
    });
    it('rejects logistics-only HTTP calls and leaves quantity, version and successful audits unchanged', async () => {
      const before = await snapshot();
      expect((await request(logistics, update())).status).toBe(403);
      expect(await snapshot()).toEqual(before);
    });
    it('rechecks revoked approval grants within the write transaction despite stale session grants', async () => {
      const before = await snapshot();
      expect(
        (await request({ ...logistics, permissions: ['case.status.transition'] }, update())).status,
      ).toBe(403);
      expect(await snapshot()).toEqual(before);
    });
    it('allows approval-only staff and records previous/new quantity, actor, time and encrypted reason', async () => {
      const before = await snapshot();
      expect((await request(reviewer, update())).status).toBe(200);
      const after = await snapshot();
      expect(after.resolution!.version).toBe(2);
      expect(after.resolution!.replacementItems).toEqual([
        { ...before.resolution!.replacementItems![0], quantity: 2 },
      ]);
      const event = after.events.find((e) => e.eventType === 'replacement.items.confirmed')!;
      expect(event.actorId).toBe(reviewerId);
      expect(event.occurredAt).toBeInstanceOf(Date);
      const data = event.data as { reasonEncrypted: string; reasonKeyVersion: string };
      expect(event.data).toMatchObject({ previousQuantity: 3, quantity: 2 });
      expect(
        await crypto.decrypt({ value: data.reasonEncrypted, keyVersion: data.reasonKeyVersion }),
      ).toBe(reason);
      expect(JSON.stringify(after.events)).not.toContain(reason);
      const audit = after.audit.find((a) => a.action === 'replacement.details.update')!;
      expect(audit).toMatchObject({
        actorUserId: reviewerId,
        actorRole: 'MANAGER',
        metadata: { previousQuantity: 3, quantity: 2 },
      });
      expect(audit.occurredAt).toBeInstanceOf(Date);
      expect(JSON.stringify(after.audit)).not.toContain(reason);
      expect(after.mail).toEqual(before.mail);
      expect(after.outbox).toEqual(before.outbox);
    });
    it.each([
      ['missing reason', { reason: undefined }, 422],
      ['short reason', { reason: 'short' }, 422],
      ['invalid quantity', { items: [{ ...update().items[0], quantity: 0 }] }, 422],
      ['noninteger quantity', { items: [{ ...update().items[0], quantity: 1.5 }] }, 422],
      ['excess quantity', { items: [{ ...update().items[0], quantity: 101 }] }, 422],
      ['different SKU', { items: [{ ...update().items[0], replacementSku: 'OTHER' }] }, 422],
      ['different name', { items: [{ ...update().items[0], replacementName: 'OTHER' }] }, 422],
      ['stale version', { expectedVersion: 9 }, 409],
    ] as const)('rejects %s without changing the record', async (_label, override, status) => {
      const before = await snapshot();
      expect((await request(reviewer, update(override))).status).toBe(status);
      expect(await snapshot()).toEqual(before);
    });
    it('rejects already shipped cases without changing shipment or quantity', async () => {
      await service.ship(ref, shipment(), principal, 'r2-shipped');
      const before = await snapshot();
      expect((await request(reviewer, update({ expectedVersion: 2 }))).status).toBe(422);
      expect(await snapshot()).toEqual(before);
    });
    it('does not weaken contact permissions through mixed input or approval-only grants', async () => {
      const before = await snapshot();
      await expect(
        service.update(ref, { ...update(), contact: {} }, reviewer),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        service.update(ref, { expectedVersion: 1, contact: {}, reason }, reviewer),
      ).rejects.toMatchObject({ status: 403 });
      expect(await snapshot()).toEqual(before);
    });
    it('invalidates old previews and uses the corrected quantity for CSV, notifications and consumer projection', async () => {
      const csv = `case_reference,carrier_code,tracking_number\n${ref},test-carrier,000R2`;
      const preview = await service.preview(csv, principal);
      expect((await request(reviewer, update())).status).toBe(200);
      await service.commit(preview.id, principal, 'r2-old-preview');
      await service.runBatch();
      const progress = await service.progress(preview.id, principal);
      expect(typeof progress !== 'string' && progress.rows[0]!.outcome).toBe('conflict');
      expect((await snapshot()).resolution!.shipmentId).toBeNull();
      const exported = await service.export({}, [ref], principal);
      expect(exported).toContain('"2"');
      const fresh = await service.preview(csv, principal);
      await service.commit(fresh.id, principal, 'r2-new-preview');
      await service.runBatch();
      const aggregate = await loadAggregate(handle, ref);
      const notice = aggregate.outbox.find((o) =>
        o.deduplicationKey.startsWith('replacement-shipped:'),
      )!;
      expect(notice.payload).toMatchObject({
        variables: { replacementItemsText: 'Test replacement x 2' },
      });
      expect(await readReplacementPublicView(handle.db, id)).toMatchObject({
        items: [{ name: 'Test replacement', quantity: 2 }],
      });
    });
  },
);
