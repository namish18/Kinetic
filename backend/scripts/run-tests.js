import { spawnSync } from 'node:child_process';

// Execute all suites even when an earlier suite fails, while preserving failure.
const commands = [
    ['scripts/run-node-tests.js'],
    ['--experimental-vm-modules', 'node_modules/jest/bin/jest.js', '--runInBand', '--roots', 'tests', '--testPathIgnorePatterns', 'tests/webhook.test.js'],
    ['--test', 'integration/api.test.js'],
];
let failed = false;
for (const args of commands) {
    const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
    if (result.error) console.error(result.error.message);
    failed ||= result.status !== 0;
}
process.exit(failed ? 1 : 0);
