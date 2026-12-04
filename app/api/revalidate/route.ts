import { revalidatePath, revalidateTag } from 'next/cache';
import { SYNC_PURGE_TAGS } from '@/lib/cache';

// Prefix -> unstable_cache tag, so editing shared content (nav, footer, event lists, etc.)
// invalidates the right cache immediately instead of waiting out its revalidate window.
// Checked in order, so more specific prefixes must come before their broader parents.
const TAG_RULES: [prefix: string, tag: string][] = [
  ['site-settings/main-navigation', 'navigation'],
  ['site-settings/footer', 'footer'],
  ['site-settings/seo-base', 'seo'],
  ['events/thehub/', 'webinars'],
  ['events/', 'events'],
  ['glossary/', 'glossary'],
  ['calendar/', 'calendar'],
  ['dir/', 'directory'],
  ['resources/inspiration/', 'inspiration'],
  ['members/', 'members'],
];

// Purges the Supabase-backed caches after the nightly Beacon sync has written new
// membership statuses, so cancelled members leave the directory at once.
function purgeSyncedCaches() {
  for (const tag of SYNC_PURGE_TAGS) {
    // A sentinel profile expires the entry on read instead of serving it stale first
    revalidateTag(tag, { expire: 0 });
  }
}

export async function POST(request: Request) {
  // Server-to-server purge, called by netlify/functions/sync-beacon-status.ts
  const providedSecret = request.headers.get('x-revalidate-secret');

  if (providedSecret !== null) {
    const secret = process.env.REVALIDATE_SECRET;

    if (!secret) {
      console.error('REVALIDATE_SECRET is not configured; refusing to purge from the sync');
      return new Response('REVALIDATE_SECRET is not configured', { status: 503 });
    }

    if (providedSecret !== secret) {
      return new Response('Unauthorized', { status: 401 });
    }

    purgeSyncedCaches();

    return new Response(`Revalidated ${SYNC_PURGE_TAGS.join(', ')}.`, { status: 200 });
  }

  // Storyblok publish webhook. Unauthenticated because Storyblok calls it, and it can
  // only revalidate the paths and tags the payload itself names.
  const body = await request.json();
  const fullSlug: string | undefined = body.story?.full_slug;
  const path = fullSlug ? `/${fullSlug}` : null;

  if (path) {
    revalidatePath(path);
  }

  // Revalidate members-only-sidebar API route if the story slug matches
  if (fullSlug === 'site-settings/members-only-sidebar') {
    // Revalidate the API route
    revalidatePath('/api/members-only-sidebar', 'page');
    revalidateTag('members-only-sidebar', { expire: 0 });
  }

  if (fullSlug) {
    const match = TAG_RULES.find(([prefix]) => fullSlug.startsWith(prefix));
    if (match) {
      revalidateTag(match[1], { expire: 0 });
    }
  }

  return new Response("Revalidated path.", { status: 200 });
}
