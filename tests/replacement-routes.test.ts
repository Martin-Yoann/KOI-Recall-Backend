import { z } from 'zod';
import { deliveryContactSchema } from '../src/contracts/replacement-fulfillment.js';
import { describe, it, expect, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { createPlaceholderRegistry } from '../src/composition.js';
import { loadConfig } from '../src/config/env.js';
import type { StaffService } from '../src/modules/staff/service.js';
import type { ReplacementFulfillmentService } from '../src/modules/replacement-fulfillment/service.js';
function fixture(permissions: string[], owner = false) {
  const registry = createPlaceholderRegistry();
  const list = vi.fn().mockResolvedValue({ items: [], total: 0 });
  const exp = vi.fn().mockResolvedValue('csv');
  const update = vi.fn().mockResolvedValue({});
  registry.services.replacements = {
    list,
    update,
    export: exp,
    carriers: vi.fn().mockResolvedValue([]),
    saveCarrier: vi.fn().mockResolvedValue({}),
  } as unknown as ReplacementFulfillmentService;
  registry.services.staff = {
    resolveSession: (token: string) =>
      Promise.resolve(
        token === 'valid'
          ? {
              userId: 'staff',
              sessionId: 'session',
              role: 'ADMIN',
              displayName: 'Staff',
              email: 'staff@example.invalid',
              expiresAt: '2099-01-01',
              permissions,
              isOwner: owner,
            }
          : null,
      ),
    touchSession: async () => {},
  } as unknown as StaffService;
  registry.services.audit = { record: vi.fn().mockResolvedValue(undefined) } as never;
  const app = createApp({
    registry,
    config: loadConfig({
      APP_ENV: 'local',
      CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
      CRON_SECRET: 'test-cron-secret',
    }),
  });
  return { app, list, exp, update };
}
describe('replacement route authentication and permissions', () => {
  it('runs the staff auth middleware before the new handlers', async () => {
    const { app, list } = fixture(['case.queue.read']);
    const response = await app.request('/admin/replacements', {
      headers: { Authorization: 'Bearer valid' },
    });
    expect(response.status).toBe(200);
    expect(list).toHaveBeenCalledOnce();
  });
  it('never executes a request without an authenticated session', async () => {
    const { app, list } = fixture(['case.queue.read']);
    expect((await app.request('/admin/replacements')).status).toBe(401);
    expect(list).not.toHaveBeenCalled();
  });
  it('requires both export and raw PII permissions', async () => {
    const { app, exp } = fixture(['replacement.export']);
    const response = await app.request('/admin/replacements/export', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(403);
    expect(exp).not.toHaveBeenCalled();
  });
  it('returns validation errors for malformed replacement input', async () => {
    const { app } = fixture(['replacement.export', 'case.detail.read_pii_raw']);
    const response = await app.request('/admin/replacements/export', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid', 'Content-Type': 'application/json' },
      body: '{"unknown":true}',
    });
    expect(response.status).toBe(422);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
  });
  it('protects the import worker with the cron secret', async () => {
    const { app } = fixture([]);
    expect((await app.request('/internal/jobs/replacement-imports')).status).toBe(401);
  });
  it('does not let a delegated staff.manage grant edit global carriers', async () => {
    const { app } = fixture(['staff.manage']);
    const response = await app.request('/admin/shipping-carriers', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(403);
  });
});

describe('R6 safe replacement validation responses', () => {
  const headers = { Authorization: 'Bearer valid', 'Content-Type': 'application/json' };
  const path = '/admin/cases/REF/resolution/delivery-contact';
  const reason = 'Consumer confirmed the corrected delivery contact.';
  it.each([
    { contact: {}, expectedVersion: 1 },
    { contact: {}, expectedVersion: 1, reason: 'short' },
    { contact: {}, expectedVersion: '1', reason },
    { contact: {}, expectedVersion: 0, reason },
    { expectedVersion: 1, reason },
    { contact: 'PRIVATE_ADDRESS_SECRET_TOKEN', expectedVersion: 1, reason },
    { contact: { firstName: 'PRIVATE_ADDRESS_SECRET_TOKEN' }, expectedVersion: 1, reason },
  ])('returns safe 422 for invalid delivery input %#', async (body) => {
    const { app, update } = fixture(['replacement.shipment.write', 'case.detail.read_pii_raw']);
    update.mockImplementation((_ref, input: { contact: unknown }) =>
      deliveryContactSchema.parse(input.contact),
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await app.request(path, {
        method: 'PUT',
        headers,
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(422);
      expect(response.headers.get('content-type')).toContain('application/problem+json');
      const problem: unknown = await response.json();
      expect(problem).toMatchObject({
        status: 422,
        type: expect.stringMatching(/\/validation-error$/) as unknown,
        requestId: response.headers.get('x-request-id'),
      });
      expect(JSON.stringify(problem)).not.toContain('PRIVATE_ADDRESS_SECRET_TOKEN');
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
  it.each([
    ['/admin/replacements?page=0', 'GET', undefined, ['case.queue.read']],
    ['/admin/replacements/REF/shipment', 'POST', {}, ['replacement.shipment.write']],
    ['/admin/replacement-shipment-imports/preview', 'POST', {}, ['replacement.shipment.write']],
    [
      '/admin/replacement-shipment-imports/not-a-uuid',
      'GET',
      undefined,
      ['replacement.shipment.write'],
    ],
    ['/admin/shipping-carriers', 'POST', {}, ['staff.manage']],
  ] as const)('validates new endpoint %s consistently', async (url, method, body, permissions) => {
    const { app } = fixture([...permissions], true);
    const response = await app.request(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(response.status).toBe(422);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    expect(await response.json()).toMatchObject({
      type: expect.stringMatching(/\/validation-error$/) as unknown,
      requestId: expect.any(String) as unknown,
    });
  });
  it.each([
    new Error('PRIVATE_ADDRESS_SECRET_TOKEN'),
    new TypeError('PRIVATE_ADDRESS_SECRET_TOKEN'),
  ])('keeps genuine failures at 500 without leaking diagnostics', async (error) => {
    const { app, update } = fixture(['replacement.shipment.write', 'case.detail.read_pii_raw']);
    update.mockRejectedValue(error);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await app.request(path, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ contact: {}, expectedVersion: 1, reason }),
      });
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain('PRIVATE_ADDRESS_SECRET_TOKEN');
      expect(log).toHaveBeenCalledOnce();
      expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE_ADDRESS_SECRET_TOKEN');
      expect(JSON.stringify(log.mock.calls)).toContain('requestId');
    } finally {
      log.mockRestore();
    }
  });
});

describe('replacement quantity approval and contact validation', () => {
  const body = {
    items: [
      {
        lineId: '00000000-0000-4000-8000-000000000001',
        replacementSku: 'SKU',
        replacementName: 'Product',
        quantity: 2,
      },
    ],
    expectedVersion: 1,
    reason: 'Reviewer confirmed two eligible units.',
  };
  const headers = { Authorization: 'Bearer valid', 'Content-Type': 'application/json' };
  it('rejects shipment-only staff before executing quantity updates', async () => {
    const { app, update } = fixture(['replacement.shipment.write']);
    expect(
      (
        await app.request('/admin/cases/REF/resolution/replacement-items', {
          method: 'PUT',
          headers,
          body: JSON.stringify(body),
        })
      ).status,
    ).toBe(403);
    expect(update).not.toHaveBeenCalled();
  });
  it('lets a reviewer confirm quantities and requires a meaningful reason', async () => {
    const { app, update } = fixture(['case.status.transition']);
    const path = '/admin/cases/REF/resolution/replacement-items';
    const invalid = await app.request(path, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ ...body, reason: 'short' }),
    });
    expect(invalid.status).toBe(422);
    expect(update).not.toHaveBeenCalled();
    expect(
      (await app.request(path, { method: 'PUT', headers, body: JSON.stringify(body) })).status,
    ).toBe(200);
    expect(update).toHaveBeenCalledOnce();
  });
  it.each(['route', 'service'])(
    'returns problem+json for invalid contact at the %s layer',
    async (layer) => {
      const { app, update } = fixture(['replacement.shipment.write', 'case.detail.read_pii_raw']);
      if (layer === 'service')
        update.mockImplementation(() => z.object({ address: z.string() }).parse({}));
      const response = await app.request('/admin/cases/REF/resolution/delivery-contact', {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          contact: {},
          expectedVersion: 1,
          reason: layer === 'route' ? 'short' : 'Consumer confirmed a corrected address.',
        }),
      });
      expect(response.status).toBe(422);
      expect(response.headers.get('content-type')).toContain('application/problem+json');
      expect(await response.json()).toMatchObject({
        status: 422,
        title: 'Invalid Request',
        requestId: expect.any(String) as unknown,
      });
    },
  );
});
