function jsonRes(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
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

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(hashBuffer)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function getSessionUser(request, env) {
  if (!env?.SESSION_SECRET) return null;

  let token = '';
  const authHeader = request.headers.get('Authorization') || '';
  if (authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  } else {
    const cookies = parseCookies(request);
    if (cookies.pf_session) token = cookies.pf_session;
  }

  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expectedSig = await sha256Hex(`${payload}:${env.SESSION_SECRET}`);
  if (sig !== expectedSig) return null;

  try {
    const parsed = JSON.parse(atob(payload));
    if (!parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function hasActivePlanOrTrial(db, userId) {
  if (!userId) return true;
  const row = await db.prepare(
    'SELECT subscription_status, trial_ends_at, current_period_end FROM users WHERE id = ?'
  ).bind(userId).first();

  if (!row) return true;

  const now = Date.now();
  const trialEndsMs = row.trial_ends_at ? new Date(row.trial_ends_at).getTime() : 0;
  const periodEndMs = row.current_period_end ? new Date(row.current_period_end).getTime() : 0;

  let status = row.subscription_status || 'trialing';
  if (status === 'active' && periodEndMs && now > periodEndMs) {
    status = 'expired';
  } else if (status === 'trialing' && trialEndsMs && now > trialEndsMs) {
    status = 'expired';
  }

  return status === 'active' || status === 'trialing';
}

export async function ensurePostsTable(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS posts (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    platform TEXT NOT NULL DEFAULT 'linkedin',
    platforms TEXT NOT NULL DEFAULT '["linkedin"]',
    title TEXT,
    content TEXT NOT NULL,
    scheduled_date DATETIME,
    status TEXT DEFAULT 'queue',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`).run();

  const migrations = [
    'ALTER TABLE posts ADD COLUMN user_id TEXT',
    "ALTER TABLE posts ADD COLUMN platform TEXT NOT NULL DEFAULT 'linkedin'",
    'ALTER TABLE posts ADD COLUMN title TEXT',
    "ALTER TABLE posts ADD COLUMN content TEXT NOT NULL DEFAULT ''",
    'ALTER TABLE posts ADD COLUMN scheduled_date DATETIME',
    "ALTER TABLE posts ADD COLUMN status TEXT DEFAULT 'queue'",
    'ALTER TABLE posts ADD COLUMN created_at DATETIME',
  ];

  for (const sql of migrations) {
    try {
      await db.prepare(sql).run();
    } catch (_) {
      // Column already exists
    }
  }
}

export async function handlePosts(request, env, url) {
  try {
    await ensurePostsTable(env.DB);

    const parts = url.pathname.split('/').filter(Boolean);
    const postId = parts[2] || null;
    const sessionUser = await getSessionUser(request, env);

    if (request.method === 'GET' && !postId) {
      const { results } = sessionUser?.id
        ? await env.DB.prepare(
            `SELECT id, platform, title, content, scheduled_date, status, created_at
             FROM posts
             WHERE user_id = ? OR user_id IS NULL
             ORDER BY created_at DESC`
          ).bind(sessionUser.id).all()
        : await env.DB.prepare(
            `SELECT id, platform, title, content, scheduled_date, status, created_at
             FROM posts
             ORDER BY created_at DESC`
          ).all();

      return jsonRes(results ?? []);
    }

    if (request.method === 'POST' && !postId) {
      const allowed = await hasActivePlanOrTrial(env.DB, sessionUser?.id);
      if (!allowed) {
        return jsonRes(
          {
            error:
              'Your 1-week free trial has ended. Subscribe for NPR 300/month on /accounts.html to schedule new posts.',
          },
          402
        );
      }

      const rawText = await request.text();
      if (!rawText) {
        return jsonRes({ error: 'Empty request body.' }, 400);
      }

      let body;
      try {
        body = JSON.parse(rawText);
      } catch {
        return jsonRes({ error: 'Invalid JSON request body (payload may be too large or malformed).' }, 400);
      }

      const content = String(body.content || '').trim();
      if (!content) {
        return jsonRes({ error: 'Post content (caption) is required.' }, 400);
      }

      const validPlatforms = ['linkedin', 'youtube', 'meta'];
      const rawPlatform = String(body.platform || 'linkedin').toLowerCase().trim();
      const platform = validPlatforms.includes(rawPlatform) ? rawPlatform : 'linkedin';

      const selectedList = Array.isArray(body.target_accounts)
        ? [...new Set(
            body.target_accounts
              .map((a) => String(a?.platform || '').toLowerCase().trim())
              .filter((p) => validPlatforms.includes(p))
          )]
        : [];
      const platformsList = selectedList.length > 0 ? selectedList : [platform];
      const platformsJson = JSON.stringify(platformsList);

      const title = String(body.title || '').trim() || null;
      const scheduledDate = body.scheduled_date
        ? String(body.scheduled_date)
        : new Date().toISOString();
      const status = body.status === 'published' ? 'published' : 'queue';
      const id = crypto.randomUUID();
      const userId = sessionUser?.id || null;

      await env.DB.prepare(
        `INSERT INTO posts (id, user_id, platform, platforms, title, content, scheduled_date, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(id, userId, platform, platformsJson, title, content, scheduledDate, status).run();

      return jsonRes(
        {
          id,
          platform,
          platforms: platformsList,
          title,
          content,
          scheduled_date: scheduledDate,
          status,
        },
        201
      );
    }

    if ((request.method === 'PATCH' || request.method === 'PUT') && postId) {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonRes({ error: 'Invalid JSON request body.' }, 400);
      }

      const existing = await env.DB.prepare(
        'SELECT id, title, content, scheduled_date, status FROM posts WHERE id = ?'
      ).bind(postId).first();

      if (!existing) {
        return jsonRes({ error: 'Post not found.' }, 404);
      }

      const nextTitle = body.title !== undefined ? (String(body.title).trim() || null) : existing.title;
      const nextContent = body.content !== undefined ? String(body.content).trim() : existing.content;
      const nextDate = body.scheduled_date !== undefined ? body.scheduled_date : existing.scheduled_date;
      const nextStatus = body.status !== undefined ? body.status : existing.status;

      if (!nextContent) {
        return jsonRes({ error: 'Post content cannot be empty.' }, 400);
      }

      await env.DB.prepare(
        `UPDATE posts
         SET title = ?, content = ?, scheduled_date = ?, status = ?
         WHERE id = ?`
      ).bind(nextTitle, nextContent, nextDate, nextStatus, postId).run();

      return jsonRes({
        id: postId,
        title: nextTitle,
        content: nextContent,
        scheduled_date: nextDate,
        status: nextStatus,
      });
    }

    if (request.method === 'DELETE' && postId) {
      await env.DB.prepare('DELETE FROM posts WHERE id = ?').bind(postId).run();
      return jsonRes({ success: true, id: postId });
    }

    return jsonRes({ error: 'Method not allowed on /api/posts' }, 405);
  } catch (err) {
    return jsonRes({ error: err?.message || 'Internal error while handling /api/posts.' }, 500);
  }
}
