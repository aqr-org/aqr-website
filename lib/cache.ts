/**
 * Cache configuration for the Supabase-backed directory profile pages, shared with the
 * routes that purge them.
 */

/** Cached member profile page data. */
export const MEMBER_PROFILE_TAG = 'member-profile';

/** Cached company profile page data. */
export const COMPANY_PROFILE_TAG = 'company-profile';

/**
 * How long a cached profile may be served without a purge.
 *
 * Members and admins edit these tables from the browser and then call router.refresh(),
 * which re-renders the page but cannot see past the server data cache. Five minutes keeps
 * the site convention for Supabase data and bounds how long their own edit stays hidden;
 * the nightly sync purges immediately, so membership changes do not wait for this.
 */
export const PROFILE_REVALIDATE_SECONDS = 300;

/**
 * Tags purged once the nightly Beacon sync has changed membership statuses, so cancelled
 * members leave the directory and the profiles at once instead of up to a window later.
 */
export const SYNC_PURGE_TAGS = [
  MEMBER_PROFILE_TAG,
  COMPANY_PROFILE_TAG,
  'members',
  'companies',
  'directory',
];
