import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./run-replacement-jobs.mjs', import.meta.url));
const secret = 'isolated-scheduler-test-secret';
const ok = {
  imports: { claimed: 1, recorded: 1, unchanged: 0, failed: 0 },
  outbox: { claimed: 1, succeeded: 1, failed: 0 },
};
async function check(handler, env = {}) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script], {
        env: {
          ...process.env,
          REPLACEMENT_API_BASE_URL: `http://127.0.0.1:${server.address().port}`,
          CRON_SECRET: secret,
          ...env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', (data) => (output += data));
      child.stderr.on('data', (data) => (output += data));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, output }));
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}
test('invokes the combined worker with auth and reports only safe counts', async () => {
  let calls = 0;
  const result = await check((req, res) => {
    calls++;
    assert.equal(req.url, '/internal/jobs/replacement-fulfillment');
    assert.equal(req.headers.authorization, `Bearer ${secret}`);
    res.end(JSON.stringify({ ...ok, privatePayload: secret }));
  });
  assert.equal(result.code, 0);
  assert.equal(calls, 1);
  assert.ok(!result.output.includes(secret));
  assert.equal(JSON.parse(result.output).outbox.succeeded, 1);
});
test('HTTP 200 with worker failure is a failed scheduler execution', async () => {
  for (const area of ['imports', 'outbox']) {
    const result = await check((_req, res) =>
      res.end(JSON.stringify({ ...ok, [area]: { ...ok[area], failed: 1 } })),
    );
    assert.equal(result.code, 1);
  }
});
test('HTTP errors do not expose provider response bodies', async () => {
  const result = await check((_req, res) => {
    res.statusCode = 503;
    res.end(secret);
  });
  assert.equal(result.code, 1);
  assert.ok(!result.output.includes(secret));
});
test('rejects incomplete worker results', async () => {
  const result = await check((_req, res) => res.end('{}'));
  assert.equal(result.code, 1);
});
test('does not follow redirects with the scheduler credential', async () => {
  let redirected = false;
  const result = await check((req, res) => {
    if (req.url === '/other') redirected = true;
    res.writeHead(302, { Location: '/other' });
    res.end();
  });
  assert.equal(result.code, 1);
  assert.equal(redirected, false);
});
test('rejects insecure remote URLs before making a request', async () => {
  let called = false;
  const result = await check(() => (called = true), {
    REPLACEMENT_API_BASE_URL: 'http://example.invalid',
  });
  assert.equal(result.code, 1);
  assert.equal(called, false);
});
