import type { NextRequest } from 'next/server';
import { ValidationError } from '@/lib/api-error';

/** Called inside apiHandler, which authenticates the session and validates tenant access. */
export async function readEconomicRequest(request: NextRequest) {
  const selectors = request.nextUrl.searchParams.getAll('companyId');
  if (!selectors[0]?.trim()) throw new ValidationError('companyId is required');
  if (selectors.length !== 1) throw new ValidationError('companyId must be specified once');

  try {
    // Pass the original body through so the service's strict schema can reject extra fields.
    return await request.json();
  } catch {
    throw new ValidationError('Invalid JSON body');
  }
}
