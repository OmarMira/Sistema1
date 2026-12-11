import { ClassificationConflictsClient } from '../_components/classification-conflicts-client';
import { requireSsrCompanyContext } from '@/lib/ssr-context';
import { KnowledgeReturnLink } from '../_components/knowledge-return-link';

export const dynamic = 'force-dynamic';

export default async function ClassificationConflictsPage({
  searchParams,
}: {
  searchParams: Promise<{ companyId?: string }>;
}) {
  const { companyId } = await searchParams;
  const ctx = await requireSsrCompanyContext(companyId);

  if (!ctx.ok) {
    return (
      <>
        <KnowledgeReturnLink />
        <div className="p-6">
          {ctx.reason === 'unauthenticated' && 'Authentication required'}
          {ctx.reason === 'missing-company' && 'Company context required'}
          {ctx.reason === 'forbidden' && 'Access denied'}
        </div>
      </>
    );
  }

  return (
    <>
      <KnowledgeReturnLink />
      <ClassificationConflictsClient companyId={ctx.companyId} />
    </>
  );
}
