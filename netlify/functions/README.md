# Netlify Functions

This directory contains Netlify serverless functions.

## sync-beacon-status

Scheduled function that syncs Beacon CRM membership statuses with Supabase members and companies daily.

### Setup

1. **Environment Variables** (set in Netlify Dashboard > Site settings > Environment variables):
   - `SUPABASE_URL` - Your Supabase project URL
   - `SUPABASE_ANON_KEY` - Your Supabase anon/public key (or `SUPABASE_SERVICE_ROLE_KEY` for bypassing RLS)
   - `BEACON_AUTH_TOKEN` - Your BeaconCRM API authentication token
   - `BEACON_API_URL` - Your BeaconCRM API URL (e.g., `https://api.beaconcrm.org/v1/account/30435`)
   - `SYNC_MIRROR_AUTH_EMAIL` - Set to `true` to rename Supabase auth users when their email changes in Beacon. When unset the sync only logs the pending rename, because this moves a login credential.
   - `SITE_URL` - The site the sync purges caches on. Netlify's own `URL` variable is used when this is unset.
   - `REVALIDATE_SECRET` - Shared secret with `/api/revalidate`. Without it the sync logs `[CACHE_PURGE] Skipped` and cached pages wait out their own expiry.

### Schedule

- Runs daily at midnight UTC (`@daily` cron expression)

### Functionality

- Fetches membership records from BeaconCRM (Business Directory and Individual/Group)
- Matches members on `beacon_id` (the Beacon person ID), so correcting an address in Beacon does not detach the member; falls back to the stored email for rows without `beacon_id`
- Matches companies on `beacon_membership_id`, falling back to the organization `beacon_id`
- Updates `beacon_membership_status` in Supabase only if the status has changed
- Rewrites `members.email` from Beacon when the two disagree, so the stored address follows Beacon
- Renames the Supabase auth user to match Beacon only when `SYNC_MIRROR_AUTH_EMAIL=true`; otherwise logs the pending rename
- Skips a rename when the old address has no auth user, or the new address already belongs to a different one
- Reconciles removals: a member whose `beacon_id` no longer appears in any Beacon membership (person deleted or dropped from their membership) is marked `Cancelled`, so they leave the directory. This only runs when the full Beacon membership list was fetched cleanly
- Purges the site's cached directory and profile pages afterwards (`POST /api/revalidate` with `x-revalidate-secret`) when at least one row changed, so the directory reflects the run immediately
- Logs all status updates and removals to the function logs as structured `[STATUS_UPDATE]` / `[REMOVAL_SYNC]` lines
- Processes both members and companies within the same scheduled run

### Testing Locally

**Important**: You must start the Netlify dev server first before invoking functions.

```bash
# Install Netlify CLI if you haven't already
npm install -g netlify-cli

# Option 1: Start Netlify Dev and keep it running (recommended)
# In terminal 1:
netlify dev

# In terminal 2 (while netlify dev is running):
netlify functions:invoke sync-beacon-status

# Option 2: Use netlify dev in one command with --live flag
netlify dev --live

# Option 3: Test via HTTP once dev server is running
# Start netlify dev first, then in another terminal:
curl http://localhost:8888/.netlify/functions/sync-beacon-status
```

**Note**: Make sure you have a `.env` file or environment variables set locally:
- `SUPABASE_URL`
- `SUPABASE_ANON_KEY` (or `SUPABASE_SERVICE_ROLE_KEY`)
- `BEACON_AUTH_TOKEN`
- `BEACON_API_URL`

You can create a `.env` file in the project root with these variables for local testing.

### Monitoring

- View function logs in Netlify Dashboard > Functions > sync-beacon-status
- Status updates and removals are logged there as structured JSON lines

