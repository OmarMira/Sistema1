import { NextResponse } from 'next/server';
import { apiHandler } from '@/lib/api-handler';
import { NotFoundError } from '@/lib/api-error';
import { economicCandidateId } from '@/memory/economic-delivered';
import { prepareEconomicSuggestion } from '@/memory/economic-prepared';
import { readEconomicRequest } from '../request';

export const POST = apiHandler(async request => {
  const input = await readEconomicRequest(request);
  const receipt = await prepareEconomicSuggestion(input).catch((error: unknown) => {
    // Initial preparation can surface the suggestion engine's untyped not-found error.
    if (error instanceof Error && error.constructor === Error && error.message === 'Movement not found') {
      throw new NotFoundError(error.message);
    }
    throw error;
  });
  const candidateIds = receipt.suggestion.candidates.map((_, ordinal) => economicCandidateId(receipt.id, ordinal));
  return NextResponse.json({ ...receipt, candidateIds });
});
