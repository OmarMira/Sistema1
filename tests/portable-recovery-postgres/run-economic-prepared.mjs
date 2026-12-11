#!/usr/bin/env node
// Windows PG16 proof; never uses an ambient URL, PostgreSQL service, or .env.
// Usage: node tests/portable-recovery-postgres/run-economic-prepared.mjs
import { spawnSync } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const bin = path.join(root, 'installer/windows/.cache/postgres16/verified/pgsql/bin');
const database = 'accountexpress_bootstraptest';
const token = randomBytes(16).toString('hex');
const owner = `economic_${token}`;
const password = randomBytes(24).toString('hex');

function run(exe, args, { env, input, inherit = false, stdio, timeout = 120_000 } = {}) {
  const result = spawnSync(exe, args, {
    cwd: root, env, input, encoding: 'utf8', windowsHide: true, timeout,
    stdio: stdio ?? (inherit ? 'inherit' : [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']),
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(exe)} ${args[0]} exited ${result.status}: ${result.stderr?.trim() ?? ''}`);
  return result.stdout?.trim() ?? '';
}

// Bind-check a randomly selected nonstandard loopback port; a later takeover
// still cannot pass the random SCRAM credentials and cluster identity proof.
async function selectPort() {
  for (let attempt = 0; attempt < 10; attempt++) {
    const port = randomInt(49152, 65536);
    const available = await new Promise(resolve => {
      const socket = net.createServer();
      socket.once('error', () => resolve(false));
      socket.listen({ host: '127.0.0.1', port, exclusive: true }, () => socket.close(error => resolve(!error)));
    });
    if (available) return port;
  }
  throw new Error('No disposable loopback port available');
}

async function main() {
  if (process.platform !== 'win32') throw new Error('This runner requires the verified Windows PostgreSQL 16 tools');
  const port = await selectPort();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'economic-prepared-'));
  const data = path.join(scratch, 'cluster');
  const runtime = path.join(scratch, 'runtime');
  const marker = path.join(scratch, 'owner');
  const pwFile = path.join(scratch, 'pg-password');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(SYSTEMROOT|WINDIR|COMSPEC|PATH|PATHEXT|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(name)));
  Object.assign(env, { TEMP: scratch, TMP: scratch, TMPDIR: scratch, PGCONNECT_TIMEOUT: '4' });
  const pg = (exe, args, options) => run(path.join(bin, `${exe}.exe`), args, { env, ...options });
  const psql = (db, sql) => pg('psql', ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1',
    '-h', '127.0.0.1', '-p', String(port), '-U', owner, '-d', db],
  { env: { ...env, PGPASSWORD: password, PGCLIENTENCODING: 'UTF8' }, input: sql });
  const check = (db) => {
    const [directory, boundPort, listen, name, user, dbOwner, instance, version] = psql(db, `
      SHOW data_directory;
      SHOW port;
      SHOW listen_addresses;
      SELECT current_database(), current_user, pg_get_userbyid(datdba)
      FROM pg_database WHERE datname = current_database();
      SHOW economic_prepared.owner;
      SHOW server_version_num;`).split(/\r?\n|\|/);
    if (!directory || fs.realpathSync(directory) !== fs.realpathSync(data) || boundPort !== String(port) ||
        listen !== '127.0.0.1' || name !== db || user !== owner || dbOwner !== owner || instance !== token ||
        !/^16\d{4}$/.test(version ?? '') || fs.readFileSync(marker, 'utf8') !== token) {
      throw new Error('Disposable cluster/database ownership check failed');
    }
  };

  let startAttempted = false;
  try {
    fs.writeFileSync(marker, token, { flag: 'wx' });
    fs.writeFileSync(pwFile, `${password}\n`, { flag: 'wx', mode: 0o600 });
    fs.mkdirSync(runtime);
    pg('initdb', ['-D', data, '-U', owner, `--pwfile=${pwFile}`, '--auth=scram-sha-256', '--encoding=UTF8', '--no-locale']);
    fs.unlinkSync(pwFile);
    fs.appendFileSync(path.join(data, 'postgresql.conf'), `\nlisten_addresses = '127.0.0.1'\nport = ${port}\neconomic_prepared.owner = '${token}'\n`);
    startAttempted = true;
    // Windows' postmaster can inherit pg_ctl's output pipe, preventing the
    // synchronous parent from seeing EOF until the server itself stops.
    const startupLog = path.join(scratch, 'pg-ctl.log');
    const fd = fs.openSync(startupLog, 'wx');
    try {
      pg('pg_ctl', ['start', '-D', data, '-l', path.join(scratch, 'postgres.log'), '-w', '-t', '45'],
        { stdio: ['ignore', fd, fd], timeout: 55_000 });
    } catch (error) {
      console.error(fs.readFileSync(startupLog, 'utf8'));
      throw error;
    } finally {
      fs.closeSync(fd);
    }
    check('postgres');
    psql('postgres', `CREATE DATABASE ${database} OWNER ${owner};`);
    check(database);
    console.log(`Verified owned PostgreSQL 16 cluster: ${data}; 127.0.0.1:${port}/${database}`);

    const files = run('git', ['ls-files', '--', 'prisma/migrations/*/migration.sql']).split(/\r?\n/).sort();
    if (!files.length || files.some(file => !/^prisma\/migrations\/[\w-]+\/migration\.sql$/.test(file))) {
      throw new Error('Expected checked-in migration paths');
    }
    for (const file of files) {
      // Read checked-in SQL, not a modified working-tree copy.
      psql(database, run('git', ['show', `HEAD:${file}`]) + '\n');
    }
    check(database);
    console.log(`Applied ${files.length} checked-in schema files`);

    run(process.execPath, [path.join(root, 'node_modules/vitest/vitest.mjs'), 'run',
      '--config', path.join(here, 'vitest.config.mts'), 'economic-prepared.pg.test.ts'], {
      inherit: true, timeout: 240_000,
      env: { ...env, NODE_ENV: 'test', ACCOUNTEXPRESS_DATA_DIR: runtime,
        DATABASE_URL: `postgresql://${owner}:${password}@127.0.0.1:${port}/${database}?connection_limit=6`,
        HMAC_SECRET: randomBytes(32).toString('hex'), ECONOMIC_PREPARED_PG_OWNER: token,
        ECONOMIC_PREPARED_PG_DATA: data },
    });
  } finally {
    // Never stop a service by port or name. Only use pg_ctl against our unique
    // data directory after checking the marker and its resolved path.
    if (startAttempted) {
      if (fs.readFileSync(marker, 'utf8') !== token || path.dirname(fs.realpathSync(data)) !== fs.realpathSync(scratch)) {
        throw new Error(`Refusing to stop an unverified cluster: ${scratch}`);
      }
      if (fs.existsSync(path.join(data, 'postmaster.pid'))) {
        pg('pg_ctl', ['stop', '-D', data, '-m', 'fast', '-w', '-t', '45']);
      }
    }
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
    console.log('Disposable cluster stopped and scratch removed');
  }
}

await main();
