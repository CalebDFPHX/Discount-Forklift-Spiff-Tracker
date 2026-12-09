import assert from 'node:assert/strict';
import { it } from 'node:test';

it('preserves legacy provider selection when no Microsoft Graph settings are present', async () => {
  const environmentNames = [
    'EMAIL_PROVIDER',
    'MICROSOFT_TENANT_ID',
    'MICROSOFT_CLIENT_ID',
    'MICROSOFT_CLIENT_SECRET',
    'GMAIL_USER',
    'GMAIL_APP_PASSWORD',
    'OUTLOOK_USER',
    'OUTLOOK_PASSWORD',
    'RESEND_API_KEY',
  ];
  const originalEnvironment = Object.fromEntries(
    environmentNames.map((name) => [name, process.env[name]])
  );

  delete process.env.EMAIL_PROVIDER;
  delete process.env.MICROSOFT_TENANT_ID;
  delete process.env.MICROSOFT_CLIENT_ID;
  delete process.env.MICROSOFT_CLIENT_SECRET;
  process.env.GMAIL_USER = 'mock@example.test';
  process.env.GMAIL_APP_PASSWORD = 'mock-only-password';
  delete process.env.OUTLOOK_USER;
  delete process.env.OUTLOOK_PASSWORD;
  delete process.env.RESEND_API_KEY;

  try {
    const email = await import('../src/lib/resend.js');
    assert.equal(email.emailProvider, 'gmail');
    assert.equal(email.isGmailConfigured, true);
    assert.equal(email.hasMicrosoftGraphSettings, false);
    assert.equal(email.isMicrosoftGraphConfigured, false);
    assert.equal(email.isEmailConfigured, true);
  } finally {
    for (const [name, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});