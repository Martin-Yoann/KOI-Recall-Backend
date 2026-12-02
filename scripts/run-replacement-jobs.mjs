// Invoke once per minute from an external scheduler. Never prints credentials or response bodies.
try {
  const base = process.env.REPLACEMENT_API_BASE_URL;
  const secret = process.env.CRON_SECRET;
  if (!base || !secret) throw new Error('Missing configuration');
  const url = new URL('/internal/jobs/replacement-fulfillment', base);
  if (
    url.username ||
    url.password ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)))
  )
    throw new Error('Use HTTPS for remote job requests');
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${secret}` },
    redirect: 'error',
    signal: AbortSignal.timeout(55000),
  });
  if (!response.ok) throw new Error(`Job request failed with HTTP ${response.status}.`);
  const result = await response.json();
  const counts = (value, keys) => {
    if (!value || !keys.every((key) => Number.isSafeInteger(value[key]) && value[key] >= 0))
      throw new Error('Invalid worker result');
    return Object.fromEntries(keys.map((key) => [key, value[key]]));
  };
  const imports = counts(result.imports, ['claimed', 'recorded', 'unchanged', 'failed']);
  const outbox = counts(result.outbox, ['claimed', 'succeeded', 'failed']);
  console.log(
    JSON.stringify({
      at: new Date().toISOString(),
      imports,
      outbox,
    }),
  );
  if (imports.failed || outbox.failed) throw new Error('Worker reported failures');
} catch {
  console.error(
    'Replacement job did not complete. Check the protected endpoint and scheduler logs.',
  );
  process.exitCode = 1;
}
