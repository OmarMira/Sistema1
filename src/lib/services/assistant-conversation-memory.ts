import { createHash } from 'node:crypto';
import { z } from 'zod';
import { db } from '@/lib/db';

const chatType = 'assistant_chat_turn';
const bankType = 'bank_account_clarifications';
const chatTurn = z.object({ user: z.string().max(16000), assistant: z.string().max(16000) });
const bankAnswer = z.union([z.string().max(500), z.object({ answer: z.string().max(500), question: z.string().max(1024) })]);
const bankAnswers = z.array(bankAnswer).max(12);
type BankAnswer = z.infer<typeof bankAnswer>;
export const bankAnswerText = (turn: BankAnswer) => typeof turn === 'string' ? turn : turn.answer;
export const conversationMemoryTypes = [chatType, bankType];

function key(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export async function readAssistantConversation(companyId: string, userId: string) {
  const rows = await db.systemMemory.findMany({
    where: { companyId, type: chatType, keywords: key(companyId, userId) },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 20,
    select: { id: true, content: true, createdAt: true },
  });
  return rows.reverse().flatMap(row => {
    try {
      const parsed = chatTurn.safeParse(JSON.parse(row.content));
      if (parsed.success) return [
        { id: row.id + ':user', role: 'user' as const, content: parsed.data.user, timestamp: row.createdAt },
        { id: row.id + ':assistant', role: 'assistant' as const, content: parsed.data.assistant, timestamp: row.createdAt },
      ];
    } catch { /* an unreadable turn cannot become context */ }
    return [];
  });
}

export async function saveAssistantTurn(companyId: string, userId: string, user: string, assistant: string) {
  const content = chatTurn.parse({ user: user.slice(0, 16000), assistant: assistant.slice(0, 16000) });
  await db.systemMemory.create({ data: { companyId, type: chatType, title: 'Conversaci\u00f3n del asistente',
    keywords: key(companyId, userId), content: JSON.stringify(content) } });
}

export async function bankClarificationKey(companyId: string, userId: string, bankAccountId: string, ids: string[]) {
  const rows = await db.bankTransaction.count({ where: {
    id: { in: ids }, statement: { companyId, bankAccountId, bankAccount: { companyId } },
    OR: [{ companyId }, { companyId: null }],
  } });
  return rows === ids.length ? key(companyId, userId, bankType, bankAccountId, ...ids.toSorted()) : null;
}

export async function readBankClarifications(companyId: string, id: string) {
  const row = await db.systemMemory.findFirst({ where: { id, companyId, type: bankType }, select: { content: true } });
  try { return bankAnswers.parse(JSON.parse(row?.content ?? '[]')); } catch { return []; }
}

export async function saveBankClarifications(companyId: string, id: string, answers: BankAnswer[]) {
  const content = JSON.stringify(bankAnswers.parse(answers));
  await db.systemMemory.upsert({ where: { id, companyId, type: bankType }, update: { content },
    create: { id, companyId, type: bankType, title: 'Aclaraciones de movimientos seleccionados', keywords: '', content } });
}

export const confirmedBankRelationshipType = 'confirmed_bank_relationship';

export function bankRelationshipId(companyId: string, name: string) {
  return key(confirmedBankRelationshipType, companyId, name.toLowerCase());
}

export async function readBankRelationships(companyId: string, names: string[]) {
  if (!names.length) return new Map<string, string>();
  const rows = await db.systemMemory.findMany({
    where: { companyId, OR: [
      { type: confirmedBankRelationshipType, id: { in: names.map(name => bankRelationshipId(companyId, name)) } },
      { type: 'fact', title: { in: names } },
    ] },
    select: { title: true, content: true, type: true },
    orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
  });
  const result = new Map<string, string>();
  for (const type of [confirmedBankRelationshipType, 'fact']) {
    for (const row of rows) {
      if (row.type !== type) continue;
      const name = row.title.toLowerCase();
      if (result.has(name) || !row.content.startsWith(row.title + ': ')) continue;
      const role = row.content.slice(row.title.length + 2).trim();
      if (role && role.length <= 400 && !role.includes('\n')) result.set(name, role);
    }
  }
  return result;
}
