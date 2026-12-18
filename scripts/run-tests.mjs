import { spawnSync } from 'node:child_process';

const compiled = process.argv.includes('--compiled');
const result = spawnSync(process.execPath, ['--test', 'test/**/*.test.ts'], {
  stdio: 'inherit', env: { ...process.env, IBE_TEST_COMPILED: compiled ? '1' : '0' },
});

if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
