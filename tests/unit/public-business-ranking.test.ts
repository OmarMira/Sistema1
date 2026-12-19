import { expect, it } from 'vitest';
import { rankPublicBusinesses } from '@/lib/services/public-business-ranking';

const restaurant = { name: 'Example Diner', summary: 'Offers burgers and takeaway.' };
const finance = { name: 'Example Finance', summary: 'Provides financing for vehicles.' };
const row = (date: string, description: string, bankAccountId = 'account') => ({ date, description, amount: -400, bankAccountId, currency: 'USD' });
const monthly = ['2026-01-11', '2026-02-11', '2026-03-11'];

it('puts the option supported by the local description first without filtering out other choices', () => {
  const options = [restaurant, finance];
  expect(rankPublicBusinesses(options, monthly.map(date => row(date, 'EXAMPLE AUTO FINAN')), 'Example')).toEqual([finance, restaurant]);
  expect(options).toEqual([restaurant, finance]);
});

it('does not infer the type of business from recurring amounts alone', () => {
  const options = [restaurant, finance];
  expect(rankPublicBusinesses(options, monthly.map(date => row(date, 'EXAMPLE ID 111')), 'Example')).toEqual(options);
});

it('uses monthly recurrence as a tiebreaker only when the same clue repeats in one account', () => {
  const options = [restaurant, finance];
  const oneDiner = row('2026-04-02', 'BURGERS');
  const repeated = monthly.map(date => row(date, 'FINANCIACION'));
  expect(rankPublicBusinesses(options, [oneDiner, ...repeated], 'Example')).toEqual([finance, restaurant]);
  expect(rankPublicBusinesses(options, [oneDiner, ...repeated.map((item, index) => ({ ...item, bankAccountId: String(index) }))], 'Example')).toEqual(options);
});

it('keeps the source order when both options share the only matching term', () => {
  const options = [{ name: 'A business', summary: 'Offers financing' }, finance];
  expect(rankPublicBusinesses(options, monthly.map(date => row(date, 'FINANCIACION')), 'Example')).toEqual(options);
});
