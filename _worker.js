async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(hashBuffer)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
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

        return jsonResponse({
          success: true,
          user: { id, email: normalizedEmail, name: displayName },
        }, 201);
      } catch (err) {
        return jsonResponse({ error: err.message || 'Registration failed.' }, 500);
      }
    }

    // 2. Auth: Sign In
    if (path === '/api/auth/login' && request.method === 'POST') {
      try {
        const { email, password } = await request.json();
        if (!email || !password) {
          return jsonResponse({ error: 'Email and password are required.' }, 400);
        }

        const normalizedEmail = email.trim().toLowerCase();
        const passwordHash = await sha256Hex(password);

        const user = await env.DB.prepare(
          'SELECT id, email, name FROM users WHERE email = ? AND password_hash = ?'
        ).bind(normalizedEmail, passwordHash).first();

        if (!user) {
          return jsonResponse({ error: 'Invalid email or password.' }, 401);
        }

        return jsonResponse({
          success: true,
          user: { id: user.id, email: user.email, name: user.name },
        });
      } catch (err) {
        return jsonResponse({ error: err.message || 'Sign in failed.' }, 500);
      }
    }

    // 3. Auth: Current User check (returns valid JSON so frontend never hits empty-body JSON parse errors)
    if (path === '/api/auth/me' && request.method === 'GET') {
      return jsonResponse({ user: null });
    }

    // 4. API: Posts Management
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

    // 5. API: Workers AI Generation (Images / Text)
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

    // 6. API: OAuth Callback Handler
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

    // 7. Static Assets & Clean Routes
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
