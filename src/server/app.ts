import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { Repository } from '../lib/repository.js';
import { MISSING_BRANCH_REPAIR_SUBMISSION_ID } from '../lib/submissionBranchRepair.js';
import { resolveCanonicalAppUrl } from '../lib/appUrl.js';
import {
  validateImageMagicBytes,
  uploadPrivatePhoto,
  retrievePhotoImage,
  generateUploadToken,
  MAX_FILE_SIZE_BYTES,
  isBlobConfigured,
} from '../lib/blob.js';
import { getPhotoCountError } from '../lib/photoAttachments.js';
import {
  createSessionToken,
  verifySessionToken,
  createCsrfToken,
  verifyCsrfToken,
  verifyAdminPermissions,
} from '../lib/sessionAuth.js';
import {
  createAdminAuthToken,
  verifyAdminAuthToken,
  consumeAdminAuthToken,
} from '../lib/authTokens.js';
import { validatePasswordStrength, verifyPassword } from '../lib/auth.js';
import { createPersistentRateLimiter } from '../lib/rateLimiter.js';
import { isNeonConfigured } from '../db/index.js';
import {
  emailProvider,
  emailConfigurationError,
  hasGmailConfiguration,
  hasMicrosoftGraphSettings,
  hasOutlookConfiguration,
  isEmailConfigured,
  isGmailConfigured,
  isMicrosoftGraphConfigured,
  isOutlookConfigured,
  isResendConfigured,
  sendRenderedEmail,
  sendWeeklySpiffReportEmail,
} from '../lib/resend.js';
import { formatDollars } from '../lib/formatters.js';
import { formatPhoenixDate, formatPhoenixDateTime } from '../lib/timezone.js';
import { verifyEmailDecisionToken } from '../lib/emailDecisionTokens.js';
import { getEmailTemplateDisplayName } from '../lib/emailTemplates.js';
import {
  canGeneralManagerAccessAdminRoute,
  GENERAL_MANAGER_ROLE,
  isEligibleContactLoginRole,
} from '../lib/generalManagerAccess.js';
import {
  buildWeeklySpiffReportContent,
  getPreviousPhoenixWeek,
  runWeeklySpiffReport,
  runWeeklySpiffReportTest,
  WeeklySpiffReportTestInputError,
} from '../lib/weeklySpiffReport.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

// Trust reverse proxy (e.g. Google Cloud Run, Cloudflare, Vercel edge proxy)
// Ensures req.secure, req.protocol, and client IP headers are accurately recognized
app.set('trust proxy', 1);

// Canonical Application URL - Never construct trusted notification links from arbitrary request headers
const CANONICAL_APP_URL = resolveCanonicalAppUrl();

const DEPLOYMENT_IDENTIFIER =
  process.env.VERCEL_DEPLOYMENT_ID ||
  process.env.VERCEL_GIT_COMMIT_SHA ||
  process.env.VERCEL_URL ||
  'local';

function logApprovalHandlerEntry(
  requestId: string,
  entryPoint: 'email_action' | 'dashboard_decide' | 'dashboard_approve'
): void {
  console.info(
    '[ApprovalHandler]',
    JSON.stringify({
      requestId,
      deploymentId: DEPLOYMENT_IDENTIFIER,
      entryPoint,
      stage: 'approval_handler_entry',
    })
  );
}

// Middleware for parsing JSON with 12MB limit for direct photo buffers
app.use(express.json({ limit: '12mb' }));
app.use(express.urlencoded({ extended: true, limit: '12mb' }));

/**
 * Sets or clears the spiff_admin_session HttpOnly cookie with secure attributes.
 */
function setAdminSessionCookie(res: express.Response, req: express.Request, token: string | null) {
  const isHttps =
    req.secure ||
    req.headers['x-forwarded-proto'] === 'https' ||
    process.env.NODE_ENV === 'production';
  const secureFlag = isHttps ? '; Secure' : '';

  if (token) {
    res.setHeader(
      'Set-Cookie',
      `spiff_admin_session=${encodeURIComponent(
        token
      )}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${secureFlag}`
    );
  } else {
    res.setHeader(
      'Set-Cookie',
      `spiff_admin_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`
    );
  }
}

/**
 * SECURE ADMIN AUTHORIZATION GUARD
 */
async function requireAdmin(req: express.Request, res: express.Response, next: express.NextFunction) {
  let token: string | null = null;

  // 1. Extract session token from Authorization: Bearer <token>
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.substring(7).trim();
  }

  // 2. Or extract from secure httpOnly session cookie
  if (!token && req.headers.cookie) {
    const cookies = req.headers.cookie.split(';');
    for (const c of cookies) {
      const [k, v] = c.trim().split('=');
      if (k === 'spiff_admin_session' && v) {
        token = decodeURIComponent(v);
        break;
      }
    }
  }

  if (!token) {
    return res.status(401).json({
      error: 'Administrator authentication required. Please sign in to access this resource.',
    });
  }

  const payload = verifySessionToken(token);
  if (!payload || !payload.email) {
    return res.status(401).json({
      error: 'Invalid or expired administrator session. Please sign in again.',
    });
  }

  // 3. Verify against explicit administrator allowlist in Neon
  const permCheck = await verifyAdminPermissions(payload.email, payload.iat);
  if (!permCheck.isAuthorized) {
    const isRevoked = permCheck.error?.toLowerCase().includes('revoked');
    return res.status(isRevoked ? 401 : 403).json({
      error: permCheck.error || 'Access denied: You are not authorized as an active administrator.',
    });
  }

  // 3b. Force password change if account is marked with mustChangePassword
  if (
    permCheck.user?.mustChangePassword &&
    req.path !== '/api/admin/change-password' &&
    req.path !== '/api/admin/logout'
  ) {
    return res.status(403).json({
      error: 'First-time login: Password change is required before accessing administrative features.',
      mustChangePassword: true,
    });
  }

  const adminRole = permCheck.user?.role || payload.role || 'Administrator';
  if (adminRole === GENERAL_MANAGER_ROLE) {
    if (!canGeneralManagerAccessAdminRoute(req.method, req.path)) {
      return res.status(403).json({ error: 'General Managers have read-only ledger access.' });
    }

    try {
      const branchIds = await Repository.getGeneralManagerBranchIds(payload.email);
      if (branchIds.length === 0) {
        return res.status(403).json({ error: 'No active branch assignment is configured for this General Manager account.' });
      }
      (req as any).generalManagerBranchIds = branchIds;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unable to verify General Manager branch access.';
      return res.status(500).json({ error: message });
    }
  }

  // 4. CSRF Protection for state-changing mutations
  const mutationMethods = ['POST', 'PUT', 'PATCH', 'DELETE'];
  if (mutationMethods.includes(req.method.toUpperCase())) {
    const csrfToken =
      (req.headers['x-csrf-token'] as string) ||
      (req.body && req.body._csrf) ||
      (req.query && (req.query.csrf as string));

    if (!csrfToken || !verifyCsrfToken(csrfToken, payload.email)) {
      return res.status(403).json({
        error: 'Invalid or missing CSRF token. Request rejected for security.',
      });
    }
  }

  (req as any).adminUser = payload.email;
  (req as any).adminRole = adminRole;
  next();
}

function requireAdministrator(req: express.Request, res: express.Response, next: express.NextFunction) {
  if ((req as any).adminRole !== 'Administrator') {
    return res.status(403).json({ error: 'Only an Administrator can perform this action.' });
  }
  next();
}

// ----------------------------------------------------
// Public Endpoints
// ----------------------------------------------------

