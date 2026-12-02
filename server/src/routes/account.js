import crypto from 'node:crypto';
import { Router } from 'express';
import { impersonationError } from '../lib/community/users.js';
import { handOverOwnership } from '../lib/community/access.js';
import { prisma } from '../lib/prisma.js';
import { requireAuth, clearSessionCookie, forgetUserAccess } from '../middleware/auth.js';
import { asyncHandler } from '../lib/asyncHandler.js';
import { toPublicUser, PUBLIC_USER_INCLUDE } from '../lib/serialize.js';
import { audit, auditLater } from '../lib/audit.js';
import { initialsFor } from './auth.js';
import { setAvatar } from '../lib/media.js';
import { hashPassword, checkPassword, passwordProblem } from '../lib/passwords.js';
import { listSessions, revokeSession, revokeUserSessions, signPurposeToken, readPurposeToken, trustThisDevice } from '../lib/sessions.js';
import { encryptSecret, decryptSecret } from '../lib/crypto.js';
import { newSecret, verifyCode, otpauthUri, newRecoveryCodes, hashRecovery, twoStepDailyLimitHit } from '../lib/totp.js';
import { limit } from '../lib/rateLimit.js';
import { waitUntil } from '@vercel/functions';
import { sendVerification, alertPasswordChanged, alertTwoStep, sendTwoStepCode } from '../lib/email/notices.js';
import { subscribe, unsubscribe } from '../lib/email/inbox.js';
import { cancelResetLinks } from '../lib/email/tokens.js';

// The signed-in user's own account: display name, password, sessions,
// two-step verification, deletion.
export const accountRouter = Router();
accountRouter.use(requireAuth);

async function passwordOk(userId, password) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || typeof password !== 'string' || !password) return { user, ok: false };
  return { user, ok: await checkPassword(password, user.passwordHash) };
}

accountRouter.patch('/profile', limit('profile'), asyncHandler(async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim().replace(/\s+/g, ' ') : '';
  if (!name) return res.status(400).json({ error: 'Enter your name.' });
  if (name.length > 80) return res.status(400).json({ error: 'Keep your name under 80 characters.' });
  const before = await prisma.user.findUnique({ where: { id: req.userId }, select: { name: true, role: true } });
  const nameProblem = impersonationError(name, { staff: ['moderator', 'admin', 'super_admin'].includes(before?.role) });
  if (nameProblem) return res.status(400).json({ error: nameProblem });
  const user = await prisma.user.update({ where: { id: req.userId }, data: { name, initials: initialsFor(name) }, include: PUBLIC_USER_INCLUDE });
  if (before?.name !== name) auditLater(req, 'account.name_changed', { targetType: 'user', targetId: user.id, actor: user, detail: { from: before?.name, to: name } });
  res.json({ user: toPublicUser(user) });
}));

// Profile photo: { mediaId } from POST /api/media, or { mediaId: null } to remove.
accountRouter.put('/avatar', limit('profile'), asyncHandler(async (req, res) => {
  const mediaId = req.body?.mediaId;
  if (mediaId !== null && typeof mediaId !== 'string') return res.status(400).json({ error: 'Choose a photo to upload.' });
  const { error } = await setAvatar(req.userId, mediaId);
  if (error) return res.status(400).json({ error });
  const user = await prisma.user.findUnique({ where: { id: req.userId }, include: PUBLIC_USER_INCLUDE });
  auditLater(req, mediaId === null ? 'account.photo_removed' : 'account.photo_changed', { targetType: 'user', targetId: user.id, actor: user });
  res.json({ user: toPublicUser(user) });
}));

// Changing the password signs out every other browser; this one stays in.
accountRouter.post('/password', limit('passwordChange'), asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body ?? {};
  const { user, ok } = await passwordOk(req.userId, currentPassword);
  if (!user) return res.status(401).json({ error: 'Please sign in again.' });
  if (!ok) return res.status(400).json({ error: 'Your current password is incorrect.' });
  const problem = passwordProblem(newPassword, { email: user.email, name: user.name });
  if (problem) return res.status(400).json({ error: problem });
  if (await checkPassword(newPassword, user.passwordHash)) return res.status(400).json({ error: 'Choose a password you have not used here before.' });
  await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(newPassword), sessionsValidAfter: new Date() } });
  trustThisDevice(res, user.id); // every other device stops being a known one; this one stays
  const signedOut = await revokeUserSessions(user.id, { except: req.sessionId });
  await cancelResetLinks(user.id);
  forgetUserAccess(user.id);
  await audit(req, 'account.password_changed', { targetType: 'user', targetId: user.id, actor: user, detail: { otherSessionsSignedOut: signedOut } });
  res.json({ ok: true, signedOut });
  waitUntil(alertPasswordChanged(user, req, 'settings').catch(() => {}));
}));

// ── signed-in devices ──────────────────────────────────────────────────────
accountRouter.get('/sessions', asyncHandler(async (req, res) => {
  res.json({ sessions: await listSessions(req.userId, req.sessionId) });
}));

