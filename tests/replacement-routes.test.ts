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
  registry.services.replacements = {
    list,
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
  return { app, list, exp };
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
