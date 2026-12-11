import { Worker } from 'node:worker_threads';
import { AppError } from '../api-error';
import {
  BANK_PROFILE_REGEX_WORKER_SOURCE,
  type ProfileRegexTask,
  type ProfileRegexMatches,
} from './bank-profile-regex-worker';

// Engineering budgets, not bank rules. Over-budget input is rejected intact.
export const BANK_PROFILE_REGEX_LIMITS = Object.freeze({
  workers: 2,
  startupMs: 2000,
  executionMs: 250,
  patterns: 128,
  patternChars: 8192,
  evaluations: 100000,
  inputChars: 8 * 1024 * 1024,
  resultChars: 8 * 1024 * 1024,
  oldGenerationMb: 64,
  youngGenerationMb: 16,
  stackMb: 4,
});

export class BankProfileRegexError extends AppError {
  constructor(reason: 'TIMEOUT' | 'BUSY' | 'LIMIT' | 'INVALID' | 'WORKER' | 'CANCELLED') {
    super(422, 'No se pudo leer el perfil bancario de forma segura. Revisá el perfil antes de volver a importar.', `BANK_PROFILE_REGEX_${reason}`);
  }
}

let activeWorkers = 0;

/** Only native matching runs here. Deadlines live on the responsive caller. */
export async function matchProfileRegexes(
  tasks: ProfileRegexTask[],
  signal?: AbortSignal,
): Promise<ProfileRegexMatches> {
  const limits = BANK_PROFILE_REGEX_LIMITS;
  if (signal?.aborted) throw new BankProfileRegexError('CANCELLED');
  let chars = 0;
  let evaluations = 0;
  if (tasks.length > limits.patterns) throw new BankProfileRegexError('LIMIT');
  for (const task of tasks) {
    if (task.source.length > limits.patternChars) throw new BankProfileRegexError('LIMIT');
    chars += task.source.length;
    evaluations += task.texts.length;
    for (const text of task.texts) {
      chars += text.length;
      if (chars > limits.inputChars) throw new BankProfileRegexError('LIMIT');
    }
    if (evaluations > limits.evaluations) throw new BankProfileRegexError('LIMIT');
  }
  // No queue: overload cannot retain arbitrarily many documents in memory.
  if (activeWorkers >= limits.workers) throw new BankProfileRegexError('BUSY');
  activeWorkers++;
  let worker: Worker;
  try {
    worker = new Worker(BANK_PROFILE_REGEX_WORKER_SOURCE, {
      eval: true,
      env: {},
      execArgv: [],
      resourceLimits: {
        maxOldGenerationSizeMb: limits.oldGenerationMb,
        maxYoungGenerationSizeMb: limits.youngGenerationMb,
        stackSizeMb: limits.stackMb,
      },
    });
  } catch {
    activeWorkers--;
    throw new BankProfileRegexError('WORKER');
  }
  return new Promise((resolve, reject) => {
    let finishing = false;
    let started = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (error?: BankProfileRegexError, results?: ProfileRegexMatches) => {
      if (finishing) return;
      finishing = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      // Hold admission until the thread has actually exited, on every path.
      void worker.terminate().then(() => {
        activeWorkers--;
        if (error) reject(error);
        else resolve(results!);
      }, () => {
        activeWorkers--;
        reject(new BankProfileRegexError('WORKER'));
      });
    };
    const cancel = () => finish(new BankProfileRegexError('CANCELLED'));
    timer = setTimeout(() => finish(new BankProfileRegexError('TIMEOUT')), limits.startupMs);
    worker.on('error', () => finish(new BankProfileRegexError('WORKER')));
    worker.on('exit', () => finish(new BankProfileRegexError('WORKER')));
    worker.on('message', message => {
      if (finishing) return;
      if (message?.ready === true && !started) {
        started = true;
        clearTimeout(timer);
        timer = setTimeout(() => finish(new BankProfileRegexError('TIMEOUT')), limits.executionMs);
        try {
          worker.postMessage({ tasks, maxResultChars: limits.resultChars });
        } catch {
          finish(new BankProfileRegexError('WORKER'));
        }
      } else if (started && Array.isArray(message?.results)) {
        finish(undefined, message.results);
      } else {
        finish(new BankProfileRegexError(message?.failure === 'LIMIT' ? 'LIMIT' : 'INVALID'));
      }
    });
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}

const VALIDATION_SAMPLES = [
  'a'.repeat(40) + '!', '01/01/26', '$1,234.56',
  'Account number: 1234567890', 'continued on the next page',
  'Withdrawals and other debits- continued',
];

/** Samples are probes, not an allowlist or a proof of safety for other inputs. */
export async function validateRegex(source: string, _fieldName: string): Promise<void> {
  await matchProfileRegexes([{ source, flags: '', texts: VALIDATION_SAMPLES }]);
}

export async function validateProfileRegexTasks(tasks: Array<Omit<ProfileRegexTask, 'texts'>>): Promise<void> {
  await matchProfileRegexes(tasks.map(task => ({ ...task, texts: VALIDATION_SAMPLES })));
}
