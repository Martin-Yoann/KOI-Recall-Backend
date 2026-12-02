// Invoke once per minute from an external scheduler. Never prints the secret.
const base = process.env.REPLACEMENT_API_BASE_URL;
const secret = process.env.CRON_SECRET;
if (!base || !secret) throw new Error('REPLACEMENT_API_BASE_URL and CRON_SECRET are required.');
const url = new URL('/internal/jobs/replacement-fulfillment', base);
if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(url.hostname))
  throw new Error('Use HTTPS for remote job requests.');
try {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${secret}` },
    signal: AbortSignal.timeout(55000),
  });
  if (!response.ok) throw new Error(`Job request failed with HTTP ${response.status}.`);
  const result = await response.json();
  console.log(
    JSON.stringify({
      at: new Date().toISOString(),
      imports: result.imports,
      outbox: result.outbox,
    }),
  );
} catch {
  console.error(
    'Replacement job did not complete. Check the protected endpoint and scheduler logs.',
  );
  process.exitCode = 1;
}