// 1. Get active sales reps for submission form
app.get('/api/reps', async (req, res) => {
  try {
    const reps = await Repository.getActiveReps();
    res.json({ reps });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Get active spiffs for submission form
app.get('/api/spiffs', async (req, res) => {
  try {
    const spiffs = await Repository.getActiveSpiffs();
    res.json({ spiffs });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 2b. Get active branches
app.get('/api/branches', async (req, res) => {
  try {
    const branches = await Repository.getActiveBranches();
    res.json({ branches });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 2c. Administrator login
app.post(
  '/api/admin/login',
  createPersistentRateLimiter({ limit: 10, windowMs: 15 * 60 * 1000, prefix: 'login_att' }),
  async (req, res) => {
    try {
      const { email, password } = req.body;
      if (!email || !password) {
        return res.status(400).json({ error: 'Please enter both administrator email and password.' });
      }
      const authResult = await Repository.authenticateAdmin(email, password);
      if (!authResult.success || !authResult.user) {
        return res.status(401).json({ error: authResult.error || 'Invalid credentials' });
      }
      if (
        authResult.user.role === GENERAL_MANAGER_ROLE &&
        (await Repository.getGeneralManagerBranchIds(authResult.user.email)).length === 0
      ) {
        return res.status(403).json({
          error: 'No active branch assignment is configured for this General Manager account.',
        });
      }

      const sessionToken = createSessionToken(
        authResult.user.email,
        authResult.user.name,
        authResult.user.role || 'Administrator'
      );
      const csrfToken = createCsrfToken(authResult.user.email);
      setAdminSessionCookie(res, req, sessionToken);

      res.json({
        success: true,
        email: authResult.user.email,
        name: authResult.user.name,
        role: authResult.user.role || 'Administrator',
        mustChangePassword: Boolean(authResult.user.mustChangePassword),
        csrfToken,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  }
);

// 2d. Check current administrator session status
app.get('/api/admin/session', async (req, res) => {
  let token: string | null = null;
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.substring(7).trim();
  }
  if (!token && req.headers.cookie) {
    const cookies = req.headers.cookie.split(';');
    for (const c of cookies) {
      const [k, v] = c.trim().split('=');
      if (k === 'spiff_admin_session' && v) {
        token = decodeURIComponent(v);
        break;
      }
    }
  }

  if (!token) {
    return res.json({ authenticated: false });
  }

  const payload = verifySessionToken(token);
  if (!payload || !payload.email) {
    return res.json({ authenticated: false });
  }

  const permCheck = await verifyAdminPermissions(payload.email, payload.iat);
  if (!permCheck.isAuthorized) {
    return res.json({ authenticated: false, error: permCheck.error });
  }
  if (
    permCheck.user?.role === GENERAL_MANAGER_ROLE &&
    (await Repository.getGeneralManagerBranchIds(payload.email)).length === 0
  ) {
    return res.json({
      authenticated: false,
      error: 'No active branch assignment is configured for this General Manager account.',
    });
  }

  const csrfToken = createCsrfToken(payload.email);
  res.json({
    authenticated: true,
    user: {
      email: payload.email,
      name: payload.name || permCheck.user?.name,
      role: permCheck.user?.role || payload.role,
      mustChangePassword: Boolean(permCheck.user?.mustChangePassword),
    },
    csrfToken,
  });
});

// 2e. Administrator logout
app.post('/api/admin/logout', (req, res) => {
  setAdminSessionCookie(res, req, null);
  res.json({ success: true });
});

// 2f. Request password reset link
app.post(
  '/api/admin/forgot-password',
  createPersistentRateLimiter({ limit: 5, windowMs: 15 * 60 * 1000, prefix: 'forgot_pwd' }),
  async (req, res) => {
    try {
      const { email } = req.body;
      if (email && typeof email === 'string') {
        const cleanEmail = email.trim().toLowerCase();
        const user = await Repository.getAdminUserByEmail(cleanEmail);
        if (user && user.isAuthorized) {
          const { rawToken } = await createAdminAuthToken({
            adminId: user.id,
            tokenType: 'password_reset',
            createdBy: 'Self-Service Password Reset',
          });
          const resetUrl = `${CANONICAL_APP_URL}/?setup_token=${rawToken}`;

          if (isEmailConfigured) {
            try {
              await sendRenderedEmail({
                to: cleanEmail,
                subject: 'Discount Forklift Spiff Tracker — Administrator Password Reset',
                html: `
                  <div style="font-family: Arial, sans-serif; max-width: 580px; margin: 0 auto; padding: 24px; background: #1e1e1e; color: #f3f4f6; border-radius: 8px;">
                    <h2 style="color: #95EA00; margin-bottom: 16px;">Password Reset Request</h2>
                    <p style="color: #d1d5db; line-height: 1.5;">An administrator password reset was requested for your account (<strong>${cleanEmail}</strong>).</p>
                    <p style="color: #d1d5db; line-height: 1.5;">Click below to set a new secure password. This single-use link expires in 1 hour:</p>
                    <div style="margin: 24px 0;">
                      <a href="${resetUrl}" style="background-color: #A559BD; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">Reset Password</a>
                    </div>
                    <p style="color: #9ca3af; font-size: 12px; margin-top: 24px; border-top: 1px solid #374151; padding-top: 12px;">If you did not request this, please disregard this email. Your existing credentials remain safe.</p>
                  </div>
                `,
                idempotencyKey: `pwd_reset_${user.id}_${Date.now()}`,
              });
            } catch (err: any) {
              console.error('[ForgotPassword] Failed to dispatch reset email:', err);
            }
          } else {
            console.log(`[ForgotPassword] Generated dev/preview reset link for ${cleanEmail}: ${resetUrl}`);
          }
        }
      }

      return res.json({
        success: true,
        message: 'If an active administrator account exists with this email, a password reset link has been dispatched.',
      });
    } catch {
      return res.json({
        success: true,
        message: 'If an active administrator account exists with this email, a password reset link has been dispatched.',
      });
    }
  }
);

// 2g. Verify password setup / reset token
app.get('/api/admin/setup-password/verify', async (req, res) => {
  try {
    const token = req.query.token as string;
    if (!token) {
      return res.status(400).json({ valid: false, error: 'Setup token is required.' });
    }
    const check = await verifyAdminAuthToken(token);
    if (!check.isValid || !check.tokenRecord || !check.adminUser) {
      return res.status(400).json({ valid: false, error: check.error || 'Invalid or expired setup token.' });
    }
    res.json({
      valid: true,
      email: check.adminUser.email,
      name: check.adminUser.name,
      tokenType: check.tokenRecord.tokenType,
    });
  } catch (err: any) {
    res.status(500).json({ valid: false, error: err.message });
  }
});

// 2h. Complete password setup / reset using single-use token
app.post(
  '/api/admin/setup-password/complete',
  createPersistentRateLimiter({ limit: 10, windowMs: 15 * 60 * 1000, prefix: 'setup_pwd' }),
  async (req, res) => {
    try {
      const { token, password } = req.body;
      if (!token || !password) {
        return res.status(400).json({ error: 'Token and new password are required.' });
      }
      const result = await consumeAdminAuthToken(token, password);
      if (!result.success || !result.user) {
        return res.status(400).json({ error: result.error || 'Failed to update administrator password.' });
      }
      res.json({
        success: true,
        message: 'Administrator password established successfully. You may now sign in.',
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  }
);

// 2h-2. Authenticated administrator change-password endpoint
app.post(
  '/api/admin/change-password',
  createPersistentRateLimiter({ limit: 10, windowMs: 15 * 60 * 1000, prefix: 'chg_pwd' }),
  requireAdmin,
  async (req, res) => {
    try {
      const email = (req as any).adminUser;
      const { currentPassword, newPassword } = req.body;

      if (!newPassword) {
        return res.status(400).json({ error: 'New password is required.' });
      }

      const strength = validatePasswordStrength(newPassword);
      if (!strength.isValid) {
        return res.status(400).json({ error: strength.error });
      }

      const user = await Repository.getAdminUserByEmail(email);
      if (!user) {
        return res.status(404).json({ error: 'Administrator account not found.' });
      }

      if (currentPassword && user.passwordHash) {
        const matches = verifyPassword(currentPassword, user.passwordHash);
        if (!matches) {
          return res.status(401).json({ error: 'Current password is incorrect.' });
        }
      }

      if (user.passwordHash && verifyPassword(newPassword, user.passwordHash)) {
        return res.status(400).json({
          error: 'New password must be different from your current or temporary password.',
        });
      }

      await Repository.updateAdminPassword(user.id, newPassword);

      const sessionToken = createSessionToken(
        user.email,
        user.name,
        user.role || 'Administrator'
      );
      const csrfToken = createCsrfToken(user.email);
      setAdminSessionCookie(res, req, sessionToken);

      res.json({
        success: true,
        message: 'Administrator password changed successfully.',
        csrfToken,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  }
);

// 2i. Initial administrator setup bootstrap endpoint
app.post('/api/admin/initial-setup', async (req, res) => {
  try {
    const { email, name, password, secret } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Administrator email and password are required.' });
    }

    const hasConfiguredAdmin = await Repository.hasAnyAdminWithPassword();
    const envSecret = process.env.INITIAL_ADMIN_SECRET;

    if (hasConfiguredAdmin && (!envSecret || secret !== envSecret)) {
      return res.status(403).json({
        error: 'Initial setup is disabled because an administrator account already exists. Please sign in or use password reset.',
      });
    }

    const cleanEmail = email.trim().toLowerCase();
    const strength = validatePasswordStrength(password);
    if (!strength.isValid) {
      return res.status(400).json({ error: strength.error });
    }

    const existing = await Repository.getAdminUserByEmail(cleanEmail);
    if (existing) {
      await Repository.updateAdminPassword(existing.id, password);
    } else {
      await Repository.createAdminUser({
        email: cleanEmail,
        name: name || undefined,
        role: 'Administrator',
        password,
      });
    }

    res.json({
      success: true,
      message: 'Initial administrator account established successfully.',
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Short-lived upload authorization
app.post(
  '/api/upload/authorize',
  createPersistentRateLimiter({ limit: 30, windowMs: 60000, prefix: 'upload_auth' }),
  (req, res) => {
    const { repId } = req.body;
    const tokenData = generateUploadToken(repId);
    res.json({ success: true, ...tokenData });
  }
);

// 4. Upload photo
app.post(
  '/api/upload',
  createPersistentRateLimiter({ limit: 15, windowMs: 60000, prefix: 'upload_file' }),
  async (req, res) => {
    try {
      const { filename, fileBase64, contentType } = req.body;

      if (!filename || !fileBase64 || !contentType) {
        return res.status(400).json({ error: 'Missing required file data.' });
      }

      const buffer = Buffer.from(fileBase64, 'base64');

      if (buffer.length > MAX_FILE_SIZE_BYTES) {
        return res.status(400).json({
          error: `File size exceeds the 10 MB limit (${(buffer.length / (1024 * 1024)).toFixed(2)} MB uploaded).`,
        });
      }

      const magicCheck = validateImageMagicBytes(buffer);
      if (!magicCheck.isValid) {
        return res.status(400).json({ error: magicCheck.error });
      }

      const validContentType = magicCheck.detectedMime || contentType;
      const blobResult = await uploadPrivatePhoto(filename, buffer, validContentType);

      const attachmentId = `att_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const record = await Repository.createAttachment({
        id: attachmentId,
        originalFilename: filename,
        contentType: validContentType,
        fileSizeBytes: buffer.length,
        storageKey: blobResult.storageKey,
      });

      res.json({
        success: true,
        attachmentId: record.id,
        filename: record.originalFilename,
        sizeBytes: record.fileSizeBytes,
      });
    } catch (err: any) {
      console.error('Upload error:', err);
      res.status(500).json({ error: err.message || 'Failed to upload photo.' });
    }
  }
);

// 5. Submit spiff request
app.post(
  '/api/submissions',
  createPersistentRateLimiter({ limit: 20, windowMs: 60000, prefix: 'sub_create' }),
  async (req, res) => {
    try {
      const {
        repId,
        branchId,
        spiffId,
        halfSpiffAmount,
        pandadocsSigned,
        liftName,
        serialSuffix,
        lifts,
        saleDate,
        notes,
        attachmentIds,
        attachmentId,
        idempotencyKey,
      } = req.body;

      if (pandadocsSigned !== true) {
        return res.status(400).json({
          error: 'Please confirm that Pandadocs is signed before submitting.',
        });
      }

      const requestedAttachmentIds = attachmentIds ?? (attachmentId ? [attachmentId] : []);
      if (lifts === undefined) {
        if (!Array.isArray(requestedAttachmentIds)) {
          return res.status(400).json({
            error: 'Please attach a sale photo before submitting your spiff request.',
          });
        }
        const photoCountError = getPhotoCountError(requestedAttachmentIds.length);
        if (photoCountError) {
          return res.status(400).json({ error: photoCountError });
        }
      }

      const result = await Repository.createSubmission({
        repId,
        branchId,
        spiffId,
        halfSpiffAmount,
        pandadocsSigned,
        liftName,
        serialSuffix,
        lifts,
        saleDate,
        notes,
        attachmentIds: requestedAttachmentIds,
        idempotencyKey,
        appUrl: CANONICAL_APP_URL,
      });

      res.json({
        success: true,
        submission: result.submission,
        isDuplicateAttempt: result.isDuplicateAttempt,
        isLiveNeonPersisted: Repository.isLiveDatabaseConnected(),
      });
    } catch (err: any) {
      console.error('Submission error:', err);
      res.status(400).json({ error: err.message });
    }
  }
);

// ----------------------------------------------------
// Protected Administrator Endpoints
// ----------------------------------------------------

function renderEmailActionConfirmation(token: string, decision: 'approve' | 'deny' | 'paid'): string {
  const action = decision === 'paid' ? 'mark this request as paid' : `${decision} this request`;
  const reasonField =
    decision === 'deny'
      ? '<label for="reason">Denial reason</label><textarea id="reason" name="reason" required maxlength="1000" rows="4"></textarea>'
      : '';
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Confirm request action</title></head>
<body style="font-family:Arial,sans-serif;max-width:600px;margin:48px auto;padding:24px;color:#0f172a">
  <h1>Confirm action</h1>
  <p>Select the button below to ${action}. Simply opening this page does not change the request or send email.</p>
  <form method="post" action="/api/email-actions/${encodeURIComponent(token)}">
    <input type="hidden" name="confirmation" value="${decision}">
    ${reasonField}
    <button type="submit" style="margin-top:16px;padding:12px 20px;font-weight:700">Confirm ${decision === 'paid' ? 'Mark as Paid' : decision}</button>
  </form>
</body>
</html>`;
}

async function isEmailActionAuthorized(
  decision: 'approve' | 'deny' | 'paid',
  email: string
): Promise<boolean> {
  const requiredRole = decision === 'paid' ? 'General Manager' : 'Approving Manager';
  const normalizedEmail = email.trim().toLowerCase();
  return (await Repository.getAllContacts()).some(
    (contact) =>
      contact.isActive &&
      contact.role === requiredRole &&
      contact.email.trim().toLowerCase() === normalizedEmail
  );
}

// Signed email links are safe to prefetch: only an explicit POST can perform an action.
app.get('/api/email-actions/:token', async (req, res) => {
  res.set('Cache-Control', 'no-store, max-age=0');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Referrer-Policy', 'no-referrer');

  const token = verifyEmailDecisionToken(req.params.token);
  if (!token) {
    return res.status(400).type('text/plain').send('This email decision link is invalid or has expired.');
  }

  try {
    if (!(await isEmailActionAuthorized(token.decision, token.approverEmail))) {
      return res.status(403).type('text/plain').send('This email action is no longer authorized.');
    }

    return res.status(200).type('html').send(renderEmailActionConfirmation(req.params.token, token.decision));
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unable to process this decision link.';
    return res.status(500).type('text/plain').send(message);
  }
});

app.post('/api/email-actions/:token', async (req, res) => {
  res.set('Cache-Control', 'no-store, max-age=0');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Referrer-Policy', 'no-referrer');

  const token = verifyEmailDecisionToken(req.params.token);
  if (!token) {
    return res.status(400).type('text/plain').send('This email decision link is invalid or has expired.');
  }
  if (req.body?.confirmation !== token.decision) {
    return res.status(400).type('text/plain').send('Confirm this action using the button on the email action page.');
  }
  if (token.decision === 'deny') {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (!reason) {
      return res.status(400).type('text/plain').send('A denial reason is required.');
    }
    if (reason.length > 1000) {
      return res.status(400).type('text/plain').send('The denial reason must be 1000 characters or fewer.');
    }
    req.body.reason = reason;
  }

  try {
    if (!(await isEmailActionAuthorized(token.decision, token.approverEmail))) {
      return res.status(403).type('text/plain').send('This email action is no longer authorized.');
    }

    if (token.decision === 'paid') {
      const updated = await Repository.markPaidSubmission(
        token.submissionId,
        `Email action (${token.approverEmail})`
      );
      return res.status(200).type('text/plain').send(`Request ${updated.id} has been marked as paid.`);
    }

    logApprovalHandlerEntry(token.submissionId, 'email_action');
    const updated = await Repository.decideSubmission(token.submissionId, token.approverEmail, {
      decision: token.decision,
      reasonOrMessage: token.decision === 'deny' ? req.body.reason : undefined,
      recipients: [],
      appUrl: CANONICAL_APP_URL,
    });
    const receiptNotifications =
      token.decision === 'approve'
        ? await Repository.getPaidReceiptNotificationResults(updated.id)
        : [];
    const receiptStatusText = receiptNotifications.length
      ? ` Paid receipt status: ${receiptNotifications
          .map((receipt) => {
            const templateName =
              getEmailTemplateDisplayName(receipt.templateId) || 'Unknown / Legacy';
            const version =
              receipt.templateVersion === null ? '' : ` — v${receipt.templateVersion}`;
            return `${templateName}${version} to ${receipt.recipientEmail}, job ${receipt.notificationJobId}: ${receipt.status}, ${receipt.attemptCount} attempts${receipt.errorMessage ? ` (${receipt.errorMessage})` : ''}${receipt.providerResponse ? ` [provider response: ${receipt.providerResponse}]` : ''}`;
          })
          .join('; ')}.`
      : '';

    const decisionText = token.decision === 'approve' ? 'approved' : 'denied';
    return res
      .status(200)
      .type('text/plain')
      .send(`Request ${updated.id} ${decisionText}. The decision has been recorded.${receiptStatusText}`);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unable to process this decision link.';
    const statusCode = message.includes('already been decided') ? 409 : 400;
    return res.status(statusCode).type('text/plain').send(message);
  }
});

// System status & health
app.get('/api/admin/status', requireAdmin, async (req, res) => {
  res.json({
    isNeonConfigured: Repository.isLiveDatabaseConnected(),
    isResendConfigured,
    isGmailConfigured,
    isMicrosoftGraphConfigured,
    hasMicrosoftGraphSettings,
    isOutlookConfigured,
    isEmailConfigured,
    emailProvider,
    emailConfigurationError,
    hasGmailConfiguration,
    hasOutlookConfiguration,
    isBlobConfigured,
    adminEmail: (req as any).adminUser,
    adminRole: (req as any).adminRole,
    appUrl: CANONICAL_APP_URL,
  });
});

// Get ledger submissions
app.get('/api/admin/submissions', requireAdmin, async (req, res) => {
  try {
    const {
      repId,
      status,
      startDate,
      endDate,
      dateFilterType,
      submissionStartDate,
      submissionEndDate,
      approvalStartDate,
      approvalEndDate,
      saleStartDate,
      saleEndDate,
      search,
      sortBy,
      sortOrder,
      location,
    } = req.query as any;
    const rawPage = req.query.page;
    const rawPageSize = req.query.pageSize;
    const page = rawPage === undefined ? 1 : Number(rawPage);
    const pageSize = rawPageSize === undefined ? 10 : Number(rawPageSize);
    if (
      (rawPage !== undefined &&
        (typeof rawPage !== 'string' || !/^[1-9]\d*$/.test(rawPage) || !Number.isSafeInteger(page))) ||
      (rawPageSize !== undefined &&
        (typeof rawPageSize !== 'string' || !['10', '50', '100'].includes(rawPageSize)))
    ) {
      return res.status(400).json({ error: 'Page must be a positive integer and pageSize must be 10, 50, or 100.' });
    }

    const isGeneralManager = (req as any).adminRole === GENERAL_MANAGER_ROLE;
    const branchIds = isGeneralManager ? (req as any).generalManagerBranchIds : undefined;
    const result = await Repository.getSubmissionsPage({
      repId,
      status,
      startDate,
      endDate,
      dateFilterType,
      submissionStartDate,
      submissionEndDate,
      approvalStartDate,
      approvalEndDate,
      saleStartDate,
      saleEndDate,
      search,
      sortBy,
      sortOrder,
      location: isGeneralManager ? undefined : location,
      branchIds,
      page,
      pageSize: pageSize as 10 | 50 | 100,
    });
    const availableReps = isGeneralManager
      ? await Repository.getSubmissionRepOptions(branchIds)
      : undefined;
    const availableLocations = isGeneralManager
      ? undefined
      : await Repository.getSubmissionLocationOptions();

    res.json({
      submissions: result.submissions,
      ...(availableReps ? { availableReps } : {}),
      ...(availableLocations ? { availableLocations } : {}),
      pagination: {
        page: result.page,
        pageSize,
        totalCount: result.totalCount,
        totalPages: Math.max(1, Math.ceil(result.totalCount / pageSize)),
      },
      summary: {
        pendingCount: result.summary.pendingCount,
        pendingDollarsFormatted: formatDollars(result.summary.pendingDollarsCents),
        pendingDollarsCents: result.summary.pendingDollarsCents,
        approvedUnpaidDollarsFormatted: formatDollars(result.summary.approvedUnpaidDollarsCents),
        approvedUnpaidDollarsCents: result.summary.approvedUnpaidDollarsCents,
        paidDollarsFormatted: formatDollars(result.summary.paidDollarsCents),
        paidDollarsCents: result.summary.paidDollarsCents,
        repApprovalTotals: result.summary.repApprovalTotals,
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Single request detail
app.get('/api/admin/submissions/:id', requireAdmin, async (req, res) => {
  try {
    const sub = await Repository.getSubmissionById(
      req.params.id,
      (req as any).adminRole === GENERAL_MANAGER_ROLE
        ? (req as any).generalManagerBranchIds
        : undefined
    );
    if (!sub) return res.status(404).json({ error: 'Submission not found' });
    res.json({ submission: sub });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/submissions/:id', requireAdmin, requireAdministrator, async (req, res) => {
  try {
    const result = await Repository.deleteSubmission(req.params.id);
    res.json({
      success: true,
      photoCleanupWarning: result.photoCleanupFailures.length
        ? `The submission was deleted, but ${result.photoCleanupFailures.length} photo file(s) could not be removed from storage.`
        : null,
    });
  } catch (err: any) {
    res.status(err.message === 'Submission not found.' ? 404 : 400).json({ error: err.message });
  }
});

// Approve / Deny submission
app.post('/api/admin/submissions/:id/decide', requireAdmin, async (req, res) => {
  try {
    const adminUser = (req as any).adminUser;
    const { decision, reasonOrMessage, recipients } = req.body;
    if (decision === 'approve') {
      logApprovalHandlerEntry(req.params.id, 'dashboard_decide');
    }
    const updated = await Repository.decideSubmission(req.params.id, adminUser, {
      decision,
      reasonOrMessage,
      recipients: recipients || [],
      appUrl: CANONICAL_APP_URL,
    });
    const receiptNotifications = decision === 'approve'
      ? await Repository.getPaidReceiptNotificationResults(updated.id)
      : [];
    res.json({ success: true, submission: updated, receiptNotifications });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Approve submission
app.post('/api/admin/submissions/:id/approve', requireAdmin, async (req, res) => {
  try {
    const adminUser = (req as any).adminUser;
    logApprovalHandlerEntry(req.params.id, 'dashboard_approve');
    const updated = await Repository.approveSubmission(req.params.id, adminUser);
    const receiptNotifications = await Repository.getPaidReceiptNotificationResults(updated.id);
    res.json({ success: true, submission: updated, receiptNotifications });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Reject submission
app.post('/api/admin/submissions/:id/reject', requireAdmin, async (req, res) => {
  try {
    const adminUser = (req as any).adminUser;
    const { reason } = req.body;
    const updated = await Repository.rejectSubmission(req.params.id, adminUser, reason);
    res.json({ success: true, submission: updated });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Mark submission as Paid
app.post('/api/admin/submissions/:id/pay', requireAdmin, async (req, res) => {
  try {
    const adminUser = (req as any).adminUser;
    const isGeneralManager = (req as any).adminRole === GENERAL_MANAGER_ROLE;
    const branchIds = isGeneralManager ? (req as any).generalManagerBranchIds : undefined;
    if (
      isGeneralManager &&
      !(await Repository.getSubmissionById(req.params.id, branchIds))
    ) {
      return res.status(404).json({ error: 'Submission not found.' });
    }
    const updated = await Repository.markPaidSubmission(req.params.id, adminUser, branchIds);
    res.json({ success: true, submission: updated });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Correct submission details
app.post('/api/admin/submissions/:id/correct', requireAdmin, async (req, res) => {
  try {
    const adminUser = (req as any).adminUser;
    const { liftName, serialSuffix, saleDate, notes, amountCents, explanation } = req.body;
    const updated = await Repository.correctSubmission(
      req.params.id,
      adminUser,
      { liftName, serialSuffix, saleDate, notes, amountCents },
      explanation
    );
    res.json({ success: true, submission: updated });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.post(
  '/api/admin/submissions/:id/repair-missing-branch',
  requireAdmin,
  requireAdministrator,
  async (req, res) => {
    if (req.params.id !== MISSING_BRANCH_REPAIR_SUBMISSION_ID) {
      return res.status(404).json({ error: 'Submission not found.' });
    }

    try {
      const branchId = typeof req.body?.branchId === 'string' ? req.body.branchId : '';
      const explanation = typeof req.body?.explanation === 'string' ? req.body.explanation : '';
      const submission = await Repository.repairMissingSubmissionBranch(
        req.params.id,
        branchId,
        (req as any).adminUser,
        explanation
      );
      return res.json({ success: true, submission });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unable to repair the missing branch.';
      return res.status(400).json({ error: message });
    }
  }
);

app.post(
  '/api/admin/submissions/:id/reopen-denied',
  requireAdmin,
  requireAdministrator,
  async (req, res) => {
    try {
      const explanation =
        typeof req.body?.explanation === 'string' ? req.body.explanation : '';
      const updated = await Repository.reopenDeniedSubmission(
        req.params.id,
        (req as any).adminUser,
        explanation
      );
      res.json({ success: true, submission: updated, emailsSent: false });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  }
);

// View attached photo
app.get('/api/admin/attachments/:id/view', requireAdmin, async (req, res) => {
  try {
    const attachment = await Repository.getAttachment(req.params.id);
    if (!attachment) {
      return res.status(404).json({ error: 'Attachment not found.' });
    }
    if (
      (req as any).adminRole === GENERAL_MANAGER_ROLE &&
      (!attachment.submissionId ||
        !(await Repository.getSubmissionById(
          attachment.submissionId,
          (req as any).generalManagerBranchIds
        )))
    ) {
      return res.status(404).json({ error: 'Attachment not found.' });
    }

    const photoData = await retrievePhotoImage(attachment.storageKey);
    if (photoData) {
      res.setHeader('Content-Type', photoData.contentType || attachment.contentType || 'image/jpeg');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      return res.send(photoData.buffer);
    }

    if (attachment.storageKey.startsWith('http')) {
      return res.redirect(attachment.storageKey);
    }

    return res.status(404).json({ error: 'Photo data could not be retrieved from storage.' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Download attached photo
app.get('/api/admin/attachments/:id/download', requireAdmin, async (req, res) => {
  try {
    const attachment = await Repository.getAttachment(req.params.id);
    if (!attachment) {
      return res.status(404).json({ error: 'Attachment not found.' });
    }
    if (
      (req as any).adminRole === GENERAL_MANAGER_ROLE &&
      (!attachment.submissionId ||
        !(await Repository.getSubmissionById(
          attachment.submissionId,
          (req as any).generalManagerBranchIds
        )))
    ) {
      return res.status(404).json({ error: 'Attachment not found.' });
    }

    const photoData = await retrievePhotoImage(attachment.storageKey);
    if (photoData) {
      res.setHeader('Content-Type', photoData.contentType || attachment.contentType || 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${attachment.originalFilename || 'sale-photo.jpg'}"`);
      return res.send(photoData.buffer);
    }

    if (attachment.storageKey.startsWith('http')) {
      return res.redirect(attachment.storageKey);
    }

    return res.status(404).json({ error: 'Photo data could not be retrieved from storage.' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// CSV Export
app.get('/api/admin/export/csv', requireAdmin, async (req, res) => {
  try {
    const {
      repId,
      status,
      startDate,
      endDate,
      dateFilterType,
      submissionStartDate,
      submissionEndDate,
      approvalStartDate,
      approvalEndDate,
      saleStartDate,
      saleEndDate,
      search,
      sortBy,
      sortOrder,
      location,
    } = req.query as any;
    const isGeneralManager = (req as any).adminRole === GENERAL_MANAGER_ROLE;
    const submissions = await Repository.getSubmissions({
      repId,
      status,
      startDate,
      endDate,
      dateFilterType,
      submissionStartDate,
      submissionEndDate,
      approvalStartDate,
      approvalEndDate,
      saleStartDate,
      saleEndDate,
      search,
      sortBy,
      sortOrder,
      location: isGeneralManager ? undefined : location,
      branchIds: isGeneralManager ? (req as any).generalManagerBranchIds : undefined,
    });

    const headers = [
      'Request ID',
      'Sales Rep',
      'Branch',
      'Forklift Model',
      'Serial Suffix',
      'Lift Count',
      'Lift Details',
      'Spiff Program',
      'Configured Spiff Amount',
      'Spiff Amount',
      'Sale Date',
      'Submitted At (Phoenix)',
      'Status',
      'Approved At (Phoenix)',
      'Approved By',
      'Paid At (Phoenix)',
      'Paid By',
      'Photo Link',
      'Notes',
    ];

    const rows = submissions.map((s) => {
      const lifts = s.lifts?.length
        ? s.lifts
        : [{ liftName: s.liftName, serialSuffix: s.serialSuffix }];
      const liftDetails = lifts
        .map((lift, index) => `Lift ${index + 1}: ${lift.liftName} (...${lift.serialSuffix})`)
        .join('; ');
      const photoLinks = (s.attachments || (s.attachment ? [s.attachment] : []))
        .map((attachment) => `${CANONICAL_APP_URL}/api/admin/attachments/${attachment.id}/view`)
        .join('; ');
      return [
        s.id,
        `"${s.snapshotRepName.replace(/"/g, '""')}"`,
        `"${(s.snapshotBranchName || '').replace(/"/g, '""')}"`,
        `"${s.liftName.replace(/"/g, '""')}"`,
        `'${s.serialSuffix}`,
        String(lifts.length),
        `"${liftDetails.replace(/"/g, '""')}"`,
        `"${s.snapshotSpiffName.replace(/"/g, '""')}"`,
        s.snapshotProgramAmountCents != null
          ? (s.snapshotProgramAmountCents / 100).toFixed(2)
          : s.isHalfSpiffAmount ? '' : (s.snapshotAmountCents / 100).toFixed(2),
        (s.snapshotAmountCents / 100).toFixed(2),
        formatPhoenixDate(s.saleDate),
        formatPhoenixDateTime(s.submittedAt),
        s.status,
        formatPhoenixDateTime(s.approvedAt),
        s.approvedBy || '',
        formatPhoenixDateTime(s.paidAt),
        s.paidBy || '',
        photoLinks || 'No photo',
        `"${(s.notes || '').replace(/"/g, '""')}"`,
      ];
    });

    const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\r\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="discount-forklift-spiffs-${Date.now()}.csv"`
    );
    res.send(csvContent);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Reps CRUD
app.get('/api/admin/reps', requireAdmin, async (req, res) => {
  try {
    const reps = await Repository.getAllReps();
    res.json({ reps });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/reps', requireAdmin, async (req, res) => {
  try {
    const { name, email, branch, assignedGmIds, displayOrder } = req.body;
    const rep = await Repository.createRep({ name, email, branch, assignedGmIds, displayOrder });
    res.json({ success: true, rep });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.patch('/api/admin/reps/:id', requireAdmin, async (req, res) => {
  try {
    const { name, email, branch, assignedGmIds, isActive, displayOrder } = req.body;
    const rep = await Repository.updateRep(req.params.id, {
      name,
      email,
      branch,
      assignedGmIds,
      isActive,
      displayOrder,
    });
    res.json({ success: true, rep });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/admin/reps/:id', requireAdmin, requireAdministrator, async (req, res) => {
  try {
    await Repository.deleteRep(req.params.id);
    res.json({ success: true });
  } catch (err: any) {
    res.status(err.message === 'Sales rep not found.' ? 404 : 400).json({ error: err.message });
  }
});

// Admin Notification Contacts CRUD
app.get('/api/admin/contacts', requireAdmin, async (req, res) => {
  try {
    const contacts = await Repository.getAllContacts();
    res.json({ contacts });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/active-notification-contacts', requireAdmin, async (req, res) => {
  try {
    const contacts = await Repository.getConfiguredActiveContacts();
    res.json({ contacts });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/contacts', requireAdmin, async (req, res) => {
  try {
    const { name, email, role, branch, isDefaultAccounting } = req.body;
    const contact = await Repository.createContact({
      name,
      email,
      role,
      branch,
      isDefaultAccounting,
    });
    res.json({ success: true, contact });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.patch('/api/admin/contacts/:id', requireAdmin, async (req, res) => {
  try {
    const { name, email, role, branch, isDefaultAccounting, isActive } = req.body;
    const contact = await Repository.updateContact(req.params.id, {
      name,
      email,
      role,
      branch,
      isDefaultAccounting,
      isActive,
    });
    res.json({ success: true, contact });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/admin/contacts/:id', requireAdmin, requireAdministrator, async (req, res) => {
  try {
    await Repository.deleteContact(req.params.id);
    res.json({ success: true });
  } catch (err: any) {
    res.status(err.message === 'Notification contact not found.' ? 404 : 400).json({ error: err.message });
  }
});

// Admin Branches CRUD
app.get('/api/admin/branches', requireAdmin, async (req, res) => {
  try {
    const branches = await Repository.getAllBranches();
    res.json({ branches });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/branches', requireAdmin, async (req, res) => {
  try {
    const { name, code, address, displayOrder } = req.body;
    const branch = await Repository.createBranch({ name, code, address, displayOrder });
    res.json({ success: true, branch });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.patch('/api/admin/branches/:id', requireAdmin, async (req, res) => {
  try {
    const { name, code, address, isActive, displayOrder } = req.body;
    const branch = await Repository.updateBranch(req.params.id, {
      name,
      code,
      address,
      isActive,
      displayOrder,
    });
    res.json({ success: true, branch });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/admin/branches/:id', requireAdmin, requireAdministrator, async (req, res) => {
  try {
    const success = await Repository.deleteBranch(req.params.id);
    res.json({ success });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Admin Spiffs CRUD
app.get('/api/admin/spiffs', requireAdmin, async (req, res) => {
  try {
    const spiffs = await Repository.getAllSpiffs();
    res.json({ spiffs });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/spiffs', requireAdmin, requireAdministrator, async (req, res) => {
  try {
    const { name, description, eligibilityRequirements, amountCents, isMultiLift, displayOrder } = req.body;
    const spiff = await Repository.createSpiff({
      name,
      description,
      eligibilityRequirements,
      amountCents,
      isMultiLift,
      displayOrder,
    });
    res.json({ success: true, spiff });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.patch('/api/admin/spiffs/:id', requireAdmin, requireAdministrator, async (req, res) => {
  try {
    const { name, description, eligibilityRequirements, amountCents, isMultiLift, isActive, displayOrder } =
      req.body;
    const spiff = await Repository.updateSpiff(req.params.id, {
      name,
      description,
      eligibilityRequirements,
      amountCents,
      isMultiLift,
      isActive,
      displayOrder,
    });
    res.json({ success: true, spiff });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/admin/spiffs/:id', requireAdmin, requireAdministrator, async (req, res) => {
  try {
    await Repository.deleteSpiff(req.params.id);
    res.json({ success: true });
  } catch (err: any) {
    res.status(err.message === 'Spiff program not found.' ? 404 : 400).json({ error: err.message });
  }
});

// App Settings & Email Notification Jobs
app.get('/api/admin/settings', requireAdmin, async (req, res) => {
  try {
    const recipientEmail = await Repository.getSetting(
      'notification_recipient_email',
      ''
    );
    res.json({ notificationRecipientEmail: recipientEmail });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/settings', requireAdmin, async (req, res) => {
  try {
    const adminUser = (req as any).adminUser;
    const { notificationRecipientEmail } = req.body;
    if (notificationRecipientEmail) {
      await Repository.setSetting(
        'notification_recipient_email',
        notificationRecipientEmail.trim(),
        adminUser
      );
    }
    res.json({ success: true });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/admin/email-jobs', requireAdmin, async (req, res) => {
  try {
    const jobs = await Repository.getEmailJobs();
    res.json({ jobs });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/email-jobs/:id/retry', requireAdmin, async (req, res) => {
  try {
    const job = await Repository.retryNotification(req.params.id, CANONICAL_APP_URL);
    res.json({ success: true, job });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.post(
  '/api/admin/submissions/:id/paid-receipt/recover',
  requireAdmin,
  requireAdministrator,
  async (req, res) => {
    try {
      const receiptNotifications = await Repository.recoverPaidReceiptNotifications(
        req.params.id,
        CANONICAL_APP_URL
      );
      res.json({ success: true, receiptNotifications });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  }
);

// Editable Email Templates API
app.get('/api/admin/email-templates', requireAdmin, async (req, res) => {
  try {
    const templates = await Repository.getAllEmailTemplates();
    res.json({ templates });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/email-templates/:id', requireAdmin, async (req, res) => {
  try {
    const template = await Repository.getEmailTemplate(req.params.id);
    res.json({ template });
  } catch (err: any) {
    res.status(404).json({ error: err.message });
  }
});

app.get('/api/admin/email-templates/:id/versions', requireAdmin, async (req, res) => {
  try {
    const versions = await Repository.getEmailTemplateVersions(req.params.id);
    res.json({ versions });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/email-templates/:id', requireAdmin, async (req, res) => {
  try {
    const adminUser = (req as any).adminUser;
    const { subject, bodyHtml, changeSummary } = req.body;
    const updated = await Repository.updateEmailTemplate(
      req.params.id,
      { subject, bodyHtml, changeSummary },
      adminUser
    );
    res.json({ success: true, template: updated });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/admin/email-templates/:id/restore-default', requireAdmin, async (req, res) => {
  try {
    const adminUser = (req as any).adminUser;
    const restored = await Repository.restoreDefaultEmailTemplate(req.params.id, adminUser);
    res.json({ success: true, template: restored });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.post(
  '/api/admin/email-templates/:id/test-send',
  requireAdmin,
  createPersistentRateLimiter({ limit: 10, windowMs: 60000, prefix: 'email_test' }),
  async (req, res) => {
    try {
      const adminUser = (req as any).adminUser;
      const { testEmail, subject, bodyHtml } = req.body;
      const result = await Repository.sendTestEmailTemplate({
        templateId: req.params.id,
        testEmail,
        customSubject: subject,
        customBodyHtml: bodyHtml,
        adminUser,
      });
      res.json({ ...result });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  }
);

app.get(
  '/api/admin/weekly-spiff-report/preview',
  requireAdmin,
  requireAdministrator,
  async (_req, res) => {
    try {
      const now = new Date();
      const week = getPreviousPhoenixWeek(now);
      const submissions = await Repository.getWeeklySpiffReportSubmissions(
        week.startUtc,
        week.endExclusiveUtc
      );
      const content = buildWeeklySpiffReportContent(now, submissions);
      res.json({
        weekStart: content.week.weekStart,
        weekEnd: content.week.weekEnd,
        subject: content.subject,
        html: content.html,
        csv: content.csv,
        filename: content.filename,
        submissionCount: content.submissionCount,
      });
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error });
    }
  }
);

app.post(
  '/api/admin/weekly-spiff-report/test-send',
  requireAdmin,
  requireAdministrator,
  createPersistentRateLimiter({ limit: 5, windowMs: 60 * 60 * 1000, prefix: 'weekly_report_test' }),
  async (req, res) => {
    try {
      const testEmail =
        typeof req.body?.testEmail === 'string' ? req.body.testEmail : '';
      const accountingContacts = (await Repository.getAllContacts())
        .filter((contact) => contact.role === 'Accounting')
        .map((contact) => contact.email);
      const result = await runWeeklySpiffReportTest(
        new Date(),
        (req as any).adminUser,
        testEmail,
        {
          getAccountingAddresses: async () => accountingContacts,
          getSubmissions: (startUtc, endExclusiveUtc) =>
            Repository.getWeeklySpiffReportSubmissions(startUtc, endExclusiveUtc),
          createTestSend: (input) => Repository.createWeeklySpiffReportTestSend(input),
          finishTestSend: (id, sendResult) =>
            Repository.finishWeeklySpiffReportTestSend(id, sendResult),
          sendEmail: (email) => sendWeeklySpiffReportEmail(email),
        }
      );
      if (result.status === 'failed') {
        return res.status(502).json({ success: false, ...result });
      }
      res.json({ success: true, ...result });
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err);
      res
        .status(err instanceof WeeklySpiffReportTestInputError ? 400 : 500)
        .json({ error });
    }
  }
);

// Quick-start loader for initial setup
app.post('/api/admin/presets', requireAdmin, async (req, res) => {
  try {
    const result = Repository.loadQuickStartPresets();
    res.json({ success: true, ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Admin Users Management
app.get('/api/admin/users', requireAdmin, async (req, res) => {
  try {
    const users = await Repository.getAllAdminUsers();
    res.json({ users });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users', requireAdmin, (_req, res) => {
  res.status(403).json({
    error: 'Use the single-use invitation flow to create Administrator or Notification Contact logins.',
  });
});

app.patch('/api/admin/users/:id/password', requireAdmin, async (req, res) => {
  try {
    const { password } = req.body;
    await Repository.updateAdminPassword(req.params.id, password);
    res.json({ success: true });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.patch('/api/admin/users/:id/status', requireAdmin, async (req, res) => {
  try {
    const { isAuthorized } = req.body;
    await Repository.toggleAdminStatus(req.params.id, Boolean(isAuthorized));
    res.json({ success: true });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.patch('/api/admin/users/:id/role', requireAdmin, requireAdministrator, async (req, res) => {
  try {
    const { role } = req.body;
    await Repository.updateAdminRole(req.params.id, role);
    res.json({ success: true });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/admin/users/:id', requireAdmin, async (req, res) => {
  try {
    const adminUser = (req as any).adminUser;
    const success = await Repository.deleteAdminUser(req.params.id, adminUser);
    res.json({ success });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Invite a new Administrator account that is not already linked to a contact or login.
app.post('/api/admin/invite', requireAdmin, requireAdministrator, async (req, res) => {
  try {
    const { email, name, role } = req.body;
    if (typeof email !== 'string' || !email.trim()) {
      return res.status(400).json({ error: 'Administrator email is required.' });
    }
    if (role !== undefined && role !== 'Administrator') {
      return res.status(400).json({ error: 'This invitation flow only creates Administrator accounts.' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const contact = (await Repository.getAllContacts()).find(
      (candidate) => candidate.email.trim().toLowerCase() === cleanEmail
    );
    if (contact) {
      return res.status(409).json({
        error: `This email belongs to a Notification Contact (${contact.role}). Invite the contact without changing their role.`,
      });
    }

    const existing = await Repository.getAdminUserByEmail(cleanEmail);
    if (existing) {
      return res.status(409).json({ error: 'An account already exists for this email address.' });
    }

    const newUser = await Repository.createAdminUser({
      email: cleanEmail,
      name: typeof name === 'string' ? name.trim() : undefined,
      role: 'Administrator',
    });
    const { rawToken, expiresAt } = await createAdminAuthToken({
      adminId: newUser.id,
      tokenType: 'invite',
      createdBy: (req as any).adminUser,
    });

    const inviteUrl = `${CANONICAL_APP_URL}/?setup_token=${rawToken}`;
    res.json({
      success: true,
      inviteUrl,
      expiresAt,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/admin/invite-contact', requireAdmin, async (req, res) => {
  try {
    const contactId = typeof req.body?.contactId === 'string' ? req.body.contactId.trim() : '';
    if (!contactId) {
      return res.status(400).json({ error: 'Select a Notification Contact to invite.' });
    }
    if (req.body?.role !== undefined || req.body?.email !== undefined) {
      return res.status(400).json({
        error: 'Contact invitations accept only a contact ID; role and email are read from the contact record.',
      });
    }

    const contacts = await Repository.getAllContacts();
    const contact = contacts.find((candidate) => candidate.id === contactId);
    if (!contact || !contact.isActive) {
      return res.status(404).json({ error: 'Active Notification Contact not found.' });
    }
    if (!isEligibleContactLoginRole(contact.role)) {
      return res.status(403).json({ error: 'This Notification Contact role is not eligible for login access.' });
    }

    const sameEmailContacts = contacts.filter(
      (candidate) =>
        candidate.email.trim().toLowerCase() === contact.email.trim().toLowerCase() &&
        candidate.isActive
    );
    if (sameEmailContacts.some((candidate) => candidate.role !== contact.role)) {
      return res.status(409).json({
        error: 'This email has active Notification Contacts with different roles. Resolve the contact records before inviting.',
      });
    }
    if (
      contact.role === GENERAL_MANAGER_ROLE &&
      (await Repository.getGeneralManagerBranchIds(contact.email)).length === 0
    ) {
      return res.status(400).json({
        error: 'Assign this General Manager contact to an active branch before inviting them.',
      });
    }

    const existing = await Repository.getAdminUserByEmail(contact.email);
    if (existing) {
      return res.status(409).json({
        error: existing.role === contact.role
          ? 'This contact already has a login account. Use the existing account’s password setup or reset link.'
          : `This contact already has an account with the ${existing.role} role. Resolve the account role before inviting.`,
      });
    }

    const user = await Repository.createAdminUser({
      email: contact.email,
      name: contact.name,
      role: contact.role,
    });
    const { rawToken, expiresAt } = await createAdminAuthToken({
      adminId: user.id,
      tokenType: 'invite',
      createdBy: (req as any).adminUser,
    });

    res.json({
      success: true,
      contact: { id: contact.id, name: contact.name, email: contact.email, role: contact.role },
      inviteUrl: `${CANONICAL_APP_URL}/?setup_token=${rawToken}`,
      expiresAt,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Password reset link generator
app.post('/api/admin/users/:id/reset-link', requireAdmin, async (req, res) => {
  try {
    const user = await Repository.getAdminUserById(req.params.id);
    if (!user) {
      return res.status(404).json({ error: 'Administrator not found.' });
    }

    const { rawToken, expiresAt } = await createAdminAuthToken({
      adminId: user.id,
      tokenType: 'password_reset',
      createdBy: (req as any).adminUser,
    });

    const resetUrl = `${CANONICAL_APP_URL}/?setup_token=${rawToken}`;
    res.json({
      success: true,
      resetUrl,
      expiresAt,
      token: rawToken,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Scheduled Cron Endpoints (Vercel Cron compatible)
app.all('/api/cron/retry-notifications', async (req, res) => {
  const authHeader = req.headers['authorization'];
  const expectedSecret = process.env.CRON_SECRET;
  if (!expectedSecret || !authHeader || authHeader !== `Bearer ${expectedSecret}`) {
    return res.status(401).json({
      error: 'Unauthorized cron request: Authorization header with Bearer CRON_SECRET is required.',
    });
  }

  try {
    const result = await Repository.processDueEmailJobs(CANONICAL_APP_URL);
    res.json({
      success: true,
      processedCount: result.processedCount,
      jobs: result.results,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.all('/api/cron/weekly-spiff-report', async (req, res) => {
  const authHeader = req.headers['authorization'];
  const expectedSecret = process.env.CRON_SECRET;
  if (!expectedSecret || !authHeader || authHeader !== `Bearer ${expectedSecret}`) {
    return res.status(401).json({
      error: 'Unauthorized cron request: Authorization header with Bearer token is required.',
    });
  }

  try {
    const result = await runWeeklySpiffReport(new Date(), {
      getAccountingRecipients: async () =>
        (await Repository.getActiveContacts())
          .filter((contact) => contact.role === 'Accounting')
          .map((contact) => contact.email),
      getSubmissions: (startUtc, endExclusiveUtc) =>
        Repository.getWeeklySpiffReportSubmissions(startUtc, endExclusiveUtc),
      claimWeek: (weekStart) => Repository.claimWeeklySpiffReport(weekStart),
      finishWeek: (weekStart, reportResult) =>
        Repository.finishWeeklySpiffReport(weekStart, reportResult),
      sendEmail: (email) => sendWeeklySpiffReportEmail(email),
      logError: (message) => console.error(message),
      logInfo: (message) => console.info(message),
    });

    if (result.status === 'failed') {
      return res.status(502).json({ success: false, ...result });
    }
    if (result.status === 'skipped') {
      return res.status(503).json({ success: false, ...result });
    }
    res.json({ success: true, ...result });
  } catch (err: unknown) {
    const error = err instanceof Error ? err.message : String(err);
    console.error('[WeeklySpiffReport] Cron execution failed:', error);
    res.status(500).json({ error });
  }
});

// Resend Provider Webhooks
app.post('/api/webhooks/resend', async (req, res) => {
  try {
    const { type, data } = req.body || {};
    const emailId = data?.email_id || data?.id;
    if (emailId && type) {
      await Repository.recordWebhookEvent(emailId, type, data);
    }
    res.json({ received: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.all('/api/cron/cleanup-uploads', async (req, res) => {
  const authHeader = req.headers['authorization'];
  const expectedSecret = process.env.CRON_SECRET;
  if (!expectedSecret || !authHeader || authHeader !== `Bearer ${expectedSecret}`) {
    return res.status(401).json({
      error: 'Unauthorized cron request: Authorization header with Bearer CRON_SECRET is required.',
    });
  }

  try {
    const cleanupResult = await Repository.cleanupAbandonedUploads();
    const count = typeof cleanupResult === 'number' ? cleanupResult : cleanupResult?.cleanedCount ?? 0;
    res.json({ success: true, cleanedCount: count });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Explicit Catch-All for unknown API paths -> JSON 404
app.all('/api/*', (req, res) => {
  res.status(404).json({ error: 'API route not found' });
});

/**
 * Secure Server-Side Seed Process
 */
export async function ensureInitialAdminFromEnv() {
  const initialPassword = process.env.INITIAL_ADMIN_PASSWORD;
  const email = process.env.INITIAL_ADMIN_EMAIL?.trim().toLowerCase() || 'caleb@discountforkliftphoenix.com';
  const name = process.env.INITIAL_ADMIN_NAME || 'Caleb Vance';

  if (!initialPassword) {
    return;
  }

  try {
    const result = await Repository.seedOrUpdateInitialAdmin({
      email,
      name,
      initialPassword,
      role: 'Administrator',
    });

    if (result.action === 'created' || result.action === 'password_set') {
      console.log(`[Admin Seed] Securely provisioned initial administrator (${email}) from server environment.`);
    } else if (result.action === 'granted_role') {
      console.log(`[Admin Seed] Verified existing administrator account (${email}). Granted Administrator role; existing password preserved.`);
    }
  } catch (err: any) {
    console.error('[Admin Seed] Error establishing initial administrator from environment:', err.message);
  }
}

export { app };
export default app;
