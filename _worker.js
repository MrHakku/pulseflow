import { handlePosts, ensurePostsTable } from './src/posts.js';
import { ensureMetaPagesTable, syncMetaPagesAndInstagram, publishPostToMeta } from './src/meta.js';

const PLAN_NAME = 'Netflix Monthly';
const PLAN_PRICE_NPR = 300;
const TRIAL_DAYS = 7;

const DEFAULT_AI_TEXT_MODELS = [
  '@cf/meta/llama-4-scout-17b-16e-instruct',
  '@cf/google/gemma-4-26b-a4b-it',
];

const DEFAULT_AI_VISION_MODELS = [
  '@cf/google/gemma-4-26b-a4b-it',
  '@cf/meta/llama-4-scout-17b-16e-instruct',
];

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(hashBuffer)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function generateSixDigitCode() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(100000 + (arr[0] % 900000));
}

function getSigningSecret(env) {
  if (!env.SESSION_SECRET) {
    throw new Error('SESSION_SECRET is missing in Cloudflare secrets.');
  }
  return env.SESSION_SECRET;
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

function parseCookies(request) {
  const header = request.headers.get('Cookie') || '';
  const cookies = {};
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k) cookies[k] = decodeURIComponent(v.join('='));
  }
  return cookies;
}

async function createSessionToken(user, secret) {
  const payload = btoa(
    JSON.stringify({
      id: user.id,
      email: user.email,
      name: user.name,
      exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
    })
  );
  const sig = await sha256Hex(`${payload}:${secret}`);
  return `${payload}.${sig}`;
}

async function verifySessionToken(token, secret) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expectedSig = await sha256Hex(`${payload}:${secret}`);
  if (sig !== expectedSig) return null;
  try {
    const parsed = JSON.parse(atob(payload));
    if (!parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function getAuthenticatedUser(request, env) {
  const secret = getSigningSecret(env);
  const authHeader = request.headers.get('Authorization') || '';
  if (authHeader.startsWith('Bearer ')) {
    const user = await verifySessionToken(authHeader.slice(7).trim(), secret);
    if (user) return user;
  }
  const cookies = parseCookies(request);
  if (cookies.pf_session) {
    return await verifySessionToken(cookies.pf_session, secret);
  }
  return null;
}

function buildSubscriptionSummary(userRow) {
  const now = Date.now();
  const trialEndsMs = userRow.trial_ends_at ? new Date(userRow.trial_ends_at).getTime() : 0;
  const periodEndMs = userRow.current_period_end ? new Date(userRow.current_period_end).getTime() : 0;

  let status = userRow.subscription_status || 'trialing';
  if (status === 'active' && periodEndMs && now > periodEndMs) {
    status = 'expired';
  } else if (status === 'trialing' && trialEndsMs && now > trialEndsMs) {
    status = 'expired';
  }

  const daysRemaining =
    status === 'trialing' && trialEndsMs
      ? Math.max(0, Math.ceil((trialEndsMs - now) / (24 * 60 * 60 * 1000)))
      : 0;

  return {
    plan_name: PLAN_NAME,
    plan_price_npr: PLAN_PRICE_NPR,
    status,
    trial_days: TRIAL_DAYS,
    trial_ends_at: userRow.trial_ends_at || null,
    current_period_end: userRow.current_period_end || null,
    days_remaining: daysRemaining,
    has_access: status === 'active' || status === 'trialing',
    netflix: {
      profile_name: userRow.netflix_profile || null,
      tier: userRow.netflix_tier || '4K Profile',
      pin_set: Boolean(userRow.netflix_pin),
    },
  };
}

async function getSubscriptionForSession(request, env) {
  const sessionUser = await getAuthenticatedUser(request, env);
  if (!sessionUser) return null;
  const row = await env.DB.prepare(
    `SELECT subscription_status, plan_price_npr, trial_ends_at, current_period_end,
            netflix_profile, netflix_pin, netflix_tier
     FROM users WHERE id = ?`
  ).bind(sessionUser.id).first();
  if (!row) return null;
  return buildSubscriptionSummary(row);
}

async function sendVerificationEmail(env, toEmail, code) {
  if (!env.RESEND_API_KEY) {
    console.log(`[PulseFlow Verification] RESEND_API_KEY missing | Email: ${toEmail} | Code: ${code}`);
    return { sent: false, error: 'RESEND_API_KEY is not set in Cloudflare secrets' };
  }

  const fromAddr = env.VERIFICATION_FROM_EMAIL || 'PulseFlow <noreply@sangitshrestha.com.np>';

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: fromAddr,
        to: [toEmail],
        subject: 'Verify your PulseFlow email address',
        text: `Your PulseFlow verification code is ${code}. It expires in 15 minutes. After verifying, you get a 1-week free trial followed by ${PLAN_NAME} at NPR ${PLAN_PRICE_NPR}/month.`,
        html: `
          <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px;">
            <h2 style="margin:0 0 12px;">Verify your PulseFlow email</h2>
            <p style="color:#475569;font-size:14px;">Enter this 6-digit verification code to activate your account:</p>
            <div style="font-size:28px;font-weight:700;letter-spacing:6px;padding:14px 18px;background:#f1f5f9;border-radius:10px;display:inline-block;margin:12px 0;">
              ${code}
            </div>
            <p style="color:#64748b;font-size:12px;">This code expires in 15 minutes. After verifying, you receive a 7-day free trial followed by ${PLAN_NAME} at NPR ${PLAN_PRICE_NPR}/month.</p>
          </div>
        `,
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      console.error(`[PulseFlow Resend Error] HTTP ${res.status}: ${errText}`);
      return { sent: false, status: res.status, error: `HTTP ${res.status}: ${errText}` };
    }

    const data = await res.json().catch(() => ({}));
    console.log(`[PulseFlow Resend Sent] To: ${toEmail} | ID: ${data.id || 'ok'}`);
    return { sent: true, id: data.id };
  } catch (err) {
    console.error(`[PulseFlow Resend Exception] ${err?.message || err}`);
    return { sent: false, error: err?.message || 'network-error' };
  }
}

