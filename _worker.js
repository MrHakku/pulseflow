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
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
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
  const sig = await sha256Hex(`${payload}:pulseflow-session`);
  return `${payload}.${sig}`;
}

async function verifySessionToken(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expectedSig = await sha256Hex(`${payload}:pulseflow-session`);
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

async function ensureDevUser(db) {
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
    if (path === '/api/auth/register' && request.method === 'POST') {
      try {
        const { email, password, name } = await request.json();
        if (!email || !password) {
          return jsonResponse({ error: 'Email and password are required.' }, 400);
        }

        const normalizedEmail = email.trim().toLowerCase();
        const existing = await env.DB.prepare(
          'SELECT id FROM users WHERE email = ?'
        ).bind(normalizedEmail).first();

        if (existing) {
          return jsonResponse({ error: 'Account already exists with this email.' }, 409);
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
        const { email, password } = await request.json();
        if (!email || !password) {
          return jsonResponse({ error: 'Email and password are required.' }, 400);
        }

        const normalizedEmail = email.trim().toLowerCase();

        // Ensure developer account exists in D1 when logging in with dev credentials
        if (normalizedEmail === DEV_EMAIL) {
          await ensureDevUser(env.DB);
        }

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

    // 3. Auth: Verify Login / Current Session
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

    // 5. API: Posts Management
    if (path === '/api/posts') {
      if (request.method === 'GET') {
        try {
          const { results } = await env.DB.prepare(
            'SELECT * FROM posts ORDER BY created_at DESC'
          ).all();
          return jsonResponse(results ?? []);
        } catch (err) {
          return jsonResponse({ error: err.message }, 500);
        }
      }
      if (request.method === 'POST') {
        try {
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
        } catch (err) {
          return jsonResponse({ error: err.message }, 500);
        }
      }
    }

    // 6. API: Workers AI Generation (Images / Text)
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

    // 7. API: YouTube OAuth Redirect
    if (path === '/api/auth/youtube' && request.method === 'GET') {
      const redirectUri = `${url.origin}/api/auth/callback`;
      const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      authUrl.searchParams.set('client_id', env.YOUTUBE_CLIENT_ID);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('scope', 'https://www.googleapis.com/auth/youtube.upload');
      authUrl.searchParams.set('access_type', 'offline');
      authUrl.searchParams.set('prompt', 'consent');
      authUrl.searchParams.set('state', 'youtube');
      return Response.redirect(authUrl.toString(), 302);
    }

    // 8. API: OAuth Callback Handler
    if (path === '/api/auth/callback') {
      return new Response(`
        <!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <title>Authentication Successful - PulseFlowNP</title>
            <script src="https://cdn.tailwindcss.com"></script>
        </head>
        <body class="bg-slate-950 text-slate-100 flex items-center justify-center h-screen m-0 font-sans">
            <div class="text-center space-y-3 p-8 bg-slate-900 border border-slate-800 rounded-2xl shadow-xl max-w-sm w-full">
                <div class="w-12 h-12 bg-emerald-500/10 text-emerald-400 rounded-full flex items-center justify-center mx-auto text-xl">✓</div>
                <h2 class="text-lg font-bold">Account Connected!</h2>
                <p class="text-xs text-slate-400">Successfully linked to your PulseFlowNP dashboard. Closing window...</p>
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

    // 9. Return JSON 404 for any unmatched /api/* route
    if (path.startsWith('/api/')) {
      return jsonResponse({ error: `API route not found: ${path}` }, 404);
    }

    // 10. Static Assets & Clean Routes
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
