import 'dotenv/config';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseHandle } from '../src/db/client.js';
import {
  campaignVersions,
  caseConsumers,
  caseEvents,
  caseResolutions,
  consumerSessions,
  consumerUsers,
  recallCampaigns,
  recallCases,
  shippingCarriers,
  staffUsers,
} from '../src/db/schema/index.js';
import { createApp } from '../src/app.js';
import { createApplicationRegistry } from '../src/composition.js';
import { loadConfig } from '../src/config/env.js';
import { NodeSensitiveDataCrypto } from '../src/platform/crypto/node-sensitive-data-crypto.js';
import { assertLocalIntegrationDatabase } from './helpers/db-guard.js';
assertLocalIntegrationDatabase(process.env.DATABASE_URL);
const enabled = process.env.RUN_DB_INTEGRATION === 'true' && Boolean(process.env.DATABASE_URL);
const key = Buffer.alloc(32, 25).toString('base64'),
  pepper = Buffer.alloc(32, 26).toString('base64');
const crypto = new NodeSensitiveDataCrypto(key, pepper);
const shipmentDate = '2026-01-02T12:00:00.000Z',
  fulfillmentDate = '2026-01-03T13:00:00.000Z',
  closureDate = '2026-01-08T15:00:00.000Z';
describe.skipIf(!enabled)(
  'R4 consumer account and public-query lifecycle consistency',
  { timeout: 30000 },
  () => {
    let handle: DatabaseHandle, app: ReturnType<typeof createApp>;
    let previousKey: string | undefined, previousPepper: string | undefined;
    const campaign = randomUUID(),
      version = randomUUID(),
      actor = randomUUID(),
      user = randomUUID();
    const token = randomBytes(32).toString('hex'),
      email = `r4-${randomUUID()}@example.invalid`,
      carrier = 'r4-' + randomBytes(4).toString('hex');
    const cases: Array<{ id: string; ref: string }> = [];
    beforeAll(async () => {
      handle = createDatabase(process.env.DATABASE_URL!);
      previousKey = process.env.FIELD_ENCRYPTION_KEY;
      previousPepper = process.env.HASH_PEPPER;
      process.env.FIELD_ENCRYPTION_KEY = key;
      process.env.HASH_PEPPER = pepper;
      await handle.db.insert(staffUsers).values({
        id: actor,
        email: actor + '@example.invalid',
        emailLookupHash: actor,
        displayName: 'R4 fixture staff',
        role: 'ADMIN',
      });
      await handle.db.insert(consumerUsers).values({
        id: user,
        email,
        emailLookupHash: await crypto.lookupHash(email),
        displayName: 'R4 consumer',
        passwordHash: 'isolated-session-fixture',
      });
      await handle.db.insert(consumerSessions).values({
        userId: user,
        tokenHash: createHash('sha256').update(token).digest('hex'),
        expiresAt: new Date(Date.now() + 3600000),
        emailVerifiedAt: new Date(),
      });
      await handle.db.insert(recallCampaigns).values({
        id: campaign,
        slug: 'r4-' + randomUUID(),
        code: 'R4-' + randomBytes(4).toString('hex'),
        status: 'active',
        isTestData: true,
      });
      await handle.db
        .insert(campaignVersions)
        .values({ id: version, campaignId: campaign, versionNumber: 1 });
      await handle.db.insert(shippingCarriers).values({
        code: carrier,
        name: 'R4 carrier',
        enabled: true,
        officialHosts: ['carrier.example'],
        trackingUrlTemplate: 'https://carrier.example/track?n={trackingNumber}',
      });
      const config = loadConfig({
        DATABASE_URL: process.env.DATABASE_URL,
        FIELD_ENCRYPTION_KEY: key,
        HASH_PEPPER: pepper,
        CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
      });
      app = createApp({ config, registry: createApplicationRegistry(handle, undefined, crypto) });
    });
    afterAll(async () => {
      if (!handle) return;
      const ids = cases.map((c) => c.id);
      if (ids.length) {
        await handle.db.delete(caseEvents).where(inArray(caseEvents.caseId, ids));
        await handle.db.delete(caseResolutions).where(inArray(caseResolutions.caseId, ids));
        await handle.db.delete(caseConsumers).where(inArray(caseConsumers.caseId, ids));
        await handle.db.delete(recallCases).where(inArray(recallCases.id, ids));
      }
      await handle.db.delete(consumerUsers).where(eq(consumerUsers.id, user));
      await handle.db.delete(staffUsers).where(eq(staffUsers.id, actor));
      await handle.db.delete(recallCampaigns).where(eq(recallCampaigns.id, campaign));
      await handle.db.delete(shippingCarriers).where(eq(shippingCarriers.code, carrier));
      if (previousKey === undefined) delete process.env.FIELD_ENCRYPTION_KEY;
      else process.env.FIELD_ENCRYPTION_KEY = previousKey;
      if (previousPepper === undefined) delete process.env.HASH_PEPPER;
      else process.env.HASH_PEPPER = previousPepper;
      await handle.close();
    });
    async function make(
      status: typeof recallCases.$inferSelect.status,
      kind: 'replacement' | 'refund' | 'legacy' | 'none' = 'replacement',
      closedEvent = false,
    ) {
      const c = {
        id: randomUUID(),
        ref: `KOI-${randomBytes(2).toString('hex').toUpperCase()}-${randomBytes(4).toString('hex').toUpperCase()}`,
      };
      cases.push(c);
      await handle.db.insert(recallCases).values({
        id: c.id,
        publicReference: c.ref,
        campaignId: campaign,
        campaignVersionId: version,
        status,
        updatedAt: new Date('2026-01-20T00:00:00Z'),
      });
      const name = await crypto.encrypt('Synthetic'),
        recipient = await crypto.encrypt(email),
        address = await crypto.encrypt('{}');
      await handle.db.insert(caseConsumers).values({
        caseId: c.id,
        keyVersion: name.keyVersion,
        firstNameEncrypted: name.value,
        lastNameEncrypted: name.value,
        emailEncrypted: recipient.value,
        emailLookupHash: await crypto.lookupHash(email),
        addressLookupHash: c.id,
        addressEncrypted: address.value,
        countryCode: 'US',
      });
      if (kind !== 'none')
        await handle.db.insert(caseResolutions).values({
          caseId: c.id,
          requestedType: kind === 'refund' ? 'refund' : 'replacement',
          approvedType: kind === 'refund' ? 'refund' : 'replacement',
          status: 'externally_completed',
          approvedAt: new Date('2026-01-01'),
          approvedByStaffUserId: actor,
          completedAt: new Date(fulfillmentDate),
          completedByStaffUserId: actor,
          ...(kind === 'refund' ? { refundAmountMinor: 1234, currency: 'USD' } : {}),
          ...(kind === 'replacement'
            ? {
                workflowVersion: 'no_return_v1',
                replacementItems: [
                  {
                    lineId: randomUUID(),
                    replacementSku: 'CDM-CMUL-4ML-018-CT-05',
                    replacementName: 'R4 replacement',
                    quantity: 3,
                  },
                ],
                shipmentId: randomUUID(),
                shipmentRevision: 1,
                carrierCode: carrier,
                carrierName: 'R4 carrier',
                trackingNumber: `000R4/${c.id}+?`,
                shippedAt: new Date(shipmentDate),
              }
            : {}),
        });
      if (closedEvent) await closeEvent(c.id);
      return c;
    }
    async function closeEvent(id: string) {
      await handle.db.insert(caseEvents).values({
        caseId: id,
        eventType: 'case.status.transitioned',
        actorType: 'staff',
        actorId: actor,
        data: { previousStatus: 'closure_review', nextStatus: 'closed' },
        occurredAt: new Date(closureDate),
      });
    }
    async function read(c: { ref: string }) {
      const headers = { Authorization: 'Bearer ' + token };
      const detail = await app.request('/v1/consumer-auth/claims/' + c.ref, { headers });
      expect(detail.status).toBe(200);
      const claim = ((await detail.json()) as { claim: Record<string, unknown> }).claim;
      const list = await app.request('/v1/consumer-auth/claims', { headers });
      expect(list.status).toBe(200);
      const claims = ((await list.json()) as { claims: Array<Record<string, unknown>> }).claims;
      expect(claims.find((row) => row.caseRef === c.ref)).toEqual(claim);
      const lookup = await app.request('/v1/case-status-lookups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ caseReference: c.ref, email }),
      });
      expect(lookup.status).toBe(200);
      return {
        claim,
        publicView: (await lookup.json()) as { publicStatus: string; replacement: unknown },
      };
    }
    it.each(['approved', 'closure_review'] as const)(
      'shipped %s remains in progress in account list/detail and public lookup',
      async (status) => {
        const c = await make(status);
        const result = await read(c);
        expect(result.claim.status).toBe('remedy_issued');
        expect(result.publicView.publicStatus).toBe('resolution_in_progress');
        expect(result.claim).not.toHaveProperty('resolutionDate');
        expect(result.claim).not.toHaveProperty('caseClosedAt');
        expect(result.claim.fulfillmentCompletedAt).toBe(fulfillmentDate);
        expect(result.claim.replacement).toEqual(result.publicView.replacement);
        expect(result.claim.replacement).toMatchObject({
          fulfillmentStatus: 'shipped',
          shipment: {
            shippedAt: shipmentDate,
            trackingNumber: `000R4/${c.id}+?`,
            trackingUrl: `https://carrier.example/track?n=${encodeURIComponent(`000R4/${c.id}+?`)}`,
          },
        });
      },
    );
    it('closed replacement uses the real later closure event and keeps shipment date separate', async () => {
      const result = await read(await make('closed', 'replacement', true));
      expect(result.claim).toMatchObject({
        status: 'resolved',
        caseClosedAt: closureDate,
        resolutionDate: closureDate,
        fulfillmentCompletedAt: fulfillmentDate,
      });
      expect(result.publicView.publicStatus).toBe('completed');
      expect(result.claim.replacement).toMatchObject({ shipment: { shippedAt: shipmentDate } });
    });
    it('closed historical records without closure events never borrow fulfillment or updatedAt', async () => {
      const result = await read(await make('closed'));
      expect(result.claim.status).toBe('resolved');
      expect(result.claim).not.toHaveProperty('caseClosedAt');
      expect(result.claim).not.toHaveProperty('resolutionDate');
      expect(result.claim.fulfillmentCompletedAt).toBe(fulfillmentDate);
    });
    it.each(['refund', 'legacy'] as const)(
      'preserves %s fulfillment and independently records later case closure',
      async (kind) => {
        const c = await make('approved', kind);
        const result = await read(c);
        expect(result.claim).toMatchObject({
          status: 'remedy_issued',
          fulfillmentCompletedAt: fulfillmentDate,
        });
        expect(result.claim).not.toHaveProperty('resolutionDate');
        if (kind === 'refund')
          expect(result.claim).toMatchObject({ remedyType: 'refund', refundAmount: 12.34 });
        await handle.db
          .update(recallCases)
          .set({ status: 'closed' })
          .where(eq(recallCases.id, c.id));
        await closeEvent(c.id);
        expect((await read(c)).claim).toMatchObject({
          status: 'resolved',
          caseClosedAt: closureDate,
          fulfillmentCompletedAt: fulfillmentDate,
        });
      },
    );
    it('a closed case with no Resolution is a neutral closure with its actual event date', async () => {
      const result = await read(await make('closed', 'none', true));
      expect(result.claim).toMatchObject({
        status: 'closed',
        caseClosedAt: closureDate,
        resolutionDate: closureDate,
      });
      expect(result.claim).not.toHaveProperty('fulfillmentCompletedAt');
      expect(result.publicView.publicStatus).toBe('closed');
    });
  },
);
