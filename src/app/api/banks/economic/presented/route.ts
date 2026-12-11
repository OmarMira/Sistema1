import { NextResponse } from 'next/server';
import { apiHandler } from '@/lib/api-handler';
import { presentEconomicSuggestion } from '@/memory/economic-presented';
import { readEconomicRequest } from '../request';

export const POST = apiHandler(async request => {
  const receipt = await presentEconomicSuggestion(await readEconomicRequest(request));
  return NextResponse.json(receipt);
});
