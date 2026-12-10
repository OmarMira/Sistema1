import { NextResponse } from 'next/server';
import {
  loadDirectionProfiles,
  normalizeDirectionProfilesForApi,
} from '@/lib/services/direction-validation';
import { logger } from '@/lib/logger';

export async function GET() {
  try {
    const rawProfiles = loadDirectionProfiles();
    const profiles = normalizeDirectionProfilesForApi(rawProfiles);
    return NextResponse.json({ success: true, data: profiles });
  } catch (err: unknown) {
    logger.error('[DIRECTION PROFILES CONFIG ERROR]', { error: String(err) });
    return NextResponse.json({ error: 'Direction profiles unavailable' }, { status: 500 });
  }
}
