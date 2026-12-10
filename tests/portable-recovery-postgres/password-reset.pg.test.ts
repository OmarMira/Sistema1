import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { consumeResetToken, discardResetToken, findUsableResetToken, issueResetToken } from '@/lib/password-reset';
import { createSession, getSessionUserIdFromToken } from '@/lib/sessions';

// This suite is provisioned solely by run.mjs, which creates a disposable,
// migration-built PostgreSQL container and never reads the installation's data.
const email = `password-reset-${randomUUID()}@example.test`;
let userId = '';

afterAll(async () => {
  if (userId) {
    await db.passwordResetToken.deleteMany({ where: { userId } });
    await db.session.deleteMany({ where: { userId } });
    await db.user.deleteMany({ where: { id: userId } });
  }
});

describe('password recovery on disposable PostgreSQL', () => {
  it('replaces codes safely, consumes once, changes the password and revokes a real session', async () => {
    const user = await db.user.create({ data: {
      email, passwordHash: 'original-hash', firstName: 'Recovery', lastName: 'Test',
      platformRole: 'super_admin', emailVerifiedAt: new Date(), legacyUser: false,
    } });
    userId = user.id;
    const session = await createSession(user.id);
    expect(await getSessionUserIdFromToken(session)).toBe(user.id);
    const first = await issueResetToken(email);
    const second = await issueResetToken(email);
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    await discardResetToken(user.id, first!.token);
    expect(await findUsableResetToken(first!.token)).toBeNull();
    expect(await findUsableResetToken(second!.token)).toEqual({ userId: user.id });
    const results = await Promise.all([
      consumeResetToken(second!.token, 'new-hash'),
      consumeResetToken(second!.token, 'new-hash'),
    ]);
    expect(results.filter((value) => value === user.id)).toHaveLength(1);
    expect(results.filter((value) => value === null)).toHaveLength(1);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).passwordHash).toBe('new-hash');
    expect(await getSessionUserIdFromToken(session)).toBeNull();
    expect(await consumeResetToken(second!.token, 'replayed-hash')).toBeNull();
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).passwordHash).toBe('new-hash');
  });
});
