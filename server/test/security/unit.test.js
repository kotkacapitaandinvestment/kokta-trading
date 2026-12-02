// Pure-function checks; no database needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codeAt, verifyCode, base32Encode, base32Decode, newRecoveryCodes, hashRecovery } from '../../src/lib/totp.js';
import { cleanImage } from '../../src/lib/imageSafety.js';
import { passwordProblem, needsRehash } from '../../src/lib/passwords.js';
import { isAllowedOrigin } from '../../src/lib/origins.js';
import { clientIp, networkOf } from '../../src/lib/requestMeta.js';

test('TOTP matches the RFC 6238 test vector', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(codeAt(secret, 1), '287082'); // T = 59 s
  assert.equal(codeAt(secret, 37037036), '081804'); // T = 1111111109 s
  assert.equal(base32Decode(secret).toString(), '12345678901234567890');
});

test('TOTP accepts one step of drift and refuses replays', () => {
  const secret = base32Encode(Buffer.from('abcdefghijabcdefghij'));
  const now = 1_800_000_000_000;
  const step = Math.floor(now / 30000);
  assert.equal(verifyCode(secret, codeAt(secret, step), { now }), step);
  assert.equal(verifyCode(secret, codeAt(secret, step - 1), { now }), step - 1);
  assert.equal(verifyCode(secret, codeAt(secret, step - 3), { now }), null);
  assert.equal(verifyCode(secret, codeAt(secret, step), { now, lastUsedStep: step }), null);
  assert.equal(verifyCode(secret, 'abcdef', { now }), null);
});

test('recovery codes are unique and hashed case-insensitively', () => {
  const codes = newRecoveryCodes();
  assert.equal(new Set(codes).size, 10);
  assert.equal(hashRecovery(codes[0].toUpperCase()), hashRecovery(` ${codes[0]} `));
});

test('image cleaning rejects fakes and oversize canvases', () => {
  assert.ok(cleanImage(Buffer.from('<svg/>'), 'image/svg+xml').error);
  assert.ok(cleanImage(Buffer.from([0xff, 0xd8, 0xff, 0x00, 1, 2, 3]), 'image/jpeg').error);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'latin1');
  ihdr.writeUInt32BE(20000, 8);
  ihdr.writeUInt32BE(20000, 12);
  assert.ok(cleanImage(Buffer.concat([sig, ihdr]), 'image/png').error);
});

test('password rules', () => {
  assert.ok(passwordProblem('short'));
  assert.ok(passwordProblem('password123'));
  assert.ok(passwordProblem('aaaaaaaaaaaa'));
  assert.ok(passwordProblem('amarachi2024', { email: 'amarachi@example.com' }));
  assert.equal(passwordProblem('orange-kettle-river-9'), null);
  assert.equal(needsRehash('$2a$10$abcdefghijklmnopqrstuv'), true);
  assert.equal(needsRehash('$2a$12$abcdefghijklmnopqrstuv'), false);
});

test('only Kotka origins are trusted', () => {
  assert.equal(isAllowedOrigin('https://www.kotkafinance.online'), true);
  assert.equal(isAllowedOrigin('https://kotkafinance.online.evil.example'), false);
  assert.equal(isAllowedOrigin('https://evil.example'), false);
  assert.equal(isAllowedOrigin('null'), false);
  // No *.vercel.app name is trusted (anyone can create a look-alike); previews pass the same-origin check instead.
  assert.equal(isAllowedOrigin('https://kokta-trading-abc123-kotka.vercel.app'), false);
  assert.equal(isAllowedOrigin('https://kokta-trading-abc123-attacker.vercel.app'), false);
  assert.equal(isAllowedOrigin('https://kokta-trading.vercel.app'), false);
});

test('the visitor IP comes from the host, not from headers a visitor can send', () => {
  const req = (h) => ({ get: (k) => h[k.toLowerCase()], socket: { remoteAddress: '10.0.0.9' } });
  const saved = { VERCEL: process.env.VERCEL, RENDER: process.env.RENDER };
  try {
    delete process.env.VERCEL;
    process.env.RENDER = 'true'; // Render: Cloudflare's CF-Connecting-IP; x-forwarded-for third from the end
    assert.equal(clientIp(req({ 'x-real-ip': '6.6.6.6', 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '6.6.6.6, 203.0.113.7, 104.22.1.1, 10.26.0.2' })), '203.0.113.7', 'a made-up X-Real-IP or X-Forwarded-For is ignored');
    assert.equal(clientIp(req({ 'x-forwarded-for': '6.6.6.6, 203.0.113.7, 104.22.1.1, 10.26.0.2' })), '203.0.113.7');
    delete process.env.RENDER; // a local run: the connection itself
    assert.equal(clientIp(req({ 'x-real-ip': '6.6.6.6', 'x-forwarded-for': '6.6.6.6' })), '10.0.0.9');
    process.env.VERCEL = '1'; // Vercel sets x-real-ip itself
    assert.equal(clientIp(req({ 'x-real-ip': '198.51.100.4', 'x-forwarded-for': '198.51.100.4' })), '198.51.100.4');
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

test('per-visitor limits key on the IPv6 /64, so rotating addresses inside it gains nothing', () => {
  assert.equal(networkOf('2001:db8:85a3:1:aaaa:bbbb:cccc:1'), '2001:db8:85a3:1::/64');
  assert.equal(networkOf('2001:db8:85a3:1:ffff:0:0:9'), '2001:db8:85a3:1::/64');
  assert.equal(networkOf('2001:DB8:0:0::1'), '2001:db8:0:0::/64');
  assert.equal(networkOf('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(networkOf('::1'), '0:0:0:0::/64');
  assert.equal(networkOf('fe80::1%en0'), 'fe80:0:0:0::/64');
  assert.equal(networkOf('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(networkOf('203.0.113.7'), '203.0.113.7');
  assert.equal(networkOf(null), null);
});