accountRouter.delete('/sessions/:id', limit('sessions'), asyncHandler(async (req, res) => {
  const s = await prisma.session.findFirst({ where: { id: String(req.params.id), userId: req.userId, revokedAt: null }, select: { id: true, device: true } });
  if (!s) return res.status(404).json({ error: 'That device is already signed out.' });
  await revokeSession(s.id);
  auditLater(req, 'account.session_revoked', { targetType: 'user', targetId: req.userId, detail: { device: s.device } });
  if (s.id === req.sessionId) clearSessionCookie(res);
  res.json({ ok: true });
}));

accountRouter.post('/sessions/revoke-others', limit('sessions'), asyncHandler(async (req, res) => {
  const n = await revokeUserSessions(req.userId, { except: req.sessionId });
  await prisma.user.update({ where: { id: req.userId }, data: { sessionsValidAfter: new Date() } });
  trustThisDevice(res, req.userId);
  await cancelResetLinks(req.userId);
  forgetUserAccess(req.userId);
  auditLater(req, 'account.sessions_revoked', { targetType: 'user', targetId: req.userId, detail: { count: n } });
  res.json({ signedOut: n });
}));

// ── two-step verification (authenticator app) ─────────────────────────────
// 1. setup (password required): a new secret is stored, not yet active, and
//    a 6-digit code goes to the account's email.
// 2. enable: the emailed code, plus the first code from the app to prove it
//    was saved; recovery codes are shown once.
// 3. disable: password and a current code (or a recovery code).
//
// The emailed code matters: with a stolen password alone, someone could
// otherwise turn two-step on with their own app, lock the owner out (a
// password reset doesn't remove two-step) and pass the money checks.
const EMAIL_CODE_TTL_S = 15 * 60;

// The code is derived from the pending secret and the setup time, so nothing
// extra is stored and every setup gets a new one.
function twoStepEmailCode(userId, secretCipher, issuedAt) {
  const mac = crypto.createHmac('sha256', process.env.JWT_SECRET).update(`kotka:mfa-enable:${userId}:${secretCipher}:${issuedAt}`).digest();
  return String(mac.readUInt32BE(0) % 1_000_000).padStart(6, '0');
}

function sameCode(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

accountRouter.post('/mfa/setup', limit('mfaSetup'), asyncHandler(async (req, res) => {
  const { user, ok } = await passwordOk(req.userId, req.body?.password);
  if (!user) return res.status(401).json({ error: 'Please sign in again.' });
  if (!ok) return res.status(400).json({ error: 'Your password is incorrect.' });
  if (user.mfaEnabledAt) return res.status(409).json({ error: 'Two-step verification is already on.' });
  const secret = newSecret();
  const secretCipher = encryptSecret(secret);
  await prisma.user.update({ where: { id: user.id }, data: { mfaSecretCipher: secretCipher, mfaLastUsedStep: null } });
  const issuedAt = Date.now();
  const sent = await sendTwoStepCode(user, twoStepEmailCode(user.id, secretCipher, issuedAt));
  if (sent?.error) return res.status(503).json({ error: 'We couldn’t send the confirmation email just now. Please try again in a few minutes.' });
  const emailToken = signPurposeToken('mfa-enable', { sub: user.id, t: issuedAt }, EMAIL_CODE_TTL_S);
  res.json({ secret, uri: otpauthUri(secret, user.email), emailToken });
}));

accountRouter.post('/mfa/enable', limit('mfa'), asyncHandler(async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.userId } });
  if (!user?.mfaSecretCipher || user.mfaEnabledAt) return res.status(400).json({ error: 'Start the setup again.' });
  const claim = readPurposeToken('mfa-enable', req.body?.emailToken);
  if (!claim || claim.sub !== user.id) return res.status(400).json({ error: 'That setup has expired. Please start again.', code: 'mfa_setup_expired' });
  if (!sameCode(String(req.body?.emailCode ?? '').replace(/\D/g, ''), twoStepEmailCode(user.id, user.mfaSecretCipher, claim.t))) {
    return res.status(400).json({ error: 'The code from the email didn’t match. Use the newest Kotka email, or start again.' });
  }
  const step = verifyCode(decryptSecret(user.mfaSecretCipher), req.body?.code);
  if (step === null) return res.status(400).json({ error: 'That code didn’t match. Check the time on your phone and try the newest code.' });
  const codes = newRecoveryCodes();
  await prisma.user.update({ where: { id: user.id }, data: { mfaEnabledAt: new Date(), mfaLastUsedStep: step, mfaRecoveryHashes: codes.map(hashRecovery) } });
  // Other browsers signed in with only a password are signed out.
  await revokeUserSessions(user.id, { except: req.sessionId });
  forgetUserAccess(user.id);
  await audit(req, 'account.mfa_enabled', { targetType: 'user', targetId: user.id, actor: user });
  res.json({ recoveryCodes: codes });
  waitUntil(alertTwoStep(user, true).catch(() => {}));
}));

