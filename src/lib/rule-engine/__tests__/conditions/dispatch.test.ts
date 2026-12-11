import { describe, it, expect } from 'vitest';
import type { RuleConditionType, RuleCondition } from '../../types';
import { makeCondition, makeTransaction } from '../fixtures';
import { evaluateCondition, getSupportedTypes } from '../../conditions/index';
import { UnknownConditionTypeError, MissingEntityIdError } from '../../errors';

describe('dispatch map', () => {
  it('dispatches amount_gt correctly', () => {
    const tx = makeTransaction({ amount: 600 });
    const result = evaluateCondition(makeCondition('amount_gt', 500), tx);
    expect(result.match).toBe(true);
  });

  it('dispatches description_contains correctly', () => {
    const tx = makeTransaction({ description: 'Payment to Netflix' });
    const result = evaluateCondition(makeCondition('description_contains', 'Netflix'), tx);
    expect(result.match).toBe(true);
  });

  it('dispatches date_before correctly', () => {
    const tx = makeTransaction({ date: new Date('2024-06-01') });
    const result = evaluateCondition(makeCondition('date_before', '2024-07-01'), tx);
    expect(result.match).toBe(true);
  });

  it('dispatches entity_eq to real evaluator (throws MissingEntityIdError without context)', () => {
    const tx = makeTransaction();
    expect(() => evaluateCondition(makeCondition('entity_eq', 'x'), tx)).toThrow(MissingEntityIdError);
  });

  it('throws UnknownConditionTypeError for unknown type', () => {
    const tx = makeTransaction();
    const badCondition: RuleCondition = { type: 'foo_bar' as RuleConditionType, value: 'x' };
    expect(() => evaluateCondition(badCondition, tx)).toThrow(UnknownConditionTypeError);
  });

  it('getSupportedTypes returns exactly the 15 supported condition types', () => {
    // Listed explicitly (not derived from getSupportedTypes) so an added or removed
    // condition type fails with a readable set diff instead of an opaque count mismatch.
    const expectedTypes: RuleConditionType[] = [
      'bank_account_eq',
      'amount_gt',
      'amount_gte',
      'amount_lt',
      'amount_lte',
      'amount_eq',
      'amount_range',
      'description_eq',
      'description_contains',
      'description_starts_with',
      'description_ends_with',
      'description_matches',
      'entity_eq',
      'date_before',
      'date_after',
    ];

    const types = getSupportedTypes();

    expect([...types].sort()).toEqual([...expectedTypes].sort());
  });
});
