import {
  readdirSync,
  readFileSync,
  mkdtempSync,
  writeFileSync,
  existsSync,
  unlinkSync,
  rmdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const url = new URL(process.env.DATABASE_URL ?? '');
if (
  process.env.RUN_DB_INTEGRATION !== 'true' ||
  !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
  !/(^|[_-])test([_-]|$)/i.test(url.pathname.slice(1))
) {
  throw new Error('CI integration tests require an enabled disposable loopback test database.');
}
const files = readdirSync('tests')
  .filter(
    (name) =>
      /[.-]integration\.test\.ts$/.test(name) &&
      name !== 'neon-pooled-transaction.integration.test.ts',
  )
  .sort();
if (!files.length) throw new Error('No database integration suites discovered.');
const temporary = mkdtempSync(path.join(tmpdir(), 'koi-db-ci-'));
const report = path.join(temporary, 'results.json');
const emptyEnv = path.join(temporary, 'empty.env');
writeFileSync(emptyEnv, '');
const testEnv = { ...process.env, DOTENV_CONFIG_PATH: emptyEnv };
for (const key of Object.keys(testEnv)) {
  if (
    /^(koi_DATABASE_URL|FIELD_ENCRYPTION_KEY|HASH_PEPPER|RESEND_|BLOB_|VERCEL|UPSTASH_|KV_REST_|WEB_REVALIDATE_|NEON_POOLED_|RUN_NEON_|ADMIN_API_KEY|CRON_SECRET)/.test(
      key,
    )
  )
    delete testEnv[key];
}
try {
  const result = spawnSync(
    process.execPath,
    [
      'node_modules/vitest/vitest.mjs',
      'run',
      '--no-file-parallelism',
      '--reporter=default',
      '--reporter=json',
      `--outputFile.json=${report}`,
      ...files.map((name) => `tests/${name}`),
    ],
    { stdio: 'inherit', env: testEnv },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Database integration tests failed.');
  const summary = JSON.parse(readFileSync(report, 'utf8'));
  if (
    summary.numPendingTests ||
    summary.numTodoTests ||
    summary.numTotalTests === 0 ||
    summary.testResults.length !== files.length
  ) {
    throw new Error('Database integration suites were missing, skipped, or pending.');
  }
} finally {
  if (existsSync(report)) unlinkSync(report);
  unlinkSync(emptyEnv);
  rmdirSync(temporary);
}