accountRouter.post('/mfa/disable', limit('mfa'), asyncHandler(async (req, res) => {
  const { user, ok } = await passwordOk(req.userId, req.body?.password);
  if (!user) return res.status(401).json({ error: 'Please sign in again.' });
  if (!user.mfaEnabledAt) return res.json({ ok: true });
  if (!ok) return res.status(400).json({ error: 'Your password is incorrect.' });
  if (await twoStepDailyLimitHit(user.id)) return res.status(429).json({ error: 'Too many codes tried today. Please try again tomorrow, or contact support.', code: 'rate_limited' });
  const code = String(req.body?.code ?? '').trim();
  const good = verifyCode(decryptSecret(user.mfaSecretCipher), code, { lastUsedStep: user.mfaLastUsedStep }) !== null || user.mfaRecoveryHashes.includes(hashRecovery(code));
  if (!good) return res.status(400).json({ error: 'That code didn’t work.' });
  await prisma.user.update({ where: { id: user.id }, data: { mfaEnabledAt: null, mfaSecretCipher: null, mfaLastUsedStep: null, mfaRecoveryHashes: [] } });
  await audit(req, 'account.mfa_disabled', { targetType: 'user', targetId: user.id, actor: user });
  res.json({ ok: true });
  waitUntil(alertTwoStep(user, false).catch(() => {}));
}));

// ── email ──────────────────────────────────────────────────────────────────
accountRouter.post('/verify-email/resend', limit('emailSend'), asyncHandler(async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.userId }, select: { id: true, name: true, email: true, emailVerifiedAt: true } });
  if (user.emailVerifiedAt) return res.json({ ok: true, alreadyVerified: true });
  const sent = await sendVerification(user);
  if (sent.error) return res.status(502).json({ error: 'We couldn’t send the email just now. Please try again in a few minutes.' });
  res.json({ ok: true });
}));

// Newsletter (opt-in). The choice is saved even if the mailing list can't be
// reached right now; it is synced the next time it changes.
accountRouter.put('/newsletter', limit('profile'), asyncHandler(async (req, res) => {
  if (typeof req.body?.optIn !== 'boolean') return res.status(400).json({ error: 'Choose on or off.' });
  const optIn = req.body.optIn;
  const user = await prisma.user.findUnique({ where: { id: req.userId }, select: { id: true, email: true, newsletterOptIn: true, newsletterContactId: true } });
  let contactId = user.newsletterContactId;
  try {
    if (optIn && !user.newsletterOptIn) contactId = (await subscribe(user.email)) ?? contactId;
    if (!optIn && user.newsletterContactId) {
      await unsubscribe(user.newsletterContactId);
      contactId = null;
    }
  } catch (err) {
    console.error('Newsletter sync failed:', err.message);
  }
  const updated = await prisma.user.update({ where: { id: user.id }, data: { newsletterOptIn: optIn, newsletterOptInAt: optIn ? new Date() : null, newsletterContactId: contactId ? String(contactId) : null }, include: PUBLIC_USER_INCLUDE });
  if (optIn !== user.newsletterOptIn) auditLater(req, optIn ? 'account.newsletter_on' : 'account.newsletter_off', { targetType: 'user', targetId: user.id });
  res.json({ user: toPublicUser(updated) });
}));

// Permanent: cascades to the journal, AI history, settings and verification.
accountRouter.delete('/', limit('accountDelete'), asyncHandler(async (req, res) => {
  const { user, ok } = await passwordOk(req.userId, req.body?.password);
  if (!user) return res.status(401).json({ error: 'Please sign in again.' });
  if (!ok) return res.status(400).json({ error: 'Your password is incorrect.' });
  if (user.role === 'super_admin') {
    const others = await prisma.user.count({ where: { role: 'super_admin', status: 'active', id: { not: user.id } } });
    if (others === 0) return res.status(409).json({ error: 'You are the only Super Admin. Promote someone else before deleting this account.' });
  }
  // Money first: the Trading Game ledger is kept, but the balance can't be
  // left behind or a match abandoned by deleting the account.
  const wallet = await prisma.wallet.findUnique({ where: { userId: user.id } });
  if (wallet && wallet.availableKobo + wallet.lockedKobo + wallet.pendingWithdrawKobo > 0n) return res.status(409).json({ error: 'Your Trading Game wallet still has money in it. Withdraw it (and wait for any withdrawal or match to finish) before deleting your account.' });
  const inMatch = await prisma.gamePlayer.count({ where: { userId: user.id, match: { status: { in: ['WAITING_FOR_OPPONENT', 'READY', 'LOCKED', 'COUNTDOWN', 'ACTIVE', 'COMPLETED', 'SCORING', 'SETTLEMENT'] } } } });
  if (inMatch) return res.status(409).json({ error: 'You’re in a Trading Game match. Finish or cancel it before deleting your account.' });
  await audit(req, 'account.deleted', { targetType: 'user', targetId: user.id, actor: user, detail: { email: user.email, role: user.role } });
  await prisma.follow.deleteMany({ where: { targetType: 'user', targetId: user.id } });
  await handOverOwnership(user.id);
  // Off the newsletter list too.
  if (user.newsletterContactId) await unsubscribe(user.newsletterContactId).catch(() => {});
  await prisma.user.delete({ where: { id: user.id } });
  forgetUserAccess(user.id);
  clearSessionCookie(res);
  res.json({ ok: true });
}));
