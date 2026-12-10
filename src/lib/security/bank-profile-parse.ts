import type { BankProfileConfig } from '../bank-profile-schema';
import { BankProfileRegexError, BANK_PROFILE_REGEX_LIMITS, matchProfileRegexes, validateProfileRegexTasks } from './bank-profile-regex';

type Definition = { source: string; flags: '' | 'i'; scope: 'anchor' | 'line' | 'metadata' };

// One inventory for inferred validation AND stored/packaged/approved parsing.
function definitions(config: BankProfileConfig): Definition[] {
  const rules = config.rules;
  const count = 1 + Object.values(rules.metadata).reduce((sum, ruleset) => sum + ruleset.length, 0)
    + (rules.continuationMarkers?.length ?? 0) + (rules.totalLinePatterns?.length ?? 0)
    + Number(!!rules.stopSectionRegex) + Number(!!rules.sectionContinuationRegex);
  if (count > BANK_PROFILE_REGEX_LIMITS.patterns) throw new BankProfileRegexError('LIMIT');
  const result: Definition[] = [{ source: rules.anchor.regex, flags: '', scope: 'anchor' }];
  for (const ruleset of Object.values(rules.metadata)) {
    for (const rule of ruleset) result.push({ source: rule.regex, flags: 'i', scope: 'metadata' });
  }
  const linePatterns = [
    ...(rules.continuationMarkers || []), ...(rules.totalLinePatterns || []),
    ...[rules.stopSectionRegex, rules.sectionContinuationRegex].filter((value): value is string => !!value),
  ];
  for (const source of linePatterns) result.push({ source, flags: 'i', scope: 'line' });
  if (result.length > BANK_PROFILE_REGEX_LIMITS.patterns) throw new BankProfileRegexError('LIMIT');
  return result;
}

export async function validateProfileRegexes(config: BankProfileConfig): Promise<void> {
  await validateProfileRegexTasks(definitions(config));
}

export type ProfileMatcher = (source: string, flags?: '' | 'i') => {
  test(text: string): boolean;
  exec(text: string): Array<string | undefined> | null;
};

/** Precompute native matches in isolation; the financial parser only reads them. */
export async function prepareProfileMatching(
  config: BankProfileConfig,
  lines: Array<{ text: string; elements: Array<{ text: string }> }>,
  fullText: string,
  signal?: AbortSignal,
): Promise<ProfileMatcher> {
  if (fullText.length > BANK_PROFILE_REGEX_LIMITS.inputChars) throw new BankProfileRegexError('LIMIT');
  let elements = 0;
  for (const line of lines) {
    elements += line.elements.length;
    if (elements + lines.length > BANK_PROFILE_REGEX_LIMITS.evaluations) throw new BankProfileRegexError('LIMIT');
  }
  const anchorTexts = [...new Set(lines.flatMap(line => line.elements.map(el => el.text.trim())))];
  const lineTexts = [...new Set(lines.flatMap(line => [line.text, line.text.trim()]))];
  const tasks = definitions(config).map(definition => ({
    source: definition.source, flags: definition.flags,
    texts: definition.scope === 'anchor' ? anchorTexts : definition.scope === 'line' ? lineTexts : [fullText],
  }));
  const results = await matchProfileRegexes(tasks, signal);
  const lookup = new Map<string, Map<string, Array<string | undefined> | null>>();
  tasks.forEach((task, index) => {
    const key = JSON.stringify([task.source, task.flags]);
    const matches = lookup.get(key) ?? new Map<string, Array<string | undefined> | null>();
    task.texts.forEach((text, textIndex) => matches.set(text, results[index][textIndex]));
    lookup.set(key, matches);
  });
  return (source, flags = '') => {
    const matches = lookup.get(JSON.stringify([source, flags]));
    const exec = (text: string) => {
      if (!matches?.has(text)) throw new BankProfileRegexError('INVALID');
      return matches.get(text)!;
    };
    return { exec, test: text => exec(text) !== null };
  };
}
