import { cookies } from 'next/headers';
import { db } from '@/lib/db';
import { requireSsrCompanyContext } from '@/lib/ssr-context';

export const dynamic = 'force-dynamic';

export default async function EntityDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const cookieStore = await cookies();
  const companyIdCandidate = cookieStore.get('companyId')?.value;

  const ctx = await requireSsrCompanyContext(companyIdCandidate);
  if (!ctx.ok) {
    return (
      <div className="p-6">
        {ctx.reason === 'unauthenticated' && 'Authentication required'}
        {ctx.reason === 'missing-company' && 'Company context required'}
        {ctx.reason === 'forbidden' && 'Access denied'}
      </div>
    );
  }

  const entity = await db.companyKnowledge.findFirst({
    where: { id, companyId: ctx.companyId },
  });

  if (!entity) return <div className="p-6">Entity not found</div>;

  const audits = await db.knowledgeAudit.findMany({
    where: { knowledgeId: id },
    orderBy: { timestamp: 'asc' },
  });

  return (
    <div className="p-6 max-w-2xl">
      <h1 className="text-2xl font-bold mb-4">{entity.canonicalName}</h1>
      <dl className="space-y-2 mb-6">
        <dt className="font-medium">Type</dt><dd>{entity.type}</dd>
        <dt className="font-medium">Relationship</dt><dd>{entity.relationship || '-'}</dd>
        <dt className="font-medium">Status</dt><dd>{entity.status}</dd>
        <dt className="font-medium">Version</dt><dd>{entity.version}</dd>
        <dt className="font-medium">Aliases</dt><dd>{entity.aliases?.join(', ') || '-'}</dd>
      </dl>
      <div className="flex gap-2 mb-6">
        <a href={`/company-knowledge/${id}/edit`} className="px-3 py-1 bg-success hover:bg-success/90 text-white rounded">Edit</a>
      </div>
      <h2 className="text-xl font-bold mb-2">Audit Trail</h2>
      <table className="w-full border-collapse border">
        <thead><tr className="bg-muted">
          <th className="border p-2">Action</th><th className="border p-2">Version</th><th className="border p-2">User</th><th className="border p-2">Date</th><th className="border p-2">Reason</th>
        </tr></thead>
        <tbody>
          {audits.map(a => (
            <tr key={a.id}>
              <td className="border p-2">{a.action}</td>
              <td className="border p-2">{a.version}</td>
              <td className="border p-2">{a.changedByUserId}</td>
              <td className="border p-2">{a.timestamp.toISOString()}</td>
              <td className="border p-2">{a.reason}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
