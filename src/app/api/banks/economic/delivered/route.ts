import { NextResponse } from 'next/server';
import { apiHandler } from '@/lib/api-handler';
import { acknowledgeEconomicSuggestion } from '@/memory/economic-delivered';
import { readEconomicRequest } from '../request';

export const POST = apiHandler(async request => {
  const receipt = await acknowledgeEconomicSuggestion(await readEconomicRequest(request));
  return NextResponse.json(receipt);
});
