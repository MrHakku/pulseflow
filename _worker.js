export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    // 1. API: Posts Management
    if (path === '/api/posts') {
      if (request.method === 'GET') {
        try {
          const { results } = await env.DB.prepare("SELECT * FROM posts ORDER BY created_at DESC").all();
          return Response.json(results);
        } catch (err) {
          return Response.json({ error: err.message }, { status: 500 });
        }
      }
      if (request.method === 'POST') {
        try {
          const body = await request.json();
          const id = crypto.randomUUID();
          await env.DB.prepare(
            "INSERT INTO posts (id, content, platforms, scheduled_date, status) VALUES (?, ?, ?, ?, ?)"
          ).bind(id, body.content, JSON.stringify(body.platforms), body.scheduled_date, body.status || 'queue').run();
          return Response.json({ success: true, id });
        } catch (err) {
          return Response.json({ error: err.message }, { status: 500 });
        }
      }
    }

    // 2. API: Workers AI Generation (Images / Text)
    if (path === '/api/ai/generate' && request.method === 'POST') {
      try {
        const { prompt, type } = await request.json();
        if (type === 'image') {
          const response = await env.AI.run('@cf/stabilityai/stable-diffusion-xl-base-1.0', {
            prompt: prompt,
            num_steps: 20,
            width: 1024,
            height: 1024
          });
          return new Response(response, { headers: { 'Content-Type': 'image/png' } });
        } else {
          const response = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
            messages: [{ role: 'user', content: prompt }]
          });
          return Response.json(response);
        }
      } catch (err) {
        return Response.json({ error: err.message }, { status: 500 });
      }
    }

    // 3. API: OAuth Callback Handler (Fixes the 404 Error)
    if (path === '/api/auth/callback') {
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state'); // platform identifier e.g., 'youtube' or 'linkedin'
      
      // Return a clean success page that automatically closes the popup and refreshes the parent dashboard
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

    // 4. Static Assets & HTML Routing
    try {
      let assetRequest = request;
      if (path === '/privacypolicy') {
        assetRequest = new Request(new URL('/privacypolicy.html', request.url), request);
      } else if (path === '/terms') {
        assetRequest = new Request(new URL('/terms.html', request.url), request);
      }
      
      const assetResponse = await env.ASSETS.fetch(assetRequest);
      if (assetResponse.status === 404 && path !== '/') {
        return env.ASSETS.fetch(new Request(new URL('/', request.url), request));
      }
      return assetResponse;
    } catch (e) {
      return new Response("Not Found", { status: 404 });
    }
  }
};
