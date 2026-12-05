const GRAPH_VERSION = 'v26.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;

export async function ensureMetaPagesTable(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS meta_targets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    page_id TEXT NOT NULL,
    page_name TEXT NOT NULL,
    page_access_token TEXT NOT NULL,
    ig_user_id TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`).run();
}

export async function syncMetaPagesAndInstagram(db, userAccessToken) {
  await ensureMetaPagesTable(db);

  const res = await fetch(
    `${GRAPH_BASE}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&access_token=${encodeURIComponent(userAccessToken)}`
  );
  const data = await res.json();

  if (!res.ok || data.error) {
    throw new Error(data.error?.message || 'Failed to fetch Meta Pages from Graph API.');
  }

  const pages = data.data || [];
  for (const page of pages) {
    const igId = page.instagram_business_account?.id || null;
    const existing = await db.prepare(
      'SELECT id FROM meta_targets WHERE page_id = ?'
    ).bind(page.id).first();

    if (existing) {
      await db.prepare(
        `UPDATE meta_targets
         SET page_name = ?, page_access_token = ?, ig_user_id = ?, updated_at = CURRENT_TIMESTAMP
         WHERE page_id = ?`
      ).bind(page.name, page.access_token, igId, page.id).run();
    } else {
      await db.prepare(
        `INSERT INTO meta_targets (page_id, page_name, page_access_token, ig_user_id)
         VALUES (?, ?, ?, ?)`
      ).bind(page.id, page.name, page.access_token, igId).run();
    }
  }

  return pages;
}

export async function publishToFacebookPage(pageId, pageAccessToken, message, link = '') {
  const params = new URLSearchParams({
    message,
    access_token: pageAccessToken,
  });
  if (link) params.set('link', link);

  const res = await fetch(`${GRAPH_BASE}/${encodeURIComponent(pageId)}/feed`, {
    method: 'POST',
    body: params,
  });
  const data = await res.json();

  if (!res.ok || data.error) {
    throw new Error(data.error?.message || 'Facebook Page feed publish failed.');
  }

  return { target: 'facebook_page', page_id: pageId, post_id: data.id };
}

export async function publishImageToInstagram(igUserId, pageAccessToken, imageUrl, caption = '') {
  if (!imageUrl) {
    throw new Error('Instagram Graph API publishing requires a public image_url.');
  }

  // Step 1: Create media container
  const createRes = await fetch(`${GRAPH_BASE}/${encodeURIComponent(igUserId)}/media`, {
    method: 'POST',
    body: new URLSearchParams({
      image_url: imageUrl,
      caption,
      access_token: pageAccessToken,
    }),
  });
  const container = await createRes.json();

  if (!createRes.ok || container.error || !container.id) {
    throw new Error(container.error?.message || 'Instagram media container creation failed.');
  }

  // Step 2: Publish media container
  const publishRes = await fetch(`${GRAPH_BASE}/${encodeURIComponent(igUserId)}/media_publish`, {
    method: 'POST',
    body: new URLSearchParams({
      creation_id: container.id,
      access_token: pageAccessToken,
    }),
  });
  const published = await publishRes.json();

  if (!publishRes.ok || published.error || !published.id) {
    throw new Error(published.error?.message || 'Instagram media_publish failed.');
  }

  return { target: 'instagram', ig_user_id: igUserId, media_id: published.id };
}

export async function publishPostToMeta(db, post) {
  await ensureMetaPagesTable(db);

  const target = await db.prepare(
    'SELECT page_id, page_name, page_access_token, ig_user_id FROM meta_targets ORDER BY id ASC LIMIT 1'
  ).first();

  if (!target?.page_access_token) {
    throw new Error('No connected Meta Page token found. Reconnect Meta via /api/auth/meta.');
  }

  const text = post.title ? `${post.title}\n\n${post.content}` : post.content;

  // Publish to Facebook Page feed
  const fbResult = await publishToFacebookPage(
    target.page_id,
    target.page_access_token,
    text,
    post.link || ''
  );

  // If an image_url is provided and an IG account is linked, publish to Instagram too
  let igResult = null;
  if (target.ig_user_id && post.image_url) {
    igResult = await publishImageToInstagram(
      target.ig_user_id,
      target.page_access_token,
      post.image_url,
      text
    );
  }

  return { facebook: fbResult, instagram: igResult };
}