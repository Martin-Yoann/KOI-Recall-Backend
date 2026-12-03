import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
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
describe.skipIf(!enabled)('R5 shipment replay after competing previews', { timeout: 30000 }, () => {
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
    await handle.db.delete(adminAuditEvents).where(eq(adminAuditEvents.resourceId, ref));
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

  async function facts() {
    const aggregate = await loadAggregate(handle, ref);
    return {
      case: aggregate.case,
      resolution: await writer.getForCase(id),
      events: aggregate.events,
      mail: aggregate.communications,
      outbox: aggregate.outbox,
      audit: await handle.db
        .select()
        .from(adminAuditEvents)
        .where(eq(adminAuditEvents.resourceId, ref)),
    };
  }
  const csv = (date?: string, tracking = '000ABC123', carrier = 'test-carrier') =>
    date === undefined
      ? `case_reference,carrier_code,tracking_number\n${ref},${carrier},${tracking}`
      : `case_reference,carrier_code,tracking_number,shipped_at\n${ref},${carrier},${tracking},${date}`;
  async function inputFor(jobId: string) {
    const [row] = await handle.db
      .select()
      .from(replacementShipmentImportRows)
      .where(eq(replacementShipmentImportRows.importId, jobId));
    const input = JSON.parse(
      await crypto.decrypt({ value: row!.encryptedInput, keyVersion: row!.keyVersion }),
    ) as { shippedAt: string; shippedAtProvided?: boolean; expectedVersion: number };
    return { row: row!, input };
  }
  async function outcome(jobId: string) {
    const result = await service.progress(jobId, principal);
    if (typeof result === 'string') throw new Error('Expected import progress');
    return result.rows[0]!.outcome;
  }
  it.each([undefined, ''] as const)(
    'both previews precede shipping: omitted date %s records A once and replays B unchanged',
    async (date) => {
      const original = await facts();
      const a = await service.preview(csv(date), principal);
      await new Promise((resolve) => setTimeout(resolve, 25));
      const b = await service.preview(csv(date), principal);
      const first = await inputFor(a.id),
        second = await inputFor(b.id);
      expect(first.input.shippedAtProvided).toBe(false);
      expect(second.input.shippedAtProvided).toBe(false);
      expect(first.input.shippedAt).not.toBe(second.input.shippedAt);
      expect(first.input.expectedVersion).toBe(1);
      expect(second.input.expectedVersion).toBe(1);
      expect(await facts()).toEqual(original);
      const executionStarted = Date.now();
      await service.commit(a.id, principal, 'r5-first');
      expect(await service.runBatch()).toMatchObject({ recorded: 1, unchanged: 0, failed: 0 });
      expect(await outcome(a.id)).toBe('recorded');
      const recorded = await facts();
      await service.commit(b.id, principal, 'r5-second');
      expect(await service.runBatch()).toMatchObject({ recorded: 0, unchanged: 1, failed: 0 });
      expect(await outcome(b.id)).toBe('unchanged');
      expect(await facts()).toEqual(recorded);
      expect(recorded.resolution!.version).toBe(2);
      expect(new Date(recorded.resolution!.shippedAt!).getTime()).toBeGreaterThanOrEqual(
        executionStarted,
      );
      expect(recorded.events.filter((e) => e.eventType === 'replacement.shipped')).toHaveLength(1);
      expect(
        recorded.mail.filter((m) => m.messageKey.startsWith('replacement-shipped:')),
      ).toHaveLength(1);
      expect(
        recorded.outbox.filter((o) => o.deduplicationKey.startsWith('replacement-shipped:')),
      ).toHaveLength(1);
    },
  );
  it.each(['different date', 'different tracking', 'different carrier'] as const)(
    'competing preview with %s remains a conflict',
    async (change) => {
      const otherCarrier = 'r5-other';
      if (change === 'different carrier')
        await handle.db
          .insert(shippingCarriers)
          .values({
            code: otherCarrier,
            name: 'Other fixture carrier',
            enabled: true,
            officialHosts: ['other.example'],
          })
          .onConflictDoNothing();
      try {
        const a = await service.preview(csv('2026-01-01T00:00:00Z'), principal);
        const b = await service.preview(
          csv(
            change === 'different date' ? '2026-01-02T00:00:00Z' : '2026-01-01T00:00:00Z',
            change === 'different tracking' ? '000OTHER' : '000ABC123',
            change === 'different carrier' ? otherCarrier : 'test-carrier',
          ),
          principal,
        );
        expect(a.rows[0]!.valid).toBe(true);
        expect(b.rows[0]!.valid).toBe(true);
        await service.commit(a.id, principal, 'r5-explicit-a');
        await service.runBatch();
        const recorded = await facts();
        await service.commit(b.id, principal, 'r5-explicit-b');
        expect(await service.runBatch()).toMatchObject({ recorded: 0, unchanged: 0, failed: 1 });
        expect(await outcome(b.id)).toBe('conflict');
        expect(await facts()).toEqual(recorded);
      } finally {
        if (change === 'different carrier')
          await handle.db.delete(shippingCarriers).where(eq(shippingCarriers.code, otherCarrier));
      }
    },
  );
  it('equivalent explicit timestamps with different offsets are the same fact even when previewed after shipment', async () => {
    await service.ship(
      ref,
      { ...shipment(), shippedAt: '2026-01-01T00:00:00.000Z' },
      principal,
      'r5-iso-first',
    );
    const recorded = await facts();
    const preview = await service.preview(csv('2025-12-31T19:00:00-05:00'), principal);
    expect(preview.rows[0]!.valid).toBe(true);
    await service.commit(preview.id, principal, 'r5-iso-replay');
    expect(await service.runBatch()).toMatchObject({ unchanged: 1, failed: 0 });
    expect(await facts()).toEqual(recorded);
  });
  it('two earlier previews replay a manually recorded shipment without rewriting its date', async () => {
    const a = await service.preview(csv(), principal),
      b = await service.preview(csv(), principal);
    await service.ship(ref, shipment(), principal, 'r5-manual-first');
    const recorded = await facts();
    for (const preview of [a, b]) {
      await service.commit(preview.id, principal, 'r5-manual-' + preview.id);
      expect(await service.runBatch()).toMatchObject({ recorded: 0, unchanged: 1, failed: 0 });
      expect(await facts()).toEqual(recorded);
    }
  });
  it.each(['approved', 'closed'] as const)(
    'batch and manual replays remain unchanged in %s despite stale versions',
    async (status) => {
      const a = await service.preview(csv(), principal),
        b = await service.preview(csv(), principal);
      await service.commit(a.id, principal, 'r5-batch-first');
      await service.runBatch();
      await handle.db.update(recallCases).set({ status }).where(eq(recallCases.id, id));
      const recorded = await facts();
      expect((await service.ship(ref, shipment(), principal, 'r5-batch-manual')).outcome).toBe(
        'unchanged',
      );
      await service.commit(b.id, principal, 'r5-terminal-replay');
      expect(await service.runBatch()).toMatchObject({ unchanged: 1, failed: 0 });
      expect(await facts()).toEqual(recorded);
    },
  );
  it('retrying the same completed import performs no further work', async () => {
    const preview = await service.preview(csv(), principal);
    await service.commit(preview.id, principal, 'r5-task-retry');
    await service.runBatch();
    const recorded = await facts();
    expect((await service.commit(preview.id, principal, 'r5-task-retry')).status).toBe('completed');
    expect(await service.runBatch()).toEqual({ claimed: 0, recorded: 0, unchanged: 0, failed: 0 });
    expect(await facts()).toEqual(recorded);
  });
  it('older normalized rows without a supplied-date marker retain their stored explicit date', async () => {
    const preview = await service.preview(csv('2026-01-01T00:00:00Z'), principal);
    const stored = await inputFor(preview.id);
    delete stored.input.shippedAtProvided;
    const encrypted = await crypto.encrypt(JSON.stringify(stored.input));
    await handle.db
      .update(replacementShipmentImportRows)
      .set({ encryptedInput: encrypted.value, keyVersion: encrypted.keyVersion })
      .where(eq(replacementShipmentImportRows.id, stored.row.id));
    await service.commit(preview.id, principal, 'r5-old-row');
    expect(await service.runBatch()).toMatchObject({ recorded: 1, failed: 0 });
    expect((await facts()).resolution!.shippedAt).toBe('2026-01-01T00:00:00.000Z');
  });
  it('still rechecks the import actor permissions before writing', async () => {
    const revoked = randomUUID();
    await handle.db.insert(staffUsers).values({
      id: revoked,
      email: revoked + '@example.invalid',
      emailLookupHash: revoked,
      displayName: 'R5 revoked fixture',
      role: 'ADMIN',
      accessRoleIds: [],
    });
    const preview = await service.preview(csv(), principal);
    await service.commit(preview.id, principal, 'r5-revoked');
    const original = await facts();
    await handle.db
      .update(replacementShipmentImports)
      .set({ actorUserId: revoked })
      .where(eq(replacementShipmentImports.id, preview.id));
    try {
      expect(await service.runBatch()).toMatchObject({ recorded: 0, failed: 1 });
      expect(await facts()).toEqual(original);
    } finally {
      await handle.db
        .update(replacementShipmentImports)
        .set({ actorUserId: principal.userId })
        .where(eq(replacementShipmentImports.id, preview.id));
      await handle.db.delete(staffUsers).where(eq(staffUsers.id, revoked));
    }
  });
  it('omitting the date does not bypass a changed version when no shipment exists', async () => {
    const preview = await service.preview(csv(), principal);
    await handle.db
      .update(caseResolutions)
      .set({ version: 2 })
      .where(eq(caseResolutions.caseId, id));
    const original = await facts();
    await service.commit(preview.id, principal, 'r5-version');
    expect(await service.runBatch()).toMatchObject({ recorded: 0, unchanged: 0, failed: 1 });
    expect(await outcome(preview.id)).toBe('conflict');
    expect(await facts()).toEqual(original);
  });
  it('changing an explicit date still requires a correction reason and preserves shipment identity', async () => {
    const first = await service.ship(
      ref,
      { ...shipment(), shippedAt: '2026-01-01T00:00:00Z' },
      principal,
      'r5-correction-first',
    );
    const original = await facts();
    const input = { ...shipment(), expectedVersion: 2, shippedAt: '2026-01-02T00:00:00Z' };
    await expect(service.ship(ref, input, principal, 'r5-invalid-reason', 'short')).rejects.toThrow(
      'correction reason',
    );
    expect(await facts()).toEqual(original);
    const corrected = await service.ship(
      ref,
      input,
      principal,
      'r5-date-correction',
      'Verified the actual dispatch time with warehouse records.',
    );
    expect(corrected.outcome).toBe('recorded');
    expect(corrected.shipmentId).toBe(first.shipmentId);
    expect(corrected.shipmentRevision).toBe(2);
    expect(corrected.resolution.shippedAt).toBe('2026-01-02T00:00:00.000Z');
  });
});
