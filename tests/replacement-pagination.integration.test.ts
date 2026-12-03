import 'dotenv/config';
import { randomBytes, randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDatabase, type DatabaseHandle } from '../src/db/client.js';
import {
  adminAuditEvents,
  campaignVersions,
  caseConsumers,
  caseEvents,
  caseResolutions,
  communications,
  outboxEvents,
  recallCampaigns,
  recallCases,
  replacementDeliveryContactRevisions,
  staffAccessPolicy,
  staffUsers,
} from '../src/db/schema/index.js';
import { NodeSensitiveDataCrypto } from '../src/platform/crypto/node-sensitive-data-crypto.js';
import { ReplacementFulfillmentService } from '../src/modules/replacement-fulfillment/service.js';
import { DrizzleCaseResolutionService } from '../src/modules/resolutions/drizzle-case-resolution-service.js';
import { defaultAccessPolicy, OWNER_EMAIL } from '../src/modules/staff/access-policy.js';
import type { StaffPrincipal } from '../src/modules/staff/service.js';
import { assertLocalIntegrationDatabase } from './helpers/db-guard.js';

assertLocalIntegrationDatabase(process.env.DATABASE_URL);
const enabled = process.env.RUN_DB_INTEGRATION === 'true' && Boolean(process.env.DATABASE_URL);
const crypto = new NodeSensitiveDataCrypto(
  Buffer.alloc(32, 21).toString('base64'),
  Buffer.alloc(32, 22).toString('base64'),
);
const policy = {
  workflowVersion: 'no_return_v1' as const,
  returnRequired: false as const,
  replacementSku: 'CDM-CMUL-4ML-018-CT-05',
  replacementName: 'R3 isolated product',
  quantityRule: 'approved_quantity' as const,
  defaultCarrierCode: null,
};
const stages = ['pending', 'missing_info', 'shipped', 'legacy_review'] as const;
describe.skipIf(!enabled)(
  'R3 replacement pagination beyond 1000 candidates',
  { timeout: 120000 },
  () => {
    let handle: DatabaseHandle, service: ReplacementFulfillmentService, principal: StaffPrincipal;
    const campaign = randomUUID(),
      otherCampaign = randomUUID(),
      version = randomUUID(),
      otherVersion = randomUUID();
    const prefix = randomBytes(2).toString('hex').toUpperCase();
    const cases: Array<{
      id: string;
      ref: string;
      stage: (typeof stages)[number];
      index: number;
      campaignId: string;
    }> = [];
    const auditIds = new Set<string>();
    let createdPolicy = false;
    beforeAll(async () => {
      handle = createDatabase(process.env.DATABASE_URL!);
      let [owner] = await handle.db.select().from(staffUsers).where(eq(staffUsers.isOwner, true));
      if (!owner)
        [owner] = await handle.db
          .insert(staffUsers)
          .values({
            email: OWNER_EMAIL,
            emailLookupHash: randomUUID(),
            displayName: 'R3 fixture Owner',
            role: 'ADMIN',
            isOwner: true,
          })
          .returning();
      principal = {
        userId: owner!.id,
        email: owner!.email,
        displayName: owner!.displayName,
        role: 'ADMIN',
        isOwner: true,
        sessionId: randomUUID(),
      };
      createdPolicy =
        (
          await handle.db
            .insert(staffAccessPolicy)
            .values({ id: 1, policy: defaultAccessPolicy() })
            .onConflictDoNothing()
            .returning()
        ).length > 0;
      service = new ReplacementFulfillmentService(
        handle,
        crypto,
        new DrizzleCaseResolutionService(handle, crypto),
      );
      await handle.db.insert(recallCampaigns).values([
        {
          id: campaign,
          slug: 'r3-' + prefix.toLowerCase(),
          code: 'R3-' + prefix,
          isTestData: true,
        },
        {
          id: otherCampaign,
          slug: 'r3-other-' + prefix.toLowerCase(),
          code: 'R3O-' + prefix,
          isTestData: true,
        },
      ]);
      await handle.db.insert(campaignVersions).values([
        { id: version, campaignId: campaign, versionNumber: 1 },
        { id: otherVersion, campaignId: otherCampaign, versionNumber: 1 },
      ]);
      for (const stage of stages)
        for (let index = 0; index < 1003; index++)
          cases.push({
            id: randomUUID(),
            ref: `KOI-${prefix}-${String(cases.length).padStart(8, '0')}`,
            stage,
            index,
            campaignId: campaign,
          });
      cases.push({
        id: randomUUID(),
        ref: `KOI-${prefix}-99999999`,
        stage: 'pending',
        index: 0,
        campaignId: otherCampaign,
      });
      const name = await crypto.encrypt('Synthetic R3');
      const address = await crypto.encrypt(
        JSON.stringify({
          line1: '1 Test Road',
          city: 'Test City',
          state: 'CA',
          postalCode: '90001',
          countryCode: 'US',
        }),
      );
      const invalidAddress = await crypto.encrypt('{}');
      for (let start = 0; start < cases.length; start += 200) {
        const batch = cases.slice(start, start + 200);
        await handle.db
          .insert(recallCases)
          .values(
            batch.map((c) => ({
              id: c.id,
              publicReference: c.ref,
              campaignId: c.campaignId,
              campaignVersionId: c.campaignId === campaign ? version : otherVersion,
              status: 'approved' as const,
              submittedAt: sql`${c.index % 2 ? '2026-01-01T00:00:00.123789Z' : '2026-01-01T00:00:00.123456Z'}::timestamptz`,
            })),
          );
        await handle.db
          .insert(caseConsumers)
          .values(
            batch
              .filter((c) => !(c.stage === 'missing_info' && c.index % 3 === 2))
              .map((c) => ({
                caseId: c.id,
                keyVersion: name.keyVersion,
                firstNameEncrypted: name.value,
                lastNameEncrypted: name.value,
                emailEncrypted: name.value,
                emailLookupHash: c.id,
                addressLookupHash: c.id,
                addressEncrypted:
                  c.stage === 'missing_info' && c.index % 3 === 1
                    ? invalidAddress.value
                    : address.value,
                countryCode: 'US',
              })),
          );
        await handle.db
          .insert(caseResolutions)
          .values(
            batch.map((c) => ({
              caseId: c.id,
              requestedType: 'replacement' as const,
              approvedType: 'replacement' as const,
              status:
                c.stage === 'shipped' ? ('externally_completed' as const) : ('approved' as const),
              workflowVersion: c.stage === 'legacy_review' ? null : 'no_return_v1',
              replacementPolicy: c.stage === 'legacy_review' ? null : policy,
              replacementItems:
                c.stage === 'missing_info' && c.index % 3 === 0
                  ? null
                  : [
                      {
                        lineId: randomUUID(),
                        replacementSku: policy.replacementSku,
                        replacementName: policy.replacementName,
                        quantity: 3,
                      },
                    ],
              approvedByStaffUserId: principal.userId,
              approvedAt: new Date(
                c.stage === 'pending'
                  ? c.index < 1001
                    ? '2026-03-03'
                    : '2026-02-02'
                  : c.stage === 'missing_info'
                    ? c.index < 1001
                      ? '2026-02-02'
                      : '2026-03-03'
                    : '2026-01-02',
              ),
              ...(c.stage === 'shipped'
                ? {
                    shipmentId: randomUUID(),
                    shipmentRevision: 1,
                    carrierCode: 'r3-fixture',
                    carrierName: 'Isolated fixture',
                    trackingNumber: 'R3-' + c.id,
                    shippedAt: new Date('2026-01-04'),
                    completedByStaffUserId: principal.userId,
                    completedAt: new Date('2026-01-04'),
                  }
                : {}),
            })),
          );
      }
      // Effective revisions, not original contact, determine readiness.
      for (const stage of ['pending', 'missing_info'] as const) {
        const c = cases.find((c) => c.stage === stage && c.index === 1)!;
        const [r] = await handle.db
          .select()
          .from(caseResolutions)
          .where(eq(caseResolutions.caseId, c.id));
        const contact = await crypto.encrypt(
          JSON.stringify({
            firstName: 'Synthetic',
            lastName: 'R3',
            address:
              stage === 'pending'
                ? {
                    line1: '1 Test Road',
                    city: 'Test City',
                    state: 'CA',
                    postalCode: '90001',
                    countryCode: 'US',
                  }
                : {},
          }),
        );
        const reason = await crypto.encrypt('Isolated revision fixture');
        const [revision] = await handle.db
          .insert(replacementDeliveryContactRevisions)
          .values({
            resolutionId: r!.id,
            revision: 1,
            encryptedContact: contact.value,
            keyVersion: contact.keyVersion,
            encryptedReason: reason.value,
            actorUserId: principal.userId,
          })
          .returning();
        await handle.db
          .update(caseResolutions)
          .set({ deliveryContactRevisionId: revision!.id })
          .where(eq(caseResolutions.id, r!.id));
        await handle.db
          .update(caseConsumers)
          .set({ addressEncrypted: stage === 'pending' ? invalidAddress.value : address.value })
          .where(eq(caseConsumers.caseId, c.id));
      }
    });
    afterAll(async () => {
      if (!handle) return;
      const ids = cases.map((c) => c.id);
      if (ids.length) {
        await handle.db
          .delete(replacementDeliveryContactRevisions)
          .where(
            inArray(
              replacementDeliveryContactRevisions.resolutionId,
              handle.db
                .select({ id: caseResolutions.id })
                .from(caseResolutions)
                .where(inArray(caseResolutions.caseId, ids)),
            ),
          );
        await handle.db.delete(caseResolutions).where(inArray(caseResolutions.caseId, ids));
        await handle.db.delete(caseConsumers).where(inArray(caseConsumers.caseId, ids));
        await handle.db.delete(recallCases).where(inArray(recallCases.id, ids));
      }
      if (auditIds.size)
        await handle.db.delete(adminAuditEvents).where(inArray(adminAuditEvents.id, [...auditIds]));
      await handle.db
        .delete(recallCampaigns)
        .where(inArray(recallCampaigns.id, [campaign, otherCampaign]));
      if (createdPolicy)
        await handle.db.delete(staffAccessPolicy).where(eq(staffAccessPolicy.id, 1));
      await handle.close();
    });
    it.each(stages)(
      '%s: first, second, final and every intermediate page have exact totals without duplicates or omissions',
      async (stage) => {
        const group = cases.filter((c) => c.stage === stage && c.campaignId === campaign);
        const expected = await handle.db
          .select({ ref: recallCases.publicReference })
          .from(recallCases)
          .where(
            inArray(
              recallCases.id,
              group.map((c) => c.id),
            ),
          )
          .orderBy(desc(recallCases.submittedAt), desc(recallCases.id));
        const seen: string[] = [];
        for (let page = 1; page <= 41; page++) {
          const result = await service.list({ campaignId: campaign, stage, page });
          expect(result.total).toBe(1003);
          expect(result.page).toBe(page);
          expect(result.pageSize).toBe(25);
          expect(result.items.map((r) => r.caseReference)).toEqual(
            expected.slice((page - 1) * 25, page * 25).map((r) => r.ref),
          );
          expect(result.items.every((r) => r.stage === stage)).toBe(true);
          expect(result.items.every((r) => !('contact' in r) && !('consumer' in r))).toBe(true);
          seen.push(...result.items.map((r) => r.caseReference));
        }
        expect(new Set(seen).size).toBe(1003);
        expect(seen).toEqual(expected.map((r) => r.ref));
        const beyond = await service.list({ campaignId: campaign, stage, page: 42 });
        expect(beyond.total).toBe(1003);
        expect(beyond.items).toEqual([]);
      },
    );
    it('large shared candidates do not hide the small final pending or missing-info stage', async () => {
      expect(
        (
          await service.list({
            campaignId: campaign,
            stage: 'pending',
            approvedFrom: '2026-02-01T00:00:00Z',
            approvedTo: '2026-02-28T23:59:59Z',
          })
        ).total,
      ).toBe(2);
      expect(
        (
          await service.list({
            campaignId: campaign,
            stage: 'missing_info',
            approvedFrom: '2026-03-01T00:00:00Z',
          })
        ).total,
      ).toBe(2);
    });
    it('combined filters, no-stage reads, other campaigns and empty results are accurate', async () => {
      const target = cases.find((c) => c.stage === 'shipped' && c.index === 1)!;
      const result = await service.list({
        campaignId: campaign,
        stage: 'shipped',
        caseReference: ' ' + target.ref.toLowerCase() + ' ',
        trackingNumber: ' R3-' + target.id + ' ',
        approvedFrom: '2026-01-01T00:00:00Z',
        approvedTo: '2026-01-03T00:00:00Z',
      });
      expect(result.total).toBe(1);
      expect(result.items[0]!.caseReference).toBe(target.ref);
      expect(
        (
          await service.list({
            campaignId: campaign,
            stage: 'shipped',
            caseReference: target.ref,
            trackingNumber: 'not-the-number',
          })
        ).total,
      ).toBe(0);
      expect((await service.list({ campaignId: otherCampaign, stage: 'pending' })).total).toBe(1);
      expect((await service.list({ campaignId: campaign })).total).toBe(4012);
    });
    it('SQL-paginated stages decrypt only the current page and avoid per-case queries', async () => {
      let selects = 0;
      const monitored: DatabaseHandle = {
        ...handle,
        transaction: (work) =>
          handle.transaction(async (tx) => {
            const spy = vi.spyOn(tx, 'select');
            try {
              return await work(tx);
            } finally {
              selects += spy.mock.calls.length;
              spy.mockRestore();
            }
          }),
      };
      const reader = new ReplacementFulfillmentService(
        monitored,
        crypto,
        new DrizzleCaseResolutionService(monitored, crypto),
      );
      const decrypt = vi.spyOn(crypto, 'decrypt');
      try {
        for (const stage of ['shipped', 'legacy_review'] as const) {
          selects = 0;
          decrypt.mockClear();
          await reader.list({ campaignId: campaign, stage, page: 2 });
          expect(selects).toBeLessThanOrEqual(5);
          expect(decrypt.mock.calls.length).toBeLessThanOrEqual(100);
        }
      } finally {
        decrypt.mockRestore();
      }
    });
    async function exportRows(
      filter: Parameters<typeof service.export>[0],
      refs?: string[],
      template = false,
    ) {
      const before = await handle.db
        .select({ id: adminAuditEvents.id })
        .from(adminAuditEvents)
        .where(eq(adminAuditEvents.actorUserId, principal.userId));
      try {
        return await service.export(filter, refs, principal, template);
      } finally {
        const previous = new Set(before.map((r) => r.id));
        const after = await handle.db
          .select({ id: adminAuditEvents.id })
          .from(adminAuditEvents)
          .where(eq(adminAuditEvents.actorUserId, principal.userId));
        for (const row of after) if (!previous.has(row.id)) auditIds.add(row.id);
      }
    }
    it('export and import-template caps apply to final exportable rows; repeated exports preserve state', async () => {
      await expect(exportRows({ campaignId: campaign })).rejects.toThrow('at most 1000');
      await expect(exportRows({ campaignId: campaign }, undefined, true)).rejects.toThrow(
        'at most 1000',
      );
      const refs = cases
        .filter((c) => c.stage === 'pending' && c.campaignId === campaign)
        .slice(0, 1000)
        .map((c) => c.ref);
      const first = await exportRows({}, refs),
        second = await exportRows({}, refs);
      expect(first).toBe(second);
      expect(first.split('\r\n').filter(Boolean)).toHaveLength(1001);
      const small = await exportRows({
        campaignId: campaign,
        approvedFrom: '2026-02-01T00:00:00Z',
        approvedTo: '2026-02-28T23:59:59Z',
      });
      expect(small.split('\r\n').filter(Boolean)).toHaveLength(3);
      expect((await service.list({ campaignId: campaign, stage: 'pending' })).total).toBe(1003);
      const ids = cases.map((c) => c.id);
      for (const table of [communications, outboxEvents, caseEvents]) {
        const column =
          table === outboxEvents
            ? outboxEvents.aggregateId
            : table === communications
              ? communications.caseId
              : caseEvents.caseId;
        expect(
          await handle.db.select({ id: table.id }).from(table).where(inArray(column, ids)),
        ).toEqual([]);
      }
      const [changed] = await handle.db
        .select({ count: sql<number>`count(*)::int` })
        .from(caseResolutions)
        .where(and(inArray(caseResolutions.caseId, ids), sql`${caseResolutions.version} <> 1`));
      expect(changed!.count).toBe(0);
    });
  },
);
