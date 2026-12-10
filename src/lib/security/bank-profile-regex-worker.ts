export interface ProfileRegexTask {
  source: string;
  flags: '' | 'i';
  texts: string[];
}

export type ProfileRegexMatches = Array<Array<Array<string | undefined> | null>>;

// Fixed, application-owned JavaScript, bundled as a string (no .ts runtime path
// or function.toString/minifier closure assumptions). Patterns are workerData,
// never interpolated into executable source. This worker has no app imports.
export const BANK_PROFILE_REGEX_WORKER_SOURCE = String.raw`
'use strict';
const { parentPort } = require('node:worker_threads');
parentPort.once('message', ({ tasks, maxResultChars }) => {
  try {
    const results = [];
    let resultChars = 0;
    for (const task of tasks) {
      const regex = new RegExp(task.source, task.flags);
      const matches = [];
      for (const text of task.texts) {
        const match = regex.exec(text);
        const groups = match ? Array.from(match) : null;
        if (groups) for (const group of groups) resultChars += group ? group.length : 0;
        if (resultChars > maxResultChars) {
          parentPort.postMessage({ failure: 'LIMIT' });
          return;
        }
        matches.push(groups);
      }
      results.push(matches);
    }
    parentPort.postMessage({ results });
  } catch {
    // Native errors can contain the pattern or matched statement data.
    parentPort.postMessage({ failure: 'INVALID' });
  }
});
parentPort.postMessage({ ready: true });
`;
