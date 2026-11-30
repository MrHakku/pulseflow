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

export async function ensurePostsTable(db) {
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS posts (
      id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      platforms TEXT NOT NULL,
      scheduled_date TEXT NOT NULL,
      status TEXT DEFAULT 'queue',
      media_url TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
}

export async function handlePosts(request, env, url) {
  const path = url.pathname;
  const method = request.method;

  await ensurePostsTable(env.DB);

  // GET /api/posts — List all posts (optional ?status=queue|published|draft)
  if (path === '/api/posts' && method === 'GET') {
    try {
      const statusFilter = url.searchParams.get('status');
      let stmt;

      if (statusFilter) {
        stmt = env.DB.prepare(
          'SELECT * FROM posts WHERE status = ? ORDER BY created_at DESC'
        ).bind(statusFilter);
      } else {
        stmt = env.DB.prepare(
          'SELECT * FROM posts ORDER BY created_at DESC'
        );
      }

      const { results } = await stmt.all();
      const normalized = (results ?? []).map((row) => {
        let platforms = [];
        try {
          platforms = typeof row.platforms === 'string' ? JSON.parse(row.platforms) : (row.platforms || []);
        } catch {
          platforms = [];
        }
        return { ...row, platforms };
      });

      return jsonResponse(normalized, 200);
    } catch (err) {
      return jsonResponse({ error: err.message || 'Failed to fetch posts.' }, 500);
    }
  }

  // POST /api/posts — Create a new scheduled or draft post
  if (path === '/api/posts' && method === 'POST') {
    try {
      const body = await request.json();
      const content = (body.content || '').trim();
      if (!content) {
        return jsonResponse({ error: 'Post content is required.' }, 400);
      }

      const id = crypto.randomUUID();
      const platforms = Array.isArray(body.platforms) ? body.platforms : [];
      const scheduledDate = body.scheduled_date || new Date().toISOString();
      const status = body.status || 'queue';
      const mediaUrl = body.media_url || null;

      await env.DB.prepare(
        `INSERT INTO posts (id, content, platforms, scheduled_date, status, media_url)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(
        id,
        content,
        JSON.stringify(platforms),
        scheduledDate,
        status,
        mediaUrl
      ).run();

      return jsonResponse(
        {
          success: true,
          id,
          post: {
            id,
            content,
            platforms,
            scheduled_date: scheduledDate,
            status,
            media_url: mediaUrl,
          },
        },
        201
      );
    } catch (err) {
      return jsonResponse({ error: err.message || 'Failed to create post.' }, 500);
    }
  }

  // PATCH /api/posts/:id — Update content, platforms, schedule, or status
  const postMatch = path.match(/^\/api\/posts\/([^/]+)$/);
  if (postMatch && method === 'PATCH') {
    try {
      const postId = decodeURIComponent(postMatch[1]);
      const existing = await env.DB.prepare('SELECT * FROM posts WHERE id = ?').bind(postId).first();
      if (!existing) {
        return jsonResponse({ error: 'Post not found.' }, 404);
      }

      const body = await request.json();
      const nextContent = body.content !== undefined ? String(body.content).trim() : existing.content;
      const nextPlatforms = body.platforms !== undefined ? JSON.stringify(body.platforms) : existing.platforms;
      const nextScheduledDate = body.scheduled_date !== undefined ? body.scheduled_date : existing.scheduled_date;
      const nextStatus = body.status !== undefined ? body.status : existing.status;
      const nextMediaUrl = body.media_url !== undefined ? body.media_url : existing.media_url;

      await env.DB.prepare(
        `UPDATE posts
         SET content = ?, platforms = ?, scheduled_date = ?, status = ?, media_url = ?
         WHERE id = ?`
      ).bind(nextContent, nextPlatforms, nextScheduledDate, nextStatus, nextMediaUrl, postId).run();

      return jsonResponse({ success: true, id: postId }, 200);
    } catch (err) {
      return jsonResponse({ error: err.message || 'Failed to update post.' }, 500);
    }
  }

  // DELETE /api/posts/:id — Delete a post from D1
  if (postMatch && method === 'DELETE') {
    try {
      const postId = decodeURIComponent(postMatch[1]);
      const res = await env.DB.prepare('DELETE FROM posts WHERE id = ?').bind(postId).run();
      if ((res.meta?.changes ?? 0) === 0) {
        return jsonResponse({ error: 'Post not found.' }, 404);
      }
      return jsonResponse({ success: true, id: postId }, 200);
    } catch (err) {
      return jsonResponse({ error: err.message || 'Failed to delete post.' }, 500);
    }
  }

  return null;
}
