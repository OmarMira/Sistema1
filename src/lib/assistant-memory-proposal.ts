import { z } from 'zod';

/** Model-produced values remain a proposal until a separate human action. */
export const MemoryProposalSchema = z.object({
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(4000),
  type: z.enum(['preference', 'decision', 'fact', 'rule_context']),
  keywords: z.array(z.string().trim().min(1).max(100)).max(30),
}).strict();
export type MemoryProposal = z.infer<typeof MemoryProposalSchema>;
