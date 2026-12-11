import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { EventEmitter } from 'node:events';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import layout from '@/lib/bank-profiles/boa-standard.json';

// A second, independently terminable caller protects RED as well as GREEN:
// the old synchronous parser must never be probed on Vitest's event loop.
const transpileStarted = performance.now();
const modules: Record<string, string> = {};
for (const name of [
  'bank-profile-onboarding', 'pdf-parser', 'bank-profile-schema', 'api-error',
  'security/bank-profile-regex', 'security/bank-profile-regex-worker',
  'security/bank-profile-parse', 'accounting/civil-date',
]) {
  const file = path.resolve('src/lib', `${name}.ts`);
  if (existsSync(file)) modules[name] = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
}

const transpileMs = Math.round(performance.now() - transpileStarted);
const diagnostics: Array<Record<string, number>> = [];
const activeProbes = new Set<{ cancel: () => Promise<void> }>();

async function cleanupProbes() {
  const results = await Promise.allSettled([...activeProbes].map(probe => probe.cancel()));
  const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
  if (errors.length) throw new AggregateError(errors, 'Probe cleanup failed');
}

afterEach(async context => {
  try {
    await cleanupProbes();
  } finally {
    if (context.task.result?.state === 'fail') console.error('Regex probe phases/resources', diagnostics);
    diagnostics.length = 0;
    vi.useRealTimers();
  }
});

