import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseHandle } from '../src/db/client.js';
import {
  caseResolutions,
  campaignVersions,
  recallCases,
  shippingCarriers,
  staffUsers,
  staffAccessPolicy,
  replacementDeliveryContactRevisions,
  replacementShipmentImports,
  replacementShipmentImportRows,
  outboxEvents,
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
describe.skipIf(!enabled)('replacement fulfillment transactions', { timeout: 30000 }, () => {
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
    await cleanupClaimFixture(handle, fixture);
  });
  afterAll(async () => {
    await handle.db.delete(shippingCarriers).where(eq(shippingCarriers.code, 'test-carrier'));
    await handle.close();
  });
  const shipment = () => ({
    carrierCode: 'test-carrier',
    trackingNumber: '000ABC123',
    expectedVersion: 1,
  });
  it('commits shipment completion and one notification atomically, retries before version checks', async () => {
    const saved = await service.ship(ref, shipment(), principal, 'first');
    expect(saved.resolution.status).toBe('externally_completed');
    expect(saved.resolution.shipmentRevision).toBe(1);
    const retry = await service.ship(ref, shipment(), principal, 'second');
    expect(retry.outcome).toBe('unchanged');
    expect(retry.resolution.version).toBe(2);
    const aggregate = await loadAggregate(handle, ref);
    expect(aggregate.case.status).toBe('approved');
    expect(
      aggregate.communications.filter((c) => c.messageKey.startsWith('replacement-shipped:')),
    ).toHaveLength(1);
    expect(
      aggregate.outbox.find((o) => o.deduplicationKey.startsWith('replacement-shipped:'))?.payload,
    ).toMatchObject({
      variables: {
        trackingNumber: '000ABC123',
        replacementItemsText: 'Test replacement x 3',
        actionUrl: `https://web.example/lookup?caseReference=${ref}`,
      },
    });
  });
  it('rolls back all shipment facts when queueing fails', async () => {
    const broken = new DrizzleCaseResolutionService(
      handle,
      crypto,
      new EmailTriggerService({
        queue: () => Promise.reject(new Error('queue failed')),
      }),
    );
    await expect(
      handle.transaction((tx) =>
        broken.recordReplacementShipmentInTransaction(tx, {
          ...shipment(),
          caseId: id,
          actorUserId: principal.userId,
          actorRole: 'ADMIN',
        }),
      ),
    ).rejects.toThrow('queue failed');
    const [r] = await handle.db
      .select()
      .from(caseResolutions)
      .where(eq(caseResolutions.caseId, id));
    expect(r?.shipmentId).toBeNull();
    expect(r?.version).toBe(1);
  });
  it('competing shipments produce one fact and reject a second different fact', async () => {
    const results = await Promise.allSettled([
      service.ship(ref, shipment(), principal, 'a'),
      service.ship(ref, { ...shipment(), trackingNumber: '000XYZ456' }, principal, 'b'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
  });
  it('exports repeatedly without changing version, case timestamps or email count', async () => {
    const before = await loadAggregate(handle, ref);
    const csv = await service.export({}, [ref], principal);
    expect(csv).toContain(policy.replacementSku);
    expect(csv).toContain('"3"');
    await service.export({}, [ref], principal);
    const after = await loadAggregate(handle, ref);
    expect(after.case.updatedAt).toEqual(before.case.updatedAt);
    expect(after.communications.length).toBe(before.communications.length);
    const [r] = await handle.db
      .select()
      .from(caseResolutions)
      .where(eq(caseResolutions.caseId, id));
    expect(r?.version).toBe(1);
  });
  it('previews without side effects then commits and resumes with one logical shipment', async () => {
    const preview = await service.preview(
      `case_reference,carrier_code,tracking_number\r\n${ref},test-carrier,000ABC123\r\n`,
      principal,
    );
    expect(preview.rows[0]?.valid).toBe(true);
    expect(
      (await loadAggregate(handle, ref)).events.filter(
        (e) => e.eventType === 'replacement.shipped',
      ),
    ).toHaveLength(0);
    await service.commit(preview.id, principal, 'commit');
    expect((await service.runBatch()).recorded).toBe(1);
    expect((await service.runBatch()).recorded).toBe(0);
    const again = await service.preview(
      `case_reference,carrier_code,tracking_number\r\n${ref},test-carrier,000ABC123\r\n`,
      principal,
    );
    expect(again.rows[0]?.valid).toBe(true);
    await service.commit(again.id, principal, 'commit-again');
    expect((await service.runBatch()).unchanged).toBe(1);
  });
  it('rejects changed versions after preview', async () => {
    const preview = await service.preview(
      `case_reference,carrier_code,tracking_number\n${ref},test-carrier,000ABC123`,
      principal,
    );
    await handle.db
      .update(caseResolutions)
      .set({ version: 2 })
      .where(eq(caseResolutions.caseId, id));
    await service.commit(preview.id, principal, 'stale');
    expect((await service.runBatch()).failed).toBe(1);
  });
  it('corrects the same shipment and cancels the pending obsolete notification', async () => {
    const first = await service.ship(ref, shipment(), principal, 'ship');
    const correction = await service.ship(
      ref,
      { ...shipment(), trackingNumber: '000CORRECT', expectedVersion: 2 },
      principal,
      'correct',
      'Carrier supplied a corrected tracking number.',
    );
    expect(correction.shipmentId).toBe(first.shipmentId);
    expect(correction.shipmentRevision).toBe(2);
    const events = await handle.db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, id));
    expect(events.find((e) => e.deduplicationKey.startsWith('replacement-shipped:'))?.status).toBe(
      'cancelled',
    );
  });
  it('blocks independent completion for the new flow', async () => {
    await expect(
      writer.recordExternalCompletion({
        caseId: id,
        expectedVersion: 1,
        note: 'Must not bypass shipment.',
        actorUserId: principal.userId,
        actorRole: 'ADMIN',
      }),
    ).rejects.toThrow('complete replacement shipment');
  });
  it('keeps the submission snapshot unchanged when correcting delivery contact', async () => {
    const before = await loadAggregate(handle, ref);
    const updated = await service.update(
      ref,
      {
        expectedVersion: 1,
        contact: {
          firstName: 'Verified',
          lastName: 'Recipient',
          phone: '123456789',
          address: {
            line1: '2 Verified Street',
            city: 'Austin',
            state: 'TX',
            postalCode: '00123',
            countryCode: 'US',
          },
        },
        reason: 'The recipient verified the updated delivery address.',
      },
      principal,
    );
    expect(updated.version).toBe(2);
    const after = await loadAggregate(handle, ref);
    expect(after.snapshots).toEqual(before.snapshots);
    expect(after.consumers).toEqual(before.consumers);
    expect((await service.detail(ref, principal)).contact).toMatchObject({
      firstName: 'Verified',
      address: { postalCode: '00123' },
    });
  });
  it('rejects one tracking number assigned concurrently to two different cases', async () => {
    const secondFixture = await createClaimFixture(handle);
    try {
      const submitted = await new DrizzleCaseService({
        handle,
        crypto,
        resolutions: writer,
        notifications: new DrizzleCommunicationQueueService(),
        malwareScanRequired: false,
      }).submit(secondFixture.command({ body: secondFixture.body({ remedyCode: 'replacement' }) }));
      const secondId = (await loadAggregate(handle, submitted.caseReference)).case.id;
      await handle.db
        .update(recallCases)
        .set({ status: 'approved' })
        .where(eq(recallCases.id, secondId));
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
              quantity: 2,
            },
          ],
        })
        .where(eq(caseResolutions.caseId, secondId));
      const results = await Promise.allSettled([
        service.ship(ref, shipment(), principal, 'own-first'),
        service.ship(submitted.caseReference, shipment(), principal, 'own-second'),
      ]);
      expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((x) => x.status === 'rejected')).toHaveLength(1);
    } finally {
      await cleanupClaimFixture(handle, secondFixture);
    }
  });
  it('reclaims an expired row lease and fences the previous worker', async () => {
    const preview = await service.preview(
      `case_reference,carrier_code,tracking_number\n${ref},test-carrier,000ABC123`,
      principal,
    );
    await service.commit(preview.id, principal, 'lease');
    await handle.db
      .update(replacementShipmentImportRows)
      .set({ leaseToken: randomUUID(), leaseUntil: new Date(Date.now() - 1000) })
      .where(eq(replacementShipmentImportRows.importId, preview.id));
    const results = await Promise.all([service.runBatch(), service.runBatch()]);
    expect(results.reduce((n, r) => n + r.recorded, 0)).toBe(1);
    expect(
      (await loadAggregate(handle, ref)).communications.filter((c) =>
        c.messageKey.startsWith('replacement-shipped:'),
      ),
    ).toHaveLength(1);
  });
  it('blocks an expired preview and a carrier disabled before execution', async () => {
    const preview = await service.preview(
      `case_reference,carrier_code,tracking_number\n${ref},test-carrier,000ABC123`,
      principal,
    );
    await handle.db
      .update(replacementShipmentImports)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(replacementShipmentImports.id, preview.id));
    await expect(service.commit(preview.id, principal, 'expired')).rejects.toThrow(
      'Preview expired',
    );
    const next = await service.preview(
      `case_reference,carrier_code,tracking_number\n${ref},test-carrier,000ABC123`,
      principal,
    );
    await service.commit(next.id, principal, 'disabled');
    await handle.db
      .update(shippingCarriers)
      .set({ enabled: false })
      .where(eq(shippingCarriers.code, 'test-carrier'));
    try {
      expect((await service.runBatch()).failed).toBe(1);
      expect(
        (await loadAggregate(handle, ref)).events.filter(
          (e) => e.eventType === 'replacement.shipped',
        ),
      ).toHaveLength(0);
    } finally {
      await handle.db
        .update(shippingCarriers)
        .set({ enabled: true })
        .where(eq(shippingCarriers.code, 'test-carrier'));
    }
  });
  it('enforces a complete shipment in SQL while allowing legacy null workflow', async () => {
    await expect(
      handle.db.execute(
        sql`update case_resolutions set status='externally_completed',completed_by_staff_user_id=${principal.userId},completed_at=now() where case_id=${id}`,
      ),
    ).rejects.toThrow();
    await handle.db
      .update(caseResolutions)
      .set({ workflowVersion: null, replacementPolicy: null })
      .where(eq(caseResolutions.caseId, id));
    await expect(
      writer.recordExternalCompletion({
        caseId: id,
        expectedVersion: 1,
        note: 'Legacy completion confirmed.',
        actorUserId: principal.userId,
        actorRole: 'ADMIN',
      }),
    ).resolves.toMatchObject({ status: 'externally_completed' });
  });
  it('pins the replacement policy when a new application is submitted', async () => {
    const original = (await loadAggregate(handle, ref)).case.campaignVersionId;
    const [source] = await handle.db
      .select()
      .from(campaignVersions)
      .where(eq(campaignVersions.id, original));
    const second = await createClaimFixture(handle);
    try {
      await handle.db
        .update(campaignVersions)
        .set({ replacementFulfillmentPolicy: policy })
        .where(eq(campaignVersions.id, original));
      const submitted = await new DrizzleCaseService({
        handle,
        crypto,
        resolutions: writer,
        notifications: new DrizzleCommunicationQueueService(),
        malwareScanRequired: false,
      }).submit(second.command({ body: second.body({ remedyCode: 'replacement' }) }));
      const caseId = (await loadAggregate(handle, submitted.caseReference)).case.id;
      await handle.db
        .update(campaignVersions)
        .set({ replacementFulfillmentPolicy: { ...policy, replacementName: 'Later changed name' } })
        .where(eq(campaignVersions.id, original));
      const [captured] = await handle.db
        .select()
        .from(caseResolutions)
        .where(eq(caseResolutions.caseId, caseId));
      expect(captured?.workflowVersion).toBe('no_return_v1');
      expect(captured?.replacementPolicy?.replacementName).toBe('Test replacement');
    } finally {
      await handle.db
        .update(campaignVersions)
        .set({ replacementFulfillmentPolicy: source!.replacementFulfillmentPolicy })
        .where(eq(campaignVersions.id, original));
      await cleanupClaimFixture(handle, second);
    }
  });
  it('prepares a reviewable draft without publishing or modifying the source', async () => {
    const source = (await loadAggregate(handle, ref)).case.campaignVersionId;
    const [before] = await handle.db
      .select()
      .from(campaignVersions)
      .where(eq(campaignVersions.id, source));
    const created = await service.prepareDraft('music-lollipop-demo-2026', principal);
    try {
      expect(created.created).toBe(true);
      const [draft] = await handle.db
        .select()
        .from(campaignVersions)
        .where(eq(campaignVersions.id, created.versionId));
      expect(draft?.status).toBe('draft');
      expect(draft?.approvals).toEqual([]);
      expect(draft?.replacementFulfillmentPolicy).toBeNull();
      expect((await service.prepareDraft('music-lollipop-demo-2026', principal)).versionId).toBe(
        created.versionId,
      );
      const [after] = await handle.db
        .select()
        .from(campaignVersions)
        .where(eq(campaignVersions.id, source));
      expect(after).toEqual(before);
    } finally {
      if (created.created)
        await handle.db.delete(campaignVersions).where(eq(campaignVersions.id, created.versionId));
    }
  });
  it('requires explicit Owner verification to enroll an unshipped legacy case and sends no mail', async () => {
    const aggregate = await loadAggregate(handle, ref);
    const sourceId = aggregate.case.campaignVersionId;
    const [source] = await handle.db
      .select()
      .from(campaignVersions)
      .where(eq(campaignVersions.id, sourceId));
    try {
      await handle.db
        .update(campaignVersions)
        .set({ replacementFulfillmentPolicy: policy })
        .where(eq(campaignVersions.id, sourceId));
      await handle.db
        .update(caseResolutions)
        .set({ workflowVersion: null, replacementPolicy: null })
        .where(eq(caseResolutions.caseId, id));
      const result = await service.enrollLegacy(
        ref,
        {
          policyVersionId: sourceId,
          expectedVersion: 1,
          reason: 'Reviewed warehouse records and confirmed no package was dispatched.',
        },
        principal,
      );
      expect(result.workflowVersion).toBe('no_return_v1');
      expect(result.replacementItems).toBeNull();
      expect(result.shipmentId).toBeNull();
      expect((await loadAggregate(handle, ref)).communications.length).toBe(
        aggregate.communications.length,
      );
    } finally {
      await handle.db
        .update(campaignVersions)
        .set({ replacementFulfillmentPolicy: source!.replacementFulfillmentPolicy })
        .where(eq(campaignVersions.id, sourceId));
    }
  });
});
