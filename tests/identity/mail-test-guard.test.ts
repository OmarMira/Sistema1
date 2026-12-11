import { afterEach, expect, it, vi } from 'vitest';
import { SmtpAdapter } from '../../src/lib/identity/mail';

const createTransport = vi.hoisted(() => vi.fn());
const sendMail = vi.hoisted(() => vi.fn());
vi.mock('nodemailer', () => ({ default: { createTransport } }));

const config = {
  host: 'smtp.example.invalid', port: 587, secure: false,
  user: 'sender@example.invalid', pass: 'fixture-password', from: 'sender@example.invalid',
};
const env = {
  SMTP_HOST: config.host, SMTP_PORT: '587', SMTP_SECURE: 'false',
  SMTP_USER: config.user, SMTP_PASS: config.pass, SMTP_FROM: config.from, SMTP_FROM_NAME: '',
};
function stubEnv(nodeEnv: string) {
  for (const [key, value] of Object.entries({ ...env, NODE_ENV: nodeEnv })) vi.stubEnv(key, value);
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it('refuses SMTP delivery in tests without constructing a transport', async () => {
  stubEnv('test');
  createTransport.mockReturnValue({ sendMail });
  sendMail.mockResolvedValue({ accepted: ['body-token@example.com'] });

  const send = new SmtpAdapter(config).send({ type: 'verification', to: 'body-token@example.com', code: '123456' });
  expect(createTransport).not.toHaveBeenCalled();
  await expect(send).rejects.toThrow(/^SMTP delivery rejected$/);
});

it('still delivers outside tests', async () => {
  stubEnv('development');
  createTransport.mockReturnValue({ sendMail });
  sendMail.mockResolvedValue({ accepted: ['body-token@example.com'] });

  await new SmtpAdapter(config).send({ type: 'verification', to: 'body-token@example.com', code: '123456' });

  expect(createTransport).toHaveBeenCalledTimes(1);
  expect(sendMail).toHaveBeenCalledTimes(1);
});