async function probe(action: string, config = layout, mode = 'stored') {
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const realRequire = require('node:module').createRequire(workerData.root);
    let writes = 0, ai = 0, ticks = 0;
    const phaseStart = performance.now();
    let loadMs = 0, innerCreated = 0, innerActive = 0, innerPeak = 0;
    const nativeThreads = realRequire('node:worker_threads');
    class CountedWorker extends nativeThreads.Worker {
      constructor(...args) {
        super(...args);
        innerCreated++; innerActive++;
        innerPeak = Math.max(innerPeak, innerActive);
        this.once('exit', () => { innerActive--; });
      }
    }
    const cache = {};
    const profile = { id: 'synthetic', bankId: 'synthetic', bankName: 'Synthetic',
      fingerprints: ['Synthetic'], isActive: true, requiresReview: false,
      config: workerData.config, createdAt: new Date(0), updatedAt: new Date(0) };
    const item = (str, x, y, width = 60) => ({ str, transform: [1,0,0,1,x,y], width, height: 10 });
    const items = [item('Synthetic',30,760), item('01/01/2026 to 01/31/2026',30,740),
      item('Beginning balance $100.00',30,720), item('Ending balance $75.00',30,700),
      item('a'.repeat(40)+'!',30,680),
      item('01/02/2026',30,660), item('Deposit example',150,660), item('50.00',530,660),
      item('01/03/2026',30,640), item('Payment example',150,640), item('-75.00',530,640)];
    const mocks = {
      logger: { logger: { info(){}, warn(){}, error(){} } },
      db: { db: { auditLog: { create(){ writes++; } } } },
      guardrails: { containsStatementInstruction: () => false },
      'llm-output-validator': { validateLlmOutput: () => [] },
      'bank-profile-service': { getAllActiveProfiles: async () => workerData.mode === 'learned' ? [] : [profile] },
      'import-ai-client': { requestImportProfile: async () => { ai++; return JSON.stringify({
        bankName:'Synthetic', fingerprints:['Synthetic','alpha','beta'], config: workerData.config
      }); } },
      'pdfjs-dist/legacy/build/pdf.mjs': { GlobalWorkerOptions: {}, getDocument: () => ({
        promise: Promise.resolve({ numPages: 1, getPage: async () => ({
          getViewport: () => ({width:612}), getTextContent: async () => ({items})
        }) })
      }) },
    };
    let broken = workerData.mode.startsWith('worker-');
    function load(id, from = '') {
      if (id === 'node:worker_threads' && broken) return { Worker: class extends require('node:events').EventEmitter {
        constructor(...args) {
          super();
          if (!broken) return new (realRequire('node:worker_threads').Worker)(...args);
          if (workerData.mode === 'worker-create') throw Error('private pattern data');
          if (workerData.mode !== 'worker-startup') setImmediate(() => {
            if (workerData.mode === 'worker-error') this.emit('error', Error('private pattern data'));
            else this.emit('exit', 0);
          });
        }
        terminate() { return Promise.resolve(0); }
      } };
      if (id === 'node:worker_threads') return { ...nativeThreads, Worker: CountedWorker };
      if (id.startsWith('node:') || ['crypto','path','url'].includes(id)) return realRequire(id);
      let name = id.startsWith('@/lib/') ? id.slice(6) :
        id.startsWith('.') ? require('node:path').posix.normalize(require('node:path').posix.join(from, id)) : id;
      if (mocks[name]) return mocks[name];
      if (!workerData.modules[name]) return realRequire(id);
      if (cache[name]) return cache[name].exports;
      const module = { exports: {} }; cache[name] = module;
      const loadStarted = performance.now();
      new Function('require','module','exports',workerData.modules[name])(
        child => load(child, require('node:path').posix.dirname(name)), module, module.exports);
      // Cumulative loader time may include nested loads; diagnostic only.
      loadMs += performance.now() - loadStarted;
      return module.exports;
    }
    const timer = setInterval(() => { ticks++; }, 10);
    (async () => {
      let result, error;
      try {
        if (workerData.action === 'validate') {
          result = await load('./bank-profile-onboarding').validateRegex('(a+)+$', 'anchor');
        } else if (workerData.action === 'valid') {
          const validate = load('./bank-profile-onboarding').validateRegex;
          const { validateProfileRegexTasks } = load('./security/bank-profile-regex');
          const patterns = ['^\\\\d{2}/\\\\d{2}/\\\\d{4}$', '^\\\\$([0-9,]+\\\\.\\\\d{2})$', 'Account:\\\\s*(\\\\d+)'];
          // Real batch and public single API share the two-worker admission cap.
          // The date and account patterns need not match the validation samples.
          await Promise.all([
            validateProfileRegexTasks(patterns.map(source => ({ source, flags: '' }))),
            validate(patterns[0], 'synthetic'),
          ]);
          result = 'valid';
        } else if (workerData.action === 'operational') {
          const { matchProfileRegexes: match, BANK_PROFILE_REGEX_LIMITS: limits } = load('./security/bank-profile-regex');
          const valid = [{ source: '^ok$', flags: '', texts: ['ok', 'no'] }];
          const hostile = [{ source: '(a+)+$', flags: '', texts: ['a'.repeat(40)+'!'] }];
          const code = async promise => { try { await promise; return 'accepted'; } catch (e) { return e.code; } };
          const codes = [];
          if (workerData.mode === 'busy') {
            const first = code(match(hostile)), second = code(match(hostile));
            codes.push(await code(match(valid)), ...await Promise.all([first, second]));
          } else if (workerData.mode === 'cancel') {
            const controller = new AbortController();
            const pending = code(match(hostile, controller.signal));
            setTimeout(() => controller.abort(), 50);
            codes.push(await pending, await code(match(valid, controller.signal)));
          } else if (workerData.mode === 'limits') {
            codes.push(await code(match([{ source:'('.repeat(limits.patternChars+1), flags:'', texts:[] }])));
            codes.push(await code(match(Array.from({length:limits.patterns+1}, () => valid[0]))));
            codes.push(await code(match([{ source:'.', flags:'', texts:Array(limits.evaluations+1).fill('') }])));
            codes.push(await code(match([{ source:'.', flags:'', texts:['x'.repeat(limits.inputChars+1)] }])));
            codes.push(await code(match([{ source:'([\\\\s\\\\S]*)', flags:'', texts:['x'.repeat(limits.resultChars/2+1)] }])));
          } else if (workerData.mode === 'invalid') {
            codes.push(await code(match([{ source:'(private-pattern', flags:'', texts:['private-account'] }])));
          } else {
            codes.push(await code(match(valid)));
          }
          // Failures must release admission; return to actual native workers.
          broken = false;
          result = { codes, healthy: await match(valid) };
        } else if (workerData.action === 'inference') {
          result = await load('./bank-profile-onboarding').createProfileFromPdf({
            fullText: 'Synthetic', pageWidth: 612, blocksWithCoordinates: [], firstPageSample: 'Synthetic'
          }, 'synthetic-company');
        } else {
          result = await load('./pdf-parser').parsePDF(Buffer.from('synthetic'), {
            companyId: 'synthetic-company', userId: 'synthetic-user',
            ...(workerData.mode === 'approved' ? { approvedProfile: profile } : {})
          });
        }
      } catch (e) { error = { code: e.code, message: e.message }; }
      clearInterval(timer);
      parentPort.postMessage({ result, error, writes, ai, ticks, diagnostics: {
        workerMs: Math.round(performance.now() - phaseStart), loadMs: Math.round(loadMs),
        innerCreated, innerActive, innerPeak,
      } });
    })().catch(e => { throw e; });
  `, { eval: true, workerData: { action, config, mode, modules, root: createRequire(import.meta.url).resolve('typescript') } });
  return watchProbe(worker);
}

function watchProbe(worker: Pick<Worker, 'on' | 'off' | 'terminate'>, signal?: AbortSignal) {
  const started = performance.now();
  const phases = { transpileMs, outerMs: 0, terminationMs: 0, outerCreated: 1 };
  if (diagnostics.length < 32) diagnostics.push(phases);
  let finishing = false;
  let cleanup: Promise<void> | undefined;
  let resolve!: (value: any) => void;
  let reject!: (error: unknown) => void;
  const result = new Promise<any>((yes, no) => { resolve = yes; reject = no; });
  // A timed-out test may no longer await its result. Cleanup still reports errors.
  void result.catch(() => {});
  const registration = { cancel: () => finish({ cancelled: true }) };
  const finish = (value?: any, error?: unknown): Promise<void> => {
    if (finishing) return cleanup!;
    finishing = true;
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
    worker.off('message', message);
    worker.off('exit', exit);
    phases.outerMs = Math.round(performance.now() - started);
    const terminationStarted = performance.now();
    // Keep the guarded error listener until termination completes: late errors
    // must neither resettle the result nor become unhandled EventEmitter errors.
    cleanup = Promise.resolve().then(() => worker.terminate()).then(() => {
      if (error) reject(error);
      else resolve(value);
    }, failure => {
      reject(failure);
      throw failure;
    }).finally(() => {
      phases.terminationMs = Math.round(performance.now() - terminationStarted);
      worker.off('error', workerError);
      activeProbes.delete(registration);
    });
    return cleanup;
  };
  const settle = (value?: any, error?: unknown) => { void finish(value, error).catch(() => {}); };
  const message = (value: any) => {
    // Fixed numeric fields only; never log profiles, source text or patterns.
    if (value?.diagnostics && diagnostics.length < 32) {
      const { workerMs, loadMs, innerCreated, innerActive, innerPeak } = value.diagnostics;
      diagnostics.push({ workerMs, loadMs, innerCreated, innerActive, innerPeak });
    }
    settle(value);
  };
  const workerError = (error: Error) => settle(undefined, error);
  const exit = (code: number) => settle(undefined, new Error(`Probe exited without a result (${code})`));
  const abort = () => settle({ cancelled: true });
  const timeout = setTimeout(() => settle({ watchdog: true }), 7000);
  activeProbes.add(registration);
  worker.on('message', message);
  worker.on('error', workerError);
  worker.on('exit', exit);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  return result;
}

function fakeProbeWorker(terminate = async () => 0) {
  return Object.assign(new EventEmitter(), { terminate: vi.fn(terminate) });
}

function expectReleased(worker: ReturnType<typeof fakeProbeWorker>) {
  expect(worker.terminate).toHaveBeenCalledTimes(1);
  expect(worker.eventNames()).toEqual([]);
  expect(activeProbes.size).toBe(0);
}

describe('probe lifecycle', () => {
  it('terminates exactly once when a message races an error', async () => {
    const worker = fakeProbeWorker();
    const pending = watchProbe(worker);
    worker.emit('message', { result: 'first' });
    worker.emit('error', new Error('late failure'));
    worker.emit('message', { result: 'late' });
    worker.emit('exit', 0);
    expect(await pending).toEqual({ result: 'first' });
    await cleanupProbes();
    expectReleased(worker);
  });
  it.each([0, 1])('rejects unexpected exit %s without waiting for the watchdog', async code => {
    const worker = fakeProbeWorker();
    const pending = watchProbe(worker);
    worker.emit('exit', code);
    await expect(pending).rejects.toThrow(`Probe exited without a result (${code})`);
    await cleanupProbes();
    expectReleased(worker);
  });
  it('rejects worker errors and releases resources', async () => {
    const worker = fakeProbeWorker();
    const pending = watchProbe(worker);
    worker.emit('error', new Error('synthetic failure'));
    await expect(pending).rejects.toThrow('synthetic failure');
    await cleanupProbes();
    expectReleased(worker);
  });
  it.each([false, true])('handles abort, including already aborted: %s', async alreadyAborted => {
    const worker = fakeProbeWorker();
    const controller = new AbortController();
    if (alreadyAborted) controller.abort();
    const pending = watchProbe(worker, controller.signal);
    controller.abort();
    expect(await pending).toEqual({ cancelled: true });
    await cleanupProbes();
    expectReleased(worker);
  });
  it('awaits termination during lifecycle cleanup and ignores late events', async () => {
    let terminate!: (code: number) => void;
    const worker = fakeProbeWorker(() => new Promise<number>(resolve => { terminate = resolve; }));
    const pending = watchProbe(worker);
    const cleanup = cleanupProbes();
    await Promise.resolve();
    expect(activeProbes.size).toBe(1);
    worker.emit('message', { result: 'too late' });
    worker.emit('error', new Error('late failure'));
    terminate(0);
    await cleanup;
    expect(await pending).toEqual({ cancelled: true });
    expectReleased(worker);
  });
  it('reports termination failure through both result and lifecycle cleanup', async () => {
    const worker = fakeProbeWorker(async () => { throw new Error('termination failed'); });
    const pending = watchProbe(worker);
    const cleanup = cleanupProbes();
    await expect(pending).rejects.toThrow('termination failed');
    await expect(cleanup).rejects.toThrow('Probe cleanup failed');
    expectReleased(worker);
  });
  it('retains the 7000ms watchdog and removes its timer after termination', async () => {
    vi.useFakeTimers();
    const worker = fakeProbeWorker();
    const pending = watchProbe(worker);
    await vi.advanceTimersByTimeAsync(6999);
    expect(worker.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ watchdog: true });
    await cleanupProbes();
    expectReleased(worker);
    expect(vi.getTimerCount()).toBe(0);
  });
  let abandoned: ReturnType<typeof fakeProbeWorker>;
  let abandonedResult: Promise<any>;
  it('registers unfinished work for the actual afterEach hook', () => {
    abandoned = fakeProbeWorker();
    abandonedResult = watchProbe(abandoned);
    expect(activeProbes.size).toBe(1);
  });
  it('starts the next test only after the previous probe has terminated', async () => {
    expect(await abandonedResult).toEqual({ cancelled: true });
    expectReleased(abandoned);
  });
});

function hostile(field: string) {
  const config = structuredClone(layout) as any;
  if (field === 'anchor') config.rules.anchor.regex = '(a+)+$';
  else if (field === 'metadata') config.rules.metadata.accountNumber = [{ regex: '(a+)+$', captureGroup: 1 }];
  else if (field === 'continuationMarkers' || field === 'totalLinePatterns') config.rules[field] = ['(a+)+$'];
  else config.rules[field] = '(a+)+$';
  return config;
}

function expectStopped(outcome: any, ai = 0) {
  expect(outcome.watchdog).not.toBe(true);
  expect(outcome.error).toMatchObject({ code: 'BANK_PROFILE_REGEX_TIMEOUT' });
  expect(outcome.error.message).not.toContain('aaaa');
  expect(outcome.result).toBeUndefined();
  expect(outcome.writes).toBe(0);
  expect(outcome.ai).toBe(ai);
  expect(outcome.ticks).toBeGreaterThan(0);
}

describe('native profile regex containment with an external watchdog', () => {
  it('accepts valid date, amount and metadata patterns without requiring sample matches', async () => {
    const outcome = await probe('valid');
    expect(outcome.error).toBeUndefined();
    expect(outcome.result).toBe('valid');
    expect(outcome.diagnostics).toMatchObject({ innerCreated: 2, innerActive: 0, innerPeak: 2 });
    expect(outcome.writes).toBe(0);
    expect(outcome.ai).toBe(0);
  });
  it('rejects catastrophic validation while its caller event loop stays responsive', async () => {
    expectStopped(await probe('validate'));
  }, 10000);
  it('validates inferred continuation markers without retrying AI or storing a proposal', async () => {
    expectStopped(await probe('inference', hostile('continuationMarkers')), 1);
  }, 10000);
  it.each(['stored', 'approved', 'learned'])('stops %s profile parsing before transactions or writes and without AI retry', async mode => {
    expectStopped(await probe('parse', hostile('continuationMarkers'), mode), mode === 'learned' ? 1 : 0);
  }, 10000);
  it.each(['anchor', 'metadata', 'stopSectionRegex', 'sectionContinuationRegex', 'totalLinePatterns'])(
    'contains native matching for %s on actual document input', async field => {
      expectStopped(await probe('parse', hostile(field)));
    }, 10000);
  it.each([
    ['busy', ['BUSY', 'TIMEOUT', 'TIMEOUT']],
    ['cancel', ['CANCELLED', 'CANCELLED']],
    ['limits', ['LIMIT', 'LIMIT', 'LIMIT', 'LIMIT', 'LIMIT']],
    ['invalid', ['INVALID']],
    ['worker-create', ['WORKER']],
    ['worker-error', ['WORKER']],
    ['worker-exit', ['WORKER']],
    ['worker-startup', ['TIMEOUT']],
  ])('cleans up %s failures and admits subsequent work', async (mode, reasons) => {
    const outcome = await probe('operational', layout, mode as string);
    expect(outcome.watchdog).not.toBe(true);
    expect(outcome.error).toBeUndefined();
    expect(outcome.result).toEqual({
      codes: (reasons as string[]).map(reason => `BANK_PROFILE_REGEX_${reason}`),
      healthy: [[['ok'], null]],
    });
    expect(outcome.writes).toBe(0);
    expect(outcome.ai).toBe(0);
  }, 10000);
});
