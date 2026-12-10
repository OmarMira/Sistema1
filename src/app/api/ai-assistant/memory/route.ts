import { NextRequest, NextResponse } from 'next/server';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { apiHandler } from '@/lib/api-handler';
import { requireCompanyContext } from '@/lib/context-storage';
import { requireCompanyRole } from '@/lib/rbac';
import { MemoryProposalSchema } from '@/lib/assistant-memory-proposal';
import { createAuditLogWithRetry } from '@/lib/audit';
import { db } from '@/lib/db';

const ConfirmationSchema = z.object({
  companyId: z.string().optional(),
  decision: z.literal('approve'),
  proposal: MemoryProposalSchema,
}).strict();

/** Separate authenticated human action; the AI tool cannot invoke this route. */
export const POST = apiHandler(async (request: NextRequest) => {
  const { companyId, userId } = requireCompanyContext();
  await requireCompanyRole(companyId, ['company_admin']);
  let raw: unknown;
  try { raw = await request.json(); } catch { return NextResponse.json({ error: 'Invalid confirmation' }, { status: 400 }); }
  const parsed = ConfirmationSchema.safeParse(raw);
  if (!parsed.success || (parsed.data.companyId !== undefined && parsed.data.companyId !== companyId)) {
    return NextResponse.json({ error: 'Invalid confirmation' }, { status: 400 });
  }
  const proposal = parsed.data.proposal;
  await db.$transaction(async (tx) => {
    // Never overwrite an existing memory based on an approximate title/keyword match.
    const memory = await tx.systemMemory.create({ data: {
      companyId, title: proposal.title, content: proposal.content, type: proposal.type,
      keywords: proposal.keywords.join(','), importance: 5,
    } });
    await createAuditLogWithRetry({ companyId, userId, action: 'SYSTEM_MEMORY_CREATED',
      entity: 'SystemMemory', entityId: memory.id, details: JSON.stringify({ type: proposal.type }),
    }, tx as unknown as Prisma.TransactionClient, 1);
  });
  return NextResponse.json({ status: 'SAVED' });
});