function base64UrlToBytes(str) {
  const normalized = str.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function parseAndVerifyMetaSignedRequest(signedRequest, appSecret) {
  if (!signedRequest || !appSecret || !signedRequest.includes('.')) {
    return null;
  }
  const [encodedSig, encodedPayload] = signedRequest.split('.', 2);
  const sigBytes = base64UrlToBytes(encodedSig);
  const payloadBytes = base64UrlToBytes(encodedPayload);

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(appSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  );

  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    sigBytes,
    new TextEncoder().encode(encodedPayload)
  );
  if (!valid) return null;

  return JSON.parse(new TextDecoder().decode(payloadBytes));
}

async function verifyMetaWebhookSignature(rawBody, signatureHeader, appSecret) {
  if (!signatureHeader || !appSecret || !signatureHeader.startsWith('sha256=')) {
    return false;
  }

  const hexSig = signatureHeader.slice('sha256='.length).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hexSig)) {
    return false;
  }

  const sigBytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    sigBytes[i] = parseInt(hexSig.slice(i * 2, i * 2 + 2), 16);
  }

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(appSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  );

  return await crypto.subtle.verify(
    'HMAC',
    key,
    sigBytes,
    new TextEncoder().encode(rawBody)
  );
}

function parseDataUrl(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) {
    return null;
  }
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return null;

  const meta = dataUrl.slice(5, commaIdx);
  const base64Data = dataUrl.slice(commaIdx + 1);
  const mimeType = meta.split(';')[0] || 'image/png';
  const isBase64 = meta.includes(';base64');

  const rawStr = isBase64 ? atob(base64Data) : decodeURIComponent(base64Data);
  const bytes = new Uint8Array(rawStr.length);
  for (let i = 0; i < rawStr.length; i++) {
    bytes[i] = rawStr.charCodeAt(i);
  }

  return { mimeType, base64: base64Data, bytes };
}

function extractAiText(aiResult) {
  if (!aiResult) return '';
  if (typeof aiResult === 'string') return aiResult.trim();
  if (typeof aiResult.response === 'string' && aiResult.response.trim()) {
    return aiResult.response.trim();
  }
  if (typeof aiResult.result?.response === 'string' && aiResult.result.response.trim()) {
    return aiResult.result.response.trim();
  }
  const choiceContent = aiResult.choices?.[0]?.message?.content;
  if (typeof choiceContent === 'string' && choiceContent.trim()) {
    return choiceContent.trim();
  }
  return '';
}

