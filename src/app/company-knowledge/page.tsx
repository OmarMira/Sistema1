import { db } from '@/lib/db';
import { requireSsrCompanyContext } from '@/lib/ssr-context';

export const dynamic = 'force-dynamic';

export default async function CompanyKnowledgePage({
  searchParams,
}: {
  searchParams: Promise<{ companyId?: string }>;
}) {
  const { companyId } = await searchParams;
  const ctx = await requireSsrCompanyContext(companyId);

  if (!ctx.ok) {
    return (
      <div className="p-6">
        {ctx.reason === 'unauthenticated' && 'Authentication required'}
        {ctx.reason === 'missing-company' && 'Company context required'}
        {ctx.reason === 'forbidden' && 'Access denied'}
      </div>
    );
  }

  const entities = await db.companyKnowledge.findMany({
    where: { companyId: ctx.companyId },
    take: 50,
    orderBy: { createdAt: 'desc' },
  });
  return (
    <div className="p-6">
      <h1 className="text-2xl font-bold mb-4">Company Knowledge</h1>
      <div className="flex gap-2 mb-4">
        <a href="/company-knowledge/new" className="inline-block px-4 py-2 bg-primary hover:bg-primary/90 text-white rounded">New Entity</a>
        <a href="/company-knowledge/structural-candidates" className="inline-block px-4 py-2 bg-primary hover:bg-primary/90 text-white rounded" data-testid="nav-structural-candidates">Structural Patterns</a>
      </div>
      <table className="w-full border-collapse border">
        <thead><tr className="bg-muted">
          <th className="border p-2 text-left">Name</th><th className="border p-2 text-left">Type</th><th className="border p-2 text-left">Relationship</th><th className="border p-2 text-left">Status</th><th className="border p-2 text-left">Version</th><th className="border p-2">Actions</th>
        </tr></thead>
        <tbody>
          {entities.map((e) => (
            <tr key={e.id} className="hover:bg-muted/50">
              <td className="border p-2">{e.canonicalName}</td>
              <td className="border p-2">{e.type}</td>
              <td className="border p-2">{e.relationship || '-'}</td>
              <td className="border p-2">{e.status}</td>
              <td className="border p-2">{e.version}</td>
              <td className="border p-2 text-center">
                <a href={`/company-knowledge/${e.id}`} className="text-primary-text mr-2">View</a>
                <a href={`/company-knowledge/${e.id}/edit`} className="text-success-text">Edit</a>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}