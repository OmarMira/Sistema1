import { describe, expect, it, vi } from 'vitest';

// An empty client: any read the service attempts throws, so reaching the
// rejection proves the draft is refused before the database is touched.
vi.mock('@/lib/db', () => ({ db: {} }));

import { previewRuleDraft, RuleDraftPreviewError } from '@/lib/services/rule-draft-preview';

describe('rule draft preview refuses a draft the canonical normalizer cannot read', () => {
  it('rejects an unreadable draft instead of answering a count for it', async () => {
    await expect(
      previewRuleDraft('company-1', {
        conditions: [{ field: 'description', operator: 'amount_greater', value: '50' }],
      }),
    ).rejects.toThrow(RuleDraftPreviewError);
  });
});
