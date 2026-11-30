const DEV_EMAIL = 'dev@sangitshrestha.com.np';
const DEV_PASS = 'dev123';
const DEV_NAME = 'Developer';

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(hashBuffer)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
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

async function createSessionToken(user) {
  const payload = btoa(JSON.stringify({ id: user.id, email: user.email, name: user.name }));
  const sig = await sha256Hex(`${payload}:pulseflow-session-v1`);
  return `${payload}.${sig}`;
}

async function verifySessionToken(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expectedSig = await sha256Hex(`${payload}:pulseflow-session-v1`);
  if (sig !== expectedSig) return null;
  try {
    return JSON.parse(atob(payload));
  } catch {
    return null;
  }
}

async function getAuthenticatedUser(request) {
  const authHeader = request.headers.get('Authorization') || '';
  if (authHeader.startsWith('Bearer ')) {
    const user = await verifySessionToken(authHeader.slice(7).trim());
    if (user) return user;
  }
  const cookies = parseCookies(request);
  if (cookies.pf_session) {
    return await verifySessionToken(cookies.pf_session);
  }
  return null;
}

async function ensureTablesAndDevUser(db) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      name TEXT NOT NULL,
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
    db.prepare(`CREATE TABLE IF NOT EXISTS posts (
      id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      platforms TEXT NOT NULL,
      scheduled_date TEXT NOT NULL,
      status TEXT DEFAULT 'queue',
      media_url TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`),
  ]);

  const devHash = await sha256Hex(DEV_PASS);
  await db.prepare(
    `INSERT INTO users (id, email, password_hash, name)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET password_hash = excluded.password_hash`
  ).bind('dev-user-001', DEV_EMAIL, devHash, DEV_NAME).run();
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    // 1. Auth: Register
    if ((path === '/api/auth/register' || path === '/api/register') && request.method === 'POST') {
      try {
        await ensureTablesAndDevUser(env.DB);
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

        await env.DB.prepare(
          'INSERT INTO users (id, email, password_hash, name) VALUES (?, ?, ?, ?)'
        ).bind(id, normalizedEmail, passwordHash, displayName).run();

        const user = { id, email: normalizedEmail, name: displayName };
        const token = await createSessionToken(user);

        return jsonResponse(
          { success: true, authenticated: true, token, user },
          201,
          { 'Set-Cookie': `pf_session=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800` }
        );
      } catch (err) {
        return jsonResponse({ error: err.message || 'Registration failed.' }, 500);
      }
    }

    // 2. Auth: Sign In
    if ((path === '/api/auth/login' || path === '/api/login') && request.method === 'POST') {
      try {
        await ensureTablesAndDevUser(env.DB);
        const { email, password } = await request.json();
        if (!email || !password) {
          return jsonResponse({ error: 'Email and password are required.' }, 400);
        }

        const normalizedEmail = email.trim().toLowerCase();
        const passwordHash = await sha256Hex(password);

        const userRow = await env.DB.prepare(
          'SELECT id, email, name FROM users WHERE email = ? AND password_hash = ?'
        ).bind(normalizedEmail, passwordHash).first();

        if (!userRow) {
          return jsonResponse({ error: 'Invalid email or password.' }, 401);
        }

        const user = { id: userRow.id, email: userRow.email, name: userRow.name };
        const token = await createSessionToken(user);

        return jsonResponse(
          { success: true, authenticated: true, token, user },
          200,
          { 'Set-Cookie': `pf_session=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800` }
        );
      } catch (err) {
        return jsonResponse({ error: err.message || 'Sign in failed.' }, 500);
      }
    }

    // 3. Auth: Verify Current Session
    if ((path === '/api/auth/verify' || path === '/api/auth/me' || path === '/api/auth/session') && request.method === 'GET') {
      const user = await getAuthenticatedUser(request);
      if (!user) {
        return jsonResponse({ authenticated: false, user: null }, 401);
      }
      return jsonResponse({ authenticated: true, user });
    }

    // 4. Auth: Logout
    if (path === '/api/auth/logout' && request.method === 'POST') {
      return jsonResponse(
        { success: true, authenticated: false },
        200,
        { 'Set-Cookie': 'pf_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0' }
      );
    }

    // 5. API: Connected Social Accounts
    if (path === '/api/accounts' && request.method === 'GET') {
      try {
        await ensureTablesAndDevUser(env.DB);
        const { results } = await env.DB.prepare(
          'SELECT platform, account_name, account_id, connected_at FROM accounts'
        ).all();
        return jsonResponse(results ?? []);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // 6. API: Posts Management
    if (path === '/api/posts') {
      try {
        await ensureTablesAndDevUser(env.DB);
        if (request.method === 'GET') {
          const { results } = await env.DB.prepare(
            'SELECT * FROM posts ORDER BY created_at DESC'
          ).all();
          return jsonResponse(results ?? []);
        }
        if (request.method === 'POST') {
          const body = await request.json();
          const id = crypto.randomUUID();
          await env.DB.prepare(
            'INSERT INTO posts (id, content, platforms, scheduled_date, status, media_url) VALUES (?, ?, ?, ?, ?, ?)'
          ).bind(
            id,
            body.content,
            JSON.stringify(body.platforms || []),
            body.scheduled_date || new Date().toISOString(),
            body.status || 'queue',
            body.media_url || null
          ).run();
          return jsonResponse({ success: true, id });
        }
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // 7. API: Workers AI Generation (Images / Text)
    if (path === '/api/ai/generate' && request.method === 'POST') {
      try {
        const { prompt, type } = await request.json();
        if (!prompt) {
          return jsonResponse({ error: 'Prompt is required.' }, 400);
        }

        if (type === 'image') {
          const response = await env.AI.run('@cf/stabilityai/stable-diffusion-xl-base-1.0', {
            prompt,
            num_steps: 20,
            width: 1024,
            height: 1024,
          });
          return new Response(response, { headers: { 'Content-Type': 'image/png' } });
        }

        const response = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
          messages: [{ role: 'user', content: prompt }],
        });
        return jsonResponse(response);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // 8. API: OAuth Start Routes (YouTube, LinkedIn, Meta)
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

    // 9. API: OAuth Callback Handler
    if (path === '/api/auth/callback') {
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      const errorDesc = url.searchParams.get('error_description') || url.searchParams.get('error');

      if (errorDesc) {
        return new Response(`OAuth Error: ${errorDesc}`, { status: 400 });
      }

      const redirectUri = `${url.origin}/api/auth/callback`;

      try {
        await ensureTablesAndDevUser(env.DB);

        if (state === 'youtube' && code) {
          const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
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
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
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

    // 10. Always return JSON 404 for unknown /api/* routes
    if (path.startsWith('/api/')) {
      return jsonResponse({ error: `API route not found: ${path}` }, 404);
    }

    // 11. Static Assets & Clean Routes
    try {
      const cleanRoutes = {
        '/dashboard': '/dashboard.html',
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
};