async function generateCaptionWithWorkersAi(env, { promptText, platform, title, imageDataUrl, videoMeta, mode }) {
  const parsedImg = parseDataUrl(imageDataUrl);
  const candidates = parsedImg
    ? [
        ...(env.AI_VISION_MODEL ? [String(env.AI_VISION_MODEL).trim()] : []),
        ...DEFAULT_AI_VISION_MODELS,
        ...(env.AI_TEXT_MODEL ? [String(env.AI_TEXT_MODEL).trim()] : []),
      ]
    : [
        ...(env.AI_TEXT_MODEL ? [String(env.AI_TEXT_MODEL).trim()] : []),
        ...DEFAULT_AI_TEXT_MODELS,
      ];

  const uniqueModels = candidates.filter((m, idx, arr) => m && arr.indexOf(m) === idx);

  const contextLines = [
    `Platform: ${platform || 'social media'}`,
    title ? `Post Topic/Title: ${title}` : '',
    videoMeta?.name ? `Attached Video File: ${videoMeta.name} (${videoMeta.type || 'video'})` : '',
    promptText ||
      (mode === 'title'
        ? 'Write a short, catchy post title (max 8 words, no quotes or hashtags).'
        : 'Write an engaging social media post caption that matches the attached media.'),
  ].filter(Boolean).join('\n');

  const systemPrompt =
    mode === 'title'
      ? 'You are a social media headline writer. Output only a concise, catchy post title (max 8 words) with no quotes, emojis overload, or preamble.'
      : 'You are a social media copywriter. When an image or visual context is provided, describe and align with what is actually shown in the media. Output only the final post caption with no preamble or quotes.';

  let lastError = null;

  for (const model of uniqueModels) {
    try {
      const userContent = parsedImg
        ? [
            {
              type: 'image_url',
              image_url: { url: imageDataUrl },
            },
            {
              type: 'text',
              text: `Look closely at the image and follow the instructions below based on what is actually visible.\n${contextLines}`,
            },
          ]
        : contextLines;

      const aiResult = await env.AI.run(model, {
        messages: [
          {
            role: 'system',
            content: systemPrompt,
          },
          {
            role: 'user',
            content: userContent,
          },
        ],
        max_tokens: mode === 'title' ? 80 : 300,
      });

      const caption = extractAiText(aiResult);
      if (caption) {
        return { caption, model };
      }
      lastError = new Error(`Model ${model} returned an empty response.`);
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError || new Error('Failed to generate text with Workers AI.');
}

async function ensureDeletionTable(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS data_deletion_requests (
    confirmation_code TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    provider_user_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'completed',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`).run();
}

async function ensurePaymentsTable(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    amount_npr INTEGER NOT NULL DEFAULT 300,
    provider TEXT NOT NULL DEFAULT 'netflix-server',
    status TEXT NOT NULL DEFAULT 'pending',
    external_ref TEXT,
    netflix_profile TEXT,
    netflix_tier TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    verified_at DATETIME
  )`).run();
}

async function ensureTables(db) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      email_verified INTEGER DEFAULT 0,
      verification_code TEXT,
      verification_expires_at DATETIME,
      subscription_status TEXT DEFAULT 'trialing',
      plan_price_npr INTEGER DEFAULT 300,
      trial_ends_at DATETIME,
      current_period_end DATETIME,
      payment_method TEXT,
      payment_reference TEXT,
      netflix_profile TEXT,
      netflix_pin TEXT,
      netflix_tier TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT UNIQUE NOT NULL,
      account_name TEXT NOT NULL,
      account_id TEXT NOT NULL,
      access_token TEXT NOT NULL,
      refresh_token TEXT,
      connected_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`),
  ]);

  const userColumns = [
    'email_verified INTEGER DEFAULT 0',
    'verification_code TEXT',
    'verification_expires_at DATETIME',
    "subscription_status TEXT DEFAULT 'trialing'",
    'plan_price_npr INTEGER DEFAULT 300',
    'trial_ends_at DATETIME',
    'current_period_end DATETIME',
    'payment_method TEXT',
    'payment_reference TEXT',
    'netflix_profile TEXT',
    'netflix_pin TEXT',
    'netflix_tier TEXT',
  ];

  for (const colDef of userColumns) {
    try {
      await db.prepare(`ALTER TABLE users ADD COLUMN ${colDef}`).run();
    } catch (_) {
      // Column already exists
    }
  }

  for (const payCol of ['netflix_profile TEXT', 'netflix_tier TEXT']) {
    try {
      await db.prepare(`ALTER TABLE payments ADD COLUMN ${payCol}`).run();
    } catch (_) {
      // Column already exists
    }
  }

  await ensurePostsTable(db);
  await ensureMetaPagesTable(db);
  await ensureDeletionTable(db);
  await ensurePaymentsTable(db);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const skipVerification = String(env.SKIP_EMAIL_VERIFICATION || '').toLowerCase() === 'true';

    // 1. Auth: Register
    if ((path === '/api/auth/register' || path === '/api/register') && request.method === 'POST') {
      try {
        await ensureTables(env.DB);
        const { email, password, name } = await request.json();
        if (!email || !password) {
          return jsonResponse({ error: 'Email and password are required.' }, 400);
        }

        const normalizedEmail = email.trim().toLowerCase();
        if (!normalizedEmail.includes('@')) {
          return jsonResponse({ error: 'Please enter a valid email address.' }, 400);
        }

        const existing = await env.DB.prepare(
          'SELECT id FROM users WHERE email = ?'
        ).bind(normalizedEmail).first();

        if (existing) {
          return jsonResponse({ error: 'An account already exists with this email.' }, 409);
        }

        const id = crypto.randomUUID();
        const passwordHash = await sha256Hex(password);
        const displayName = (name && name.trim()) || normalizedEmail.split('@')[0];
        const code = generateSixDigitCode();
        const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
        const initialVerified = skipVerification ? 1 : 0;
        const trialEndsAt = new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000).toISOString();

        await env.DB.prepare(
          `INSERT INTO users (
            id, email, password_hash, name, email_verified,
            verification_code, verification_expires_at, subscription_status, plan_price_npr, trial_ends_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'trialing', ?, ?)`
        ).bind(
          id,
          normalizedEmail,
          passwordHash,
          displayName,
          initialVerified,
          skipVerification ? null : code,
          skipVerification ? null : expiresAt,
          PLAN_PRICE_NPR,
          trialEndsAt
        ).run();

        if (skipVerification) {
          const secret = getSigningSecret(env);
          const user = { id, email: normalizedEmail, name: displayName };
          const token = await createSessionToken(user, secret);
          const subscription = buildSubscriptionSummary({
            subscription_status: 'trialing',
            plan_price_npr: PLAN_PRICE_NPR,
            trial_ends_at: trialEndsAt,
          });
          return jsonResponse(
            {
              success: true,
              authenticated: true,
              requiresVerification: false,
              token,
              user,
              subscription,
              message: 'Account created and activated.',
            },
            201,
            { 'Set-Cookie': `pf_session=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800` }
          );
        }

        const emailResult = await sendVerificationEmail(env, normalizedEmail, code);

        return jsonResponse(
          {
            success: true,
            requiresVerification: true,
            emailSent: emailResult.sent,
            resendError: emailResult.sent ? null : emailResult.error,
            email: normalizedEmail,
            message: emailResult.sent
              ? 'Account created. Check your email for the 6-digit verification code.'
              : `Account created, but email delivery failed (${emailResult.error || 'Resend error'}).`,
          },
          201
        );
      } catch (err) {
        return jsonResponse({ error: err.message || 'Registration failed.' }, 500);
      }
    }

    // 2. Auth: Sign In (requires verified email unless SKIP_EMAIL_VERIFICATION is true)
    if ((path === '/api/auth/login' || path === '/api/login') && request.method === 'POST') {
      try {
        await ensureTables(env.DB);
        const secret = getSigningSecret(env);
        const { email, password } = await request.json();
        if (!email || !password) {
          return jsonResponse({ error: 'Email and password are required.' }, 400);
        }

        const normalizedEmail = email.trim().toLowerCase();
        const passwordHash = await sha256Hex(password);

        const userRow = await env.DB.prepare(
          `SELECT id, email, name, email_verified, subscription_status, plan_price_npr,
                  trial_ends_at, current_period_end, netflix_profile, netflix_pin, netflix_tier
           FROM users WHERE email = ? AND password_hash = ?`
        ).bind(normalizedEmail, passwordHash).first();

        if (!userRow) {
          return jsonResponse({ error: 'Invalid email or password.' }, 401);
        }

        if (!userRow.email_verified && !skipVerification) {
          const code = generateSixDigitCode();
          const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
          await env.DB.prepare(
            'UPDATE users SET verification_code = ?, verification_expires_at = ? WHERE id = ?'
          ).bind(code, expiresAt, userRow.id).run();

          const emailResult = await sendVerificationEmail(env, userRow.email, code);

          return jsonResponse(
            {
              success: false,
              requiresVerification: true,
              emailSent: emailResult.sent,
              resendError: emailResult.sent ? null : emailResult.error,
              email: userRow.email,
              error: emailResult.sent
                ? 'Please verify your email address before signing in. A 6-digit code has been sent.'
                : `Email verification required, but sending the verification email failed (${emailResult.error || 'Check Resend settings'}).`,
            },
            403
          );
        }

        const user = { id: userRow.id, email: userRow.email, name: userRow.name };
        const token = await createSessionToken(user, secret);
        const subscription = buildSubscriptionSummary(userRow);

        return jsonResponse(
          { success: true, authenticated: true, token, user, subscription },
          200,
          { 'Set-Cookie': `pf_session=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800` }
        );
      } catch (err) {
        return jsonResponse({ error: err.message || 'Sign in failed.' }, 500);
      }
    }

    // 3. Auth: Verify Email Code & Start 7-Day Trial
    if (path === '/api/auth/verify-email' && request.method === 'POST') {
      try {
        await ensureTables(env.DB);
        const secret = getSigningSecret(env);
        const { email, code } = await request.json();
        if (!email || !code) {
          return jsonResponse({ error: 'Email and 6-digit code are required.' }, 400);
        }

        const normalizedEmail = email.trim().toLowerCase();
        const userRow = await env.DB.prepare(
          `SELECT id, email, name, verification_code, verification_expires_at, trial_ends_at,
                  subscription_status, plan_price_npr, current_period_end, netflix_profile, netflix_pin, netflix_tier
           FROM users WHERE email = ?`
        ).bind(normalizedEmail).first();

        if (!userRow || userRow.verification_code !== String(code).trim()) {
          return jsonResponse({ error: 'Invalid verification code.' }, 400);
        }

        if (userRow.verification_expires_at && new Date(userRow.verification_expires_at).getTime() < Date.now()) {
          return jsonResponse({ error: 'Verification code has expired. Please request a new code.' }, 400);
        }

        const trialEndsAt =
          userRow.trial_ends_at ||
          new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000).toISOString();

        await env.DB.prepare(
          `UPDATE users
           SET email_verified = 1,
               verification_code = NULL,
               verification_expires_at = NULL,
               trial_ends_at = ?,
               subscription_status = COALESCE(subscription_status, 'trialing')
           WHERE id = ?`
        ).bind(trialEndsAt, userRow.id).run();

        const updatedRow = { ...userRow, email_verified: 1, trial_ends_at: trialEndsAt };
        const user = { id: updatedRow.id, email: updatedRow.email, name: updatedRow.name };
        const token = await createSessionToken(user, secret);
        const subscription = buildSubscriptionSummary(updatedRow);

        return jsonResponse(
          { success: true, authenticated: true, token, user, subscription },
          200,
          { 'Set-Cookie': `pf_session=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800` }
        );
      } catch (err) {
        return jsonResponse({ error: err.message || 'Verification failed.' }, 500);
      }
    }

    // 4. Auth: Resend Verification Code
    if (path === '/api/auth/resend-verification' && request.method === 'POST') {
      try {
        await ensureTables(env.DB);
        const { email } = await request.json();
        if (!email) {
          return jsonResponse({ error: 'Email is required.' }, 400);
        }

        const normalizedEmail = email.trim().toLowerCase();
        const userRow = await env.DB.prepare(
          'SELECT id, email, email_verified FROM users WHERE email = ?'
        ).bind(normalizedEmail).first();

        if (!userRow) {
          return jsonResponse({ error: 'No account found with that email.' }, 404);
        }

        if (userRow.email_verified) {
          return jsonResponse({ success: true, message: 'Email is already verified.' });
        }

        const code = generateSixDigitCode();
        const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
        await env.DB.prepare(
          'UPDATE users SET verification_code = ?, verification_expires_at = ? WHERE id = ?'
        ).bind(code, expiresAt, userRow.id).run();

        const emailResult = await sendVerificationEmail(env, userRow.email, code);
        if (!emailResult.sent) {
          return jsonResponse(
            {
              error: `Failed to send verification email (${emailResult.error || 'Resend error'}). Check RESEND_API_KEY and sender domain.`,
              resendError: emailResult.error,
            },
            502
          );
        }

        return jsonResponse({ success: true, message: 'A new 6-digit verification code has been sent.' });
      } catch (err) {
        return jsonResponse({ error: err.message || 'Failed to resend code.' }, 500);
      }
    }

    // 5. Auth: Verify Current Session & Login Status
    if ((path === '/api/auth/verify' || path === '/api/auth/me' || path === '/api/auth/session') && request.method === 'GET') {
      try {
        await ensureTables(env.DB);
        const sessionUser = await getAuthenticatedUser(request, env);
        if (!sessionUser) {
          return jsonResponse({ authenticated: false, user: null }, 401);
        }

        const row = await env.DB.prepare(
          'SELECT id, email, name, email_verified FROM users WHERE id = ?'
        ).bind(sessionUser.id).first();

        if (!row) {
          return jsonResponse({ authenticated: false, user: null }, 401);
        }

        return jsonResponse({
          authenticated: true,
          user: {
            id: row.id,
            email: row.email,
            name: row.name,
            email_verified: Boolean(row.email_verified),
          },
        });
      } catch (err) {
        return jsonResponse({ authenticated: false, error: err.message || 'Session check failed.' }, 500);
      }
    }

    // 6. Auth: Logout
    if (path === '/api/auth/logout' && request.method === 'POST') {
      return jsonResponse(
        { success: true, authenticated: false },
        200,
        { 'Set-Cookie': 'pf_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0' }
      );
    }

    // 7. Account & Netflix Subscription Status
    if (path === '/api/account/status' && request.method === 'GET') {
      try {
        await ensureTables(env.DB);
        const sessionUser = await getAuthenticatedUser(request, env);
        if (!sessionUser) {
          return jsonResponse({ authenticated: false, user: null }, 401);
        }

        const row = await env.DB.prepare(
          `SELECT id, email, name, email_verified, subscription_status, plan_price_npr,
                  trial_ends_at, current_period_end, netflix_profile, netflix_pin, netflix_tier
           FROM users WHERE id = ?`
        ).bind(sessionUser.id).first();

        if (!row) {
          return jsonResponse({ error: 'User not found.' }, 404);
        }

        return jsonResponse({
          authenticated: true,
          user: {
            id: row.id,
            email: row.email,
            name: row.name,
            email_verified: Boolean(row.email_verified),
          },
          subscription: buildSubscriptionSummary(row),
        });
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // 8. Subscription: Start 7-Day Free Netflix Trial
    if (path === '/api/subscription/start-trial' && request.method === 'POST') {
      try {
        await ensureTables(env.DB);
        const sessionUser = await getAuthenticatedUser(request, env);
        if (!sessionUser) {
          return jsonResponse({ error: 'Authentication required.' }, 401);
        }

        const row = await env.DB.prepare(
          'SELECT id, trial_ends_at FROM users WHERE id = ?'
        ).bind(sessionUser.id).first();

        if (row?.trial_ends_at) {
          return jsonResponse({ error: 'Free trial has already been used for this account.' }, 400);
        }

        const trialEndsAt = new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000).toISOString();
        await env.DB.prepare(
          `UPDATE users SET subscription_status = 'trialing', trial_ends_at = ?, plan_price_npr = ? WHERE id = ?`
        ).bind(trialEndsAt, PLAN_PRICE_NPR, sessionUser.id).run();

        return jsonResponse({ success: true, plan_name: PLAN_NAME, trial_ends_at: trialEndsAt });
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // 9. Subscription: Create Netflix Order on Server
    if (path === '/api/subscription/checkout' && request.method === 'POST') {
      try {
        await ensureTables(env.DB);
        const sessionUser = await getAuthenticatedUser(request, env);
        if (!sessionUser) {
          return jsonResponse({ error: 'Authentication required.' }, 401);
        }

        const body = await request.json().catch(() => ({}));
        const provider = String(body.provider || 'netflix-server').trim().toLowerCase();
        const netflixProfile = String(body.netflix_profile || '').trim() || null;
        const netflixTier = String(body.netflix_tier || '4K Profile').trim();
        const orderId = `NF-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

        await env.DB.prepare(
          `INSERT INTO payments (id, user_id, amount_npr, provider, status, netflix_profile, netflix_tier)
           VALUES (?, ?, ?, ?, 'pending', ?, ?)`
        ).bind(orderId, sessionUser.id, PLAN_PRICE_NPR, provider, netflixProfile, netflixTier).run();

        return jsonResponse({
          success: true,
          order_id: orderId,
          plan_name: PLAN_NAME,
          amount_npr: PLAN_PRICE_NPR,
          currency: 'NPR',
          provider,
          netflix_profile: netflixProfile,
          netflix_tier: netflixTier,
          status: 'pending',
        });
      } catch (err) {
        return jsonResponse({ error: err.message || 'Failed to initialize Netflix subscription.' }, 500);
      }
    }

    // 10. Subscription: Auto-Verify Payment Through Server & Activate Netflix Plan
    if (path === '/api/subscription/verify' && request.method === 'POST') {
      try {
        await ensureTables(env.DB);
        const sessionUser = await getAuthenticatedUser(request, env);
        if (!sessionUser) {
          return jsonResponse({ error: 'Authentication required.' }, 401);
        }

        const body = await request.json().catch(() => ({}));
        const orderId = String(body.order_id || '').trim();
        const externalRef = String(body.external_ref || body.payment_reference || '').trim();
        const netflixProfile = String(body.netflix_profile || '').trim() || null;
        const netflixPin = String(body.netflix_pin || '').trim() || null;
        const netflixTier = String(body.netflix_tier || '4K Profile').trim();

        let paymentRow = null;
        if (orderId) {
          paymentRow = await env.DB.prepare(
            `SELECT id, user_id, amount_npr, provider, status, netflix_profile, netflix_tier
             FROM payments WHERE id = ? AND user_id = ?`
          ).bind(orderId, sessionUser.id).first();
        } else {
          paymentRow = await env.DB.prepare(
            `SELECT id, user_id, amount_npr, provider, status, netflix_profile, netflix_tier
             FROM payments WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`
          ).bind(sessionUser.id).first();
        }

        if (!paymentRow) {
          return jsonResponse({ error: 'No pending server subscription order found for this account.' }, 404);
        }

        let verified = true;
        let verifiedRef = externalRef || paymentRow.id;

        if (env.PAYMENT_VERIFY_URL) {
          const verifyRes = await fetch(env.PAYMENT_VERIFY_URL, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(env.PAYMENT_GATEWAY_SECRET
                ? { Authorization: `Bearer ${env.PAYMENT_GATEWAY_SECRET}` }
                : {}),
            },
            body: JSON.stringify({
              order_id: paymentRow.id,
              plan_name: PLAN_NAME,
              amount_npr: paymentRow.amount_npr,
              external_ref: verifiedRef,
            }),
          });
          const verifyData = await verifyRes.json().catch(() => ({}));
          verified = Boolean(
            verifyRes.ok &&
              (verifyData.verified === true ||
                verifyData.status === 'paid' ||
                verifyData.status === 'completed')
          );
          if (verifyData.external_ref || verifyData.transaction_id) {
            verifiedRef = String(verifyData.external_ref || verifyData.transaction_id);
          }
        }

        if (!verified) {
          return jsonResponse({ error: 'Server payment verification failed.' }, 402);
        }

        const nowIso = new Date().toISOString();
        const periodEnd = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
        const finalProfile = netflixProfile || paymentRow.netflix_profile || null;
        const finalTier = netflixTier || paymentRow.netflix_tier || '4K Profile';

        await env.DB.batch([
          env.DB.prepare(
            `UPDATE payments
             SET status = 'verified', external_ref = ?, verified_at = ?, netflix_profile = ?, netflix_tier = ?
             WHERE id = ? AND user_id = ?`
          ).bind(verifiedRef, nowIso, finalProfile, finalTier, paymentRow.id, sessionUser.id),
          env.DB.prepare(
            `UPDATE users
             SET subscription_status = 'active',
                 plan_price_npr = ?,
                 current_period_end = ?,
                 payment_method = ?,
                 payment_reference = ?,
                 netflix_profile = COALESCE(?, netflix_profile),
                 netflix_pin = COALESCE(?, netflix_pin),
                 netflix_tier = ?
             WHERE id = ?`
          ).bind(
            PLAN_PRICE_NPR,
            periodEnd,
            paymentRow.provider || 'netflix-server',
            verifiedRef,
            finalProfile,
            netflixPin,
            finalTier,
            sessionUser.id
          ),
        ]);

        return jsonResponse({
          success: true,
          verified: true,
          order_id: paymentRow.id,
          plan_name: PLAN_NAME,
          payment_reference: verifiedRef,
          plan_price_npr: PLAN_PRICE_NPR,
          current_period_end: periodEnd,
          netflix: {
            profile_name: finalProfile,
            tier: finalTier,
          },
        });
      } catch (err) {
        return jsonResponse({ error: err.message || 'Netflix subscription verification failed.' }, 500);
      }
    }

    // 11. API: Connected Social Accounts
    if (path === '/api/accounts' && request.method === 'GET') {
      try {
        await ensureTables(env.DB);
        const { results } = await env.DB.prepare(
          'SELECT platform, account_name, account_id, connected_at FROM accounts'
        ).all();
        return jsonResponse(results ?? []);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // 12. API: Posts Management (src/posts.js)
    if (path === '/api/posts' || path.startsWith('/api/posts/')) {
      if (request.method === 'POST') {
        const sub = await getSubscriptionForSession(request, env);
        if (sub && !sub.has_access) {
          return jsonResponse(
            { error: 'Your 1-week free trial has ended. Subscribe for NPR 300/month on /accounts.html to continue.' },
            402
          );
        }
      }
      const postsRes = await handlePosts(request, env, url);
      if (postsRes) return postsRes;
    }

    // 13. API: Caption & Title Generation (Workers AI)
    if (path === '/api/ai/generate' && request.method === 'POST') {
      try {
        const sub = await getSubscriptionForSession(request, env);
        if (sub && !sub.has_access) {
          return jsonResponse(
            { error: 'Your 1-week free trial has ended. Subscribe for NPR 300/month on /accounts.html to use AI generation.' },
            402
          );
        }

        if (!env.AI) {
          return jsonResponse({ error: 'Workers AI binding (env.AI) is not configured for text generation.' }, 500);
        }

        const body = await request.json();
        const promptText = String(body.prompt || '').trim();
        const imageDataUrl = body.imageDataUrl || '';
        const videoMeta = body.videoMeta || null;
        const mode = body.mode === 'title' ? 'title' : 'caption';

        if (!promptText && !imageDataUrl && !videoMeta?.name && !body.title) {
          return jsonResponse({ error: 'Attach media or enter a topic first.' }, 400);
        }

        const { caption, model } = await generateCaptionWithWorkersAi(env, {
          promptText,
          platform: body.platform,
          title: body.title,
          imageDataUrl,
          videoMeta,
          mode,
        });

        return jsonResponse({ response: caption, model });
      } catch (err) {
        return jsonResponse({ error: err.message || 'AI generation failed.' }, 500);
      }
    }

    // 14. API: OAuth Start Routes (YouTube, LinkedIn, Meta)
    if (path === '/api/auth/youtube' && request.method === 'GET') {
      if (!env.YOUTUBE_CLIENT_ID) {
        return jsonResponse({ error: 'YOUTUBE_CLIENT_ID is missing in Cloudflare secrets.' }, 500);
      }
      const redirectUri = `${url.origin}/api/auth/callback`;
      const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      authUrl.searchParams.set('client_id', env.YOUTUBE_CLIENT_ID);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('scope', 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly');
      authUrl.searchParams.set('access_type', 'offline');
      authUrl.searchParams.set('prompt', 'consent');
      authUrl.searchParams.set('state', 'youtube');
      return Response.redirect(authUrl.toString(), 302);
    }

    if (path === '/api/auth/linkedin' && request.method === 'GET') {
      if (!env.LINKEDIN_CLIENT_ID) {
        return jsonResponse({ error: 'LINKEDIN_CLIENT_ID is missing in Cloudflare secrets.' }, 500);
      }
      const redirectUri = `${url.origin}/api/auth/callback`;
      const authUrl = new URL('https://www.linkedin.com/oauth/v2/authorization');
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', env.LINKEDIN_CLIENT_ID);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('scope', 'openid profile email w_member_social');
      authUrl.searchParams.set('state', 'linkedin');
      return Response.redirect(authUrl.toString(), 302);
    }

    if (path === '/api/auth/meta' && request.method === 'GET') {
      if (!env.META_APP_ID) {
        return jsonResponse({ error: 'META_APP_ID is missing in Cloudflare secrets.' }, 500);
      }
      const redirectUri = `${url.origin}/api/auth/callback`;
      const authUrl = new URL('https://www.facebook.com/v26.0/dialog/oauth');
      authUrl.searchParams.set('client_id', env.META_APP_ID);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('scope', 'public_profile,email,pages_show_list,pages_manage_posts,instagram_basic,instagram_content_publish');
      authUrl.searchParams.set('state', 'meta');
      return Response.redirect(authUrl.toString(), 302);
    }

    // 15. API: OAuth Callback Handler
    if (path === '/api/auth/callback') {
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      const errorDesc = url.searchParams.get('error_description') || url.searchParams.get('error');

      if (errorDesc) {
        return new Response(`OAuth Error: ${errorDesc}`, { status: 400 });
      }

      const redirectUri = `${url.origin}/api/auth/callback`;

      try {
        await ensureTables(env.DB);

        if (state === 'youtube' && code) {
          const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST',
            body: new URLSearchParams({
              code,
              client_id: env.YOUTUBE_CLIENT_ID,
              client_secret: env.YOUTUBE_CLIENT_SECRET,
              redirect_uri: redirectUri,
              grant_type: 'authorization_code',
            }),
          });
          const tokenData = await tokenRes.json();
          if (tokenData.access_token) {
            await env.DB.prepare(
              `INSERT INTO accounts (platform, account_name, account_id, access_token, refresh_token)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(platform) DO UPDATE SET
                 access_token = excluded.access_token,
                 refresh_token = COALESCE(excluded.refresh_token, accounts.refresh_token),
                 connected_at = CURRENT_TIMESTAMP`
            ).bind('youtube', 'YouTube Channel', 'yt-connected', tokenData.access_token, tokenData.refresh_token || null).run();
          }
        }

        if (state === 'linkedin' && code) {
          const tokenRes = await fetch('https://www.linkedin.com/oauth/v2/accessToken', {
            method: 'POST',
            body: new URLSearchParams({
              grant_type: 'authorization_code',
              code,
              client_id: env.LINKEDIN_CLIENT_ID,
              client_secret: env.LINKEDIN_CLIENT_SECRET,
              redirect_uri: redirectUri,
            }),
          });
          const tokenData = await tokenRes.json();
          if (tokenData.access_token) {
            await env.DB.prepare(
              `INSERT INTO accounts (platform, account_name, account_id, access_token)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(platform) DO UPDATE SET
                 access_token = excluded.access_token,
                 connected_at = CURRENT_TIMESTAMP`
            ).bind('linkedin', 'LinkedIn Profile', 'li-connected', tokenData.access_token).run();
          }
        }

        if (state === 'meta' && code) {
          const tokenUrl = new URL('https://graph.facebook.com/v26.0/oauth/access_token');
          tokenUrl.searchParams.set('client_id', env.META_APP_ID);
          tokenUrl.searchParams.set('client_secret', env.META_APP_SECRET);
          tokenUrl.searchParams.set('redirect_uri', redirectUri);
          tokenUrl.searchParams.set('code', code);

          const tokenRes = await fetch(tokenUrl.toString());
          const tokenData = await tokenRes.json();
          if (tokenData.access_token) {
            const meRes = await fetch(`https://graph.facebook.com/v26.0/me?fields=id,name&access_token=${encodeURIComponent(tokenData.access_token)}`);
            const meData = await meRes.json();
            await env.DB.prepare(
              `INSERT INTO accounts (platform, account_name, account_id, access_token)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(platform) DO UPDATE SET
                 account_name = excluded.account_name,
                 account_id = excluded.account_id,
                 access_token = excluded.access_token,
                 connected_at = CURRENT_TIMESTAMP`
            ).bind('meta', meData.name || 'Meta Account', meData.id || 'meta-connected', tokenData.access_token).run();

            await syncMetaPagesAndInstagram(env.DB, tokenData.access_token);
          }
        }
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }

      return new Response(`
        <!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <title>Authentication Successful - PulseFlow</title>
            <link rel="icon" type="image/png" href="/PulseFlowNP.png" />
            <script src="https://cdn.tailwindcss.com"></script>
        </head>
        <body class="bg-slate-950 text-slate-100 flex items-center justify-center h-screen m-0 font-sans">
            <div class="text-center space-y-3 p-8 bg-slate-900 border border-slate-800 rounded-2xl shadow-xl max-w-sm w-full">
                <div class="w-12 h-12 bg-emerald-500/10 text-emerald-400 rounded-full flex items-center justify-center mx-auto text-xl">✓</div>
                <h2 class="text-lg font-bold">Account Connected!</h2>
                <p class="text-xs text-slate-400">Successfully linked to your PulseFlow dashboard. Closing window...</p>
            </div>
            <script>
                setTimeout(() => {
                    if (window.opener) {
                        window.opener.location.reload();
                        window.close();
                    } else {
                        window.location.href = '/dashboard.html';
                    }
                }, 1200);
            </script>
        </body>
        </html>
      `, { headers: { 'Content-Type': 'text/html' } });
    }

    // 16. Meta Webhook Verification (GET) & Event Notifications (POST)
    if (path === '/api/meta/webhook') {
      if (request.method === 'GET') {
        const mode = url.searchParams.get('hub.mode');
        const token = url.searchParams.get('hub.verify_token');
        const challenge = url.searchParams.get('hub.challenge');

        if (!env.META_WEBHOOK_VERIFY_TOKEN) {
          return new Response('META_WEBHOOK_VERIFY_TOKEN is not configured', { status: 500 });
        }

        if (mode === 'subscribe' && token === env.META_WEBHOOK_VERIFY_TOKEN && challenge) {
          return new Response(challenge, {
            status: 200,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        }

        return new Response('Forbidden', { status: 403 });
      }

      if (request.method === 'POST') {
        if (!env.META_APP_SECRET) {
          return jsonResponse({ error: 'META_APP_SECRET is missing in Cloudflare secrets.' }, 500);
        }

        const rawBody = await request.text();
        const sigHeader = request.headers.get('X-Hub-Signature-256') || '';
        const isValid = await verifyMetaWebhookSignature(rawBody, sigHeader, env.META_APP_SECRET);

        if (!isValid) {
          return jsonResponse({ error: 'Invalid webhook signature.' }, 401);
        }

        let payload = null;
        try {
          payload = JSON.parse(rawBody);
        } catch {
          return jsonResponse({ error: 'Invalid JSON payload.' }, 400);
        }

        ctx.waitUntil((async () => {
          console.log('[PulseFlow Meta Webhook]', JSON.stringify(payload));
        })());

        return new Response('EVENT_RECEIVED', {
          status: 200,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }

      return new Response('Method Not Allowed', { status: 405 });
    }

    // 17. Meta Deauthorize Callback (POST)
    if (path === '/api/meta/deauthorize' && request.method === 'POST') {
      try {
        await ensureTables(env.DB);

        if (!env.META_APP_SECRET) {
          return jsonResponse({ error: 'META_APP_SECRET is missing in Cloudflare secrets.' }, 500);
        }

        const contentType = request.headers.get('Content-Type') || '';
        let signedRequest = '';

        if (contentType.includes('application/x-www-form-urlencoded') || contentType.includes('multipart/form-data')) {
          const formData = await request.formData();
          signedRequest = String(formData.get('signed_request') || '');
        } else {
          const body = await request.json().catch(() => ({}));
          signedRequest = String(body.signed_request || '');
        }

        const data = await parseAndVerifyMetaSignedRequest(signedRequest, env.META_APP_SECRET);
        if (!data || !data.user_id) {
          return jsonResponse({ error: 'Invalid or unverified signed_request.' }, 400);
        }

        const metaUserId = String(data.user_id);

        await env.DB.prepare(
          "DELETE FROM accounts WHERE platform = 'meta' AND account_id = ?"
        ).bind(metaUserId).run();

        return jsonResponse({
          status: 'deauthorized',
          user_id: metaUserId,
        });
      } catch (err) {
        return jsonResponse({ error: err.message || 'Deauthorization failed.' }, 500);
      }
    }

    // 18. Meta Data Deletion Callback (POST)
    if (path === '/api/meta/data-deletion' && request.method === 'POST') {
      try {
        await ensureTables(env.DB);

        if (!env.META_APP_SECRET) {
          return jsonResponse({ error: 'META_APP_SECRET is missing in Cloudflare secrets.' }, 500);
        }

        const contentType = request.headers.get('Content-Type') || '';
        let signedRequest = '';

        if (contentType.includes('application/x-www-form-urlencoded') || contentType.includes('multipart/form-data')) {
          const formData = await request.formData();
          signedRequest = String(formData.get('signed_request') || '');
        } else {
          const body = await request.json().catch(() => ({}));
          signedRequest = String(body.signed_request || '');
        }

        const data = await parseAndVerifyMetaSignedRequest(signedRequest, env.META_APP_SECRET);
        if (!data || !data.user_id) {
          return jsonResponse({ error: 'Invalid or unverified signed_request.' }, 400);
        }

        const metaUserId = String(data.user_id);

        await env.DB.prepare(
          "DELETE FROM accounts WHERE platform = 'meta' AND account_id = ?"
        ).bind(metaUserId).run();

        try {
          await env.DB.prepare(
            'DELETE FROM meta_targets WHERE page_id = ? OR ig_user_id = ?'
          ).bind(metaUserId, metaUserId).run();
        } catch (_) {
          // Ignore if meta_targets table is absent
        }

        const confirmationCode = `PF-DEL-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        await env.DB.prepare(
          `INSERT INTO data_deletion_requests (confirmation_code, provider, provider_user_id, status)
           VALUES (?, 'meta', ?, 'completed')`
        ).bind(confirmationCode, metaUserId).run();

        const statusUrl = `${url.origin}/deletion-status?code=${encodeURIComponent(confirmationCode)}`;

        return jsonResponse({
          url: statusUrl,
          confirmation_code: confirmationCode,
        });
      } catch (err) {
        return jsonResponse({ error: err.message || 'Data deletion failed.' }, 500);
      }
    }

    // 19. Public Deletion Status Check Page (GET)
    if (path === '/deletion-status' && request.method === 'GET') {
      await ensureTables(env.DB);
      const code = (url.searchParams.get('code') || '').trim();
      const record = code
        ? await env.DB.prepare(
            'SELECT confirmation_code, provider, status, created_at FROM data_deletion_requests WHERE confirmation_code = ?'
          ).bind(code).first()
        : null;

      return new Response(`
        <!DOCTYPE html>
        <html lang="en">
        <head>
          <meta charset="UTF-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1.0" />
          <title>Deletion Status - PulseFlow</title>
          <link rel="icon" type="image/png" href="/PulseFlowNP.png" />
          <script src="https://cdn.tailwindcss.com"></script>
        </head>
        <body class="bg-slate-950 text-slate-100 flex items-center justify-center min-h-screen p-4 font-sans">
          <div class="max-w-md w-full bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-3">
            <h1 class="text-xl font-bold">Data Deletion Status</h1>
            ${
              record
                ? `<p class="text-sm text-emerald-400">Status: <strong>${record.status}</strong></p>
                   <p class="text-xs text-slate-400">Confirmation Code: <code>${record.confirmation_code}</code></p>
                   <p class="text-xs text-slate-400">Processed at: ${record.created_at}</p>`
                : `<p class="text-sm text-slate-300">No deletion record found for that code. If you need assistance, contact <a href="mailto:admin@sangitshrestha.com.np" class="text-indigo-400 underline">admin@sangitshrestha.com.np</a>.</p>`
            }
          </div>
        </body>
        </html>
      `, { headers: { 'Content-Type': 'text/html' } });
    }

    // 20. Always return JSON 404 for unknown /api/* routes
    if (path.startsWith('/api/')) {
      return jsonResponse({ error: `API route not found: ${path}` }, 404);
    }

    // 21. Static Assets & Clean Routes
    try {
      const cleanRoutes = {
        '/dashboard': '/dashboard.html',
        '/account': '/accounts.html',
        '/accounts': '/accounts.html',
        '/policy': '/privacypolicy.html',
        '/privacypolicy': '/privacypolicy.html',
        '/terms': '/terms.html',
      };
      const targetPath = cleanRoutes[path] || path;
      const assetRequest = new Request(new URL(targetPath, request.url), request);
      const assetResponse = await env.ASSETS.fetch(assetRequest);

      if (assetResponse.status === 404 && path !== '/') {
        return env.ASSETS.fetch(new Request(new URL('/index.html', request.url), request));
      }
      return assetResponse;
    } catch (e) {
      return new Response('Not Found', { status: 404 });
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      try {
        await ensureTables(env.DB);
        const nowIso = new Date().toISOString();
        const { results } = await env.DB.prepare(
          "SELECT id, platform, title, content, scheduled_date, status FROM posts WHERE status = 'queue'"
        ).all();

        for (const post of results || []) {
          if (post.scheduled_date && new Date(post.scheduled_date).toISOString() <= nowIso) {
            if (post.platform === 'meta') {
              await publishPostToMeta(env.DB, post);
            }
            await env.DB.prepare(
              "UPDATE posts SET status = 'published' WHERE id = ?"
            ).bind(post.id).run();
          }
        }
      } catch (err) {
        console.error('Scheduled queue error:', err.message);
      }
    })());
  },
};
