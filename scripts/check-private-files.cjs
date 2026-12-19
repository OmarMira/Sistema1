'use strict';
const { execFileSync } = require('node:child_process');
const sha = /^[a-f0-9]{40}$/i;

function privateFileCategory(path) {
  const normalized = path.toLowerCase();
  const name = normalized.split('/').at(-1);
  if (normalized !== '.env.example' && /^\.env(?:$|[._-]|rc$)/.test(name)) return 'environment configuration';
  if (/^(?:\.data|db\/backups|upload)(?:\/|$)/.test(normalized)) return 'private runtime or upload directory';
  if (/\.(?:pem|key|pfx|p12|dump|bak|log)$/.test(name)) return 'key, backup or log';
  return null;
}

function checkPrivateFiles(base, head, cwd = process.cwd()) {
  if (!sha.test(base ?? '') || !sha.test(head ?? '')) throw new Error('Expected two full Git commit IDs.');
  const output = execFileSync('git', [
    'log', '--format=', '--diff-merges=first-parent', '--no-renames', '--diff-filter=ACMRT',
    '--name-only', '-z', base + '..' + head, '--',
  ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
  return [...new Set(output.split('\0').map(privateFileCategory).filter(Boolean))].sort();
}

if (require.main === module) {
  try {
    const categories = checkPrivateFiles(process.argv[2], process.argv[3]);
    if (categories.length) {
      console.error('Private-file check failed: ' + categories.join(', '));
      process.exitCode = 1;
    } else console.log('Private-file check passed for incoming commits.');
  } catch {
    console.error('Private-file check could not inspect the full commit range.');
    process.exitCode = 1;
  }
}
module.exports = { checkPrivateFiles, privateFileCategory };
