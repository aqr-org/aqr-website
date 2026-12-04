import { schedule } from '@netlify/functions';
import { createClient } from '../../lib/supabase/serverless';

interface Member {
  id: string;
  email: string;
  firstname?: string;
  lastname?: string;
  beacon_membership: string;
  beacon_membership_status?: string | null;
  beacon_id?: string | null; // Person ID from Beacon (the stable key across email changes)
}

interface Company {
  id: string;
  name: string;
  beacon_membership_id: string;
  beacon_membership_status?: string | null;
  beacon_id?: string | null; // Organization ID from Beacon (optional)
}

interface ChangedMembership {
  id: string;
  status: string[];
  type: string[];
  updated_at: string;
  memberEmails: string[]; // Emails of referenced persons (for Individual/Group memberships)
  memberIds: string[]; // Person IDs of referenced persons, stable across email changes
  memberEmailsById: { [personId: string]: string }; // Primary Beacon email per person ID
  organizationIds: string[]; // IDs of referenced organizations (for Business Directory memberships)
  organizationNames: string[]; // Names of referenced organizations (for Business Directory memberships)
}

interface BeaconFetchResult {
  memberships: ChangedMembership[];
  // True only when every page was fetched cleanly. The removal reconciliation
  // must not judge "absent from Beacon" against a partial list.
  complete: boolean;
}

/**
 * Fetches Business Directory + Individual/Group memberships from BeaconCRM API.
 * We compare Beacon status to Supabase status on every run.
 */
async function fetchChangedBeaconMemberships(retries = 2): Promise<BeaconFetchResult> {
  const beaconAuthToken = process.env.BEACON_AUTH_TOKEN;
  const beaconApiUrl = process.env.BEACON_API_URL;

  if (!beaconAuthToken) {
    console.error('BEACON_AUTH_TOKEN not configured');
    return { memberships: [], complete: false };
  }

  if (!beaconApiUrl) {
    console.error('BEACON_API_URL not configured');
    return { memberships: [], complete: false };
  }

  // Use list endpoint with pagination so we deterministically fetch all records.
  // Beacon docs: up to 300 requests/minute, per_page max 200.
  // We use max page size to minimize calls and pace requests to stay safe.
  const perPage = 200;
  const interPageDelayMs = 250; // 4 req/s = 240 req/min, below 300 req/min limit

  const allChangedMemberships: ChangedMembership[] = [];

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      // Reset on retry
      if (attempt > 0) {
        allChangedMemberships.length = 0;
      }

      let page = 1;
      let expectedTotal: number | null = null;

      while (true) {
        const listUrl = `${beaconApiUrl}/entities/membership?page=${page}&per_page=${perPage}&sort_by=id&sort_direction=asc`;
        const response = await fetch(listUrl, {
          headers: {
            'Authorization': `Bearer ${beaconAuthToken}`,
            'Beacon-Application': 'developer_api',
            'Content-Type': 'application/json'
          }
        });

        if (response.status === 429) {
          // Rate limited - wait and retry
          const waitTime = (attempt + 1) * 5000; // 5s, 10s, 15s
          console.warn(`Rate limited for memberships list page ${page}, waiting ${waitTime}ms before retry ${attempt + 1}/${retries}`);
          if (attempt < retries) {
            await new Promise(resolve => setTimeout(resolve, waitTime));
            break; // retry whole fetch pass
          }
          console.error(`Failed to fetch memberships after ${retries} retries: 429 Rate Limited`);
          return { memberships: allChangedMemberships, complete: false }; // Return what we have so far
        }

        if (!response.ok) {
          console.error(`Failed to fetch memberships page ${page}: ${response.status} ${response.statusText}`);
          // Try to get error details
          try {
            const errorData = await response.text();
            console.error(`Error details: ${errorData}`);
          } catch (e) {
            // Ignore error reading error response
          }
          // If it's a client error (4xx), don't retry
          if (response.status >= 400 && response.status < 500) {
            return { memberships: allChangedMemberships, complete: false }; // Return what we have so far
          }
          // For server errors, break to retry outer loop
          break;
        }

        const data = await response.json();
        const results = data.results || [];
        const total = typeof data.total === 'number' ? data.total : null;
        if (expectedTotal === null && total !== null) {
          expectedTotal = total;
        }

        console.log(`[DEBUG] Beacon memberships page ${page}: ${results.length} result(s), total=${total ?? 'unknown'}`);

        if (results.length === 0) {
          break;
        }

        // Keep all memberships from Beacon response for full comparison.
        const pageMemberships: ChangedMembership[] = results
          .map((result: any) => {
            const entity = result.entity;
            if (!entity) return null;

            // Log first few memberships for debugging
            if (allChangedMemberships.length < 3) {
              console.log(`[DEBUG] Membership ${entity.id}: status=${JSON.stringify(entity.status)}, updated_at=${entity.updated_at || entity.updatedAt}`);
            }
            
            const statusArray = entity.status || [];
            
            // Extract member emails and organization IDs/names from references
            const references = result.references || [];
            const memberEmails: string[] = [];
            const memberIds: string[] = [];
            const memberEmailsById: { [personId: string]: string } = {};
            const organizationIds: string[] = [];
            const organizationNames: string[] = [];
            
            references.forEach((ref: any) => {
              const refEntity = ref.entity;
              if (!refEntity) return;
              
              // Use entity_type_id to distinguish entity types precisely
              // 268434 = person (member)
              // 268431 = organization (company)
              if (refEntity.entity_type_id === 268434) {
                // Person entity - extract the ID and emails
                if (refEntity.id != null) {
                  memberIds.push(String(refEntity.id));
                }
                if (refEntity.emails && Array.isArray(refEntity.emails)) {
                  refEntity.emails.forEach((emailObj: any) => {
                    if (emailObj.email) {
                      const normalized = emailObj.email.toLowerCase().trim();
                      memberEmails.push(normalized);
                      // Beacon returns the primary address first
                      if (refEntity.id != null && !memberEmailsById[String(refEntity.id)]) {
                        memberEmailsById[String(refEntity.id)] = normalized;
                      }
                    }
                  });
                }
              } else if (refEntity.entity_type_id === 268431) {
                // Organization entity - extract organization ID
                if (refEntity.id) {
                  organizationIds.push(String(refEntity.id));
                }
                // Also extract organization name for logging/debugging
                if (refEntity.name) {
                  const orgName = typeof refEntity.name === 'string' 
                    ? refEntity.name 
                    : refEntity.name.full || refEntity.name;
                  if (orgName) {
                    organizationNames.push(orgName.trim());
                  }
                }
              }
            });
            
            return {
              id: String(entity.id),
              status: statusArray,
              type: entity.type || [],
              updated_at: entity.updated_at || entity.updatedAt || '',
              memberEmails,
              memberIds,
              memberEmailsById,
              organizationIds,
              organizationNames
            };
          })
          .filter((membership: ChangedMembership | null) => membership !== null);

        console.log(`[DEBUG] Memberships on this page: ${pageMemberships.length} membership(s)`);
        allChangedMemberships.push(...pageMemberships);

        // Stop when we've reached the documented total.
        if (expectedTotal !== null && allChangedMemberships.length >= expectedTotal) {
          break;
        }

        // If this page is short, we're at the end.
        if (results.length < perPage) {
          break;
        }

        page++;
        await new Promise(resolve => setTimeout(resolve, interPageDelayMs));
      }

      // Successfully fetched all pages for this attempt
      console.log(`Found ${allChangedMemberships.length} membership(s) in Beacon for status comparison (expected total: ${expectedTotal ?? 'unknown'})`);
      return { memberships: allChangedMemberships, complete: true };
    } catch (error) {
      if (attempt < retries) {
        const waitTime = (attempt + 1) * 2000;
        console.warn(`Error fetching memberships, retrying in ${waitTime}ms...`);
        await new Promise(resolve => setTimeout(resolve, waitTime));
        continue;
      }
      console.error(`Error fetching memberships:`, error);
      // Return what we have so far instead of empty array
      return { memberships: allChangedMemberships, complete: false };
    }
  }

  // Return what we have if we exhausted retries
  return { memberships: allChangedMemberships, complete: false };
}

/**
 * Updates a member's status in Supabase
 * Returns update details object if an update was made, null otherwise
 */
async function updateMemberStatus(
  member: Member,
  newStatus: string | null,
  supabaseClient: ReturnType<typeof createClient>,
  beaconEmail?: string
): Promise<{
  entity_type: 'member';
  member_id: string;
  company_id: null;
  member_email: string;
  old_status: string | null;
  new_status: string;
  beacon_membership_id: string;
  old_email?: string;
  new_email?: string;
} | null> {
  const currentStatus = member.beacon_membership_status || null;
  const normalizedNewStatus = newStatus?.trim() || null;
  const normalizedCurrentStatus = currentStatus?.trim() || null;

  const currentEmail = (member.email || '').toLowerCase().trim();
  const mirroredEmail = beaconEmail?.toLowerCase().trim() || null;
  const emailChanged = Boolean(mirroredEmail && mirroredEmail !== currentEmail);

  // Only update if status or email has changed
  if (normalizedNewStatus === normalizedCurrentStatus && !emailChanged) {
    return null; // No change needed
  }

  const updatePayload: { beacon_membership_status: string | null; email?: string } = {
    beacon_membership_status: normalizedNewStatus,
  };
  if (emailChanged && mirroredEmail) {
    updatePayload.email = mirroredEmail;
  }

  // Update member status (and email, when Beacon disagrees) in Supabase
  const { error: updateError } = await supabaseClient
    .from('members')
    .update(updatePayload)
    .eq('id', member.id);

  if (updateError) {
    console.error(`Failed to update member ${member.id}:`, updateError);
    return null;
  }

  const updateDetail = {
    entity_type: 'member' as const,
    member_id: member.id,
    company_id: null,
    member_email: member.email,
    old_status: normalizedCurrentStatus,
    new_status: normalizedNewStatus || '',
    beacon_membership_id: member.beacon_membership,
    ...(emailChanged && mirroredEmail ? { old_email: currentEmail, new_email: mirroredEmail } : {}),
  };

  console.log(`[STATUS_UPDATE] ${JSON.stringify(updateDetail)}`);
  console.log(`Updated member ${member.id} (${member.email}): ${normalizedCurrentStatus} → ${normalizedNewStatus}`);

  if (emailChanged && mirroredEmail) {
    console.log(`[EMAIL_UPDATE] Member ${member.id}: ${currentEmail} → ${mirroredEmail}`);
  }
  
  return updateDetail;
}

let cachedAuthEmailMap: Map<string, string> | null = null;

/**
 * Lists Supabase auth users once per run and caches the email -> id mapping.
 * Returns null when the service role key is unavailable, since auth.users is not
 * reachable with the anon key.
 */
async function getAuthEmailMap(
  supabaseClient: ReturnType<typeof createClient>
): Promise<Map<string, string> | null> {
  if (cachedAuthEmailMap) {
    return cachedAuthEmailMap;
  }

  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
    console.error('[AUTH_SYNC] SUPABASE_SERVICE_ROLE_KEY not configured, skipping auth email mirroring');
    return null;
  }

  const map = new Map<string, string>();
  const perPage = 1000;
  let page = 1;

  while (true) {
    const { data, error } = await supabaseClient.auth.admin.listUsers({ page, perPage });

    if (error) {
      console.error('[AUTH_SYNC] Failed to list auth users:', error.message);
      return null;
    }

    (data?.users ?? []).forEach(user => {
      if (user.email) {
        map.set(user.email.toLowerCase().trim(), user.id);
      }
    });

    if (!data?.users || data.users.length < perPage) {
      break;
    }
    page++;
  }

  cachedAuthEmailMap = map;
  return map;
}

/**
 * Mirrors a Beacon email change onto the Supabase auth user, which is the actual
 * login credential. Guards keep it from touching an address that already belongs
 * to someone else; anything skipped is logged for manual follow-up.
 */
type AuthRenameOutcome = 'renamed' | 'dry-run' | 'no-auth-user' | 'conflict' | 'failed';

async function renameAuthUserEmail(
  supabaseClient: ReturnType<typeof createClient>,
  oldEmail: string,
  newEmail: string,
  memberId: string
): Promise<AuthRenameOutcome> {
  const normalizedOld = oldEmail.toLowerCase().trim();
  const normalizedNew = newEmail.toLowerCase().trim();

  const authEmailMap = await getAuthEmailMap(supabaseClient);
  if (!authEmailMap) {
    return 'failed';
  }

  const userId = authEmailMap.get(normalizedOld);
  if (!userId) {
    console.log(`[AUTH_SYNC] No auth user for ${normalizedOld}, nothing to rename (member ${memberId})`);
    return 'no-auth-user';
  }

  const conflictingUserId = authEmailMap.get(normalizedNew);
  if (conflictingUserId && conflictingUserId !== userId) {
    console.error(`[AUTH_SYNC] Refusing to rename ${normalizedOld} -> ${normalizedNew}: address already belongs to auth user ${conflictingUserId}`);
    return 'conflict';
  }

  // Renaming an auth address moves someone's login credential, so it stays opt-in.
  // Any Beacon data-entry mistake would otherwise propagate straight to sign-in,
  // including handing a shared company mailbox to whoever replaced it.
  if (process.env.SYNC_MIRROR_AUTH_EMAIL !== 'true') {
    console.log(`[AUTH_SYNC] DRY RUN (set SYNC_MIRROR_AUTH_EMAIL=true to apply): would rename auth user ${userId} ${normalizedOld} -> ${normalizedNew} (member ${memberId})`);
    return 'dry-run';
  }

  const { error } = await supabaseClient.auth.admin.updateUserById(userId, {
    email: normalizedNew,
    email_confirm: true,
  });

  if (error) {
    console.error(`[AUTH_SYNC] Failed to rename auth user ${userId} (${normalizedOld} -> ${normalizedNew}):`, error.message);
    return 'failed';
  }

  authEmailMap.delete(normalizedOld);
  authEmailMap.set(normalizedNew, userId);
  console.log(`[AUTH_SYNC] Renamed auth user ${userId}: ${normalizedOld} -> ${normalizedNew} (member ${memberId})`);
  return 'renamed';
}

/**
 * Updates a company's status in Supabase
 * Returns update details object if an update was made, null otherwise
 */
async function updateCompanyStatus(
  company: Company,
  newStatus: string | null,
  supabaseClient: ReturnType<typeof createClient>
): Promise<{
  entity_type: 'company';
  member_id: null;
  company_id: string;
  company_name: string;
  old_status: string | null;
  new_status: string;
  beacon_membership_id: string;
} | null> {
  const currentStatus = company.beacon_membership_status || null;
  const normalizedNewStatus = newStatus?.trim() || null;
  const normalizedCurrentStatus = currentStatus?.trim() || null;

  // Only update if status has changed
  if (normalizedNewStatus === normalizedCurrentStatus) {
    return null; // No change needed
  }

  // Update company status in Supabase
  const { error: updateError } = await supabaseClient
    .from('companies')
    .update({ beacon_membership_status: normalizedNewStatus })
    .eq('id', company.id);

  if (updateError) {
    console.error(`Failed to update company ${company.id}:`, updateError);
    return null;
  }

  const updateDetail = {
    entity_type: 'company' as const,
    member_id: null,
    company_id: company.id,
    company_name: company.name,
    old_status: normalizedCurrentStatus,
    new_status: normalizedNewStatus || '',
    beacon_membership_id: company.beacon_membership_id,
  };

  console.log(`[STATUS_UPDATE] ${JSON.stringify(updateDetail)}`);
  console.log(`Updated company ${company.id} (${company.name}): ${normalizedCurrentStatus} → ${normalizedNewStatus}`);
  
  return updateDetail;
}

/**
 * Purges the site's cached directory and profile pages after a run that changed
 * membership statuses, so a cancellation leaves the directory immediately instead of
 * waiting out the cache window.
 *
 * A failure here must not fail the sync: the caches still expire on their own.
 */
async function purgeCachedPages(changeCount: number) {
  const baseUrl = process.env.SITE_URL || process.env.URL;
  const secret = process.env.REVALIDATE_SECRET;

  if (!baseUrl) {
    console.warn('[CACHE_PURGE] Skipped: SITE_URL (or Netlify URL) is not configured');
    return;
  }

  if (!secret) {
    console.warn('[CACHE_PURGE] Skipped: REVALIDATE_SECRET is not configured');
    return;
  }

  try {
    const response = await fetch(new URL('/api/revalidate', baseUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-revalidate-secret': secret,
      },
      body: JSON.stringify({ source: 'sync-beacon-status', changes: changeCount }),
    });

    console.log(`[CACHE_PURGE] ${response.status} ${await response.text()}`);
  } catch (error) {
    console.error('[CACHE_PURGE] Failed to purge cached pages:', error);
  }
}

/**
 * Main sync handler - Optimized version
 * Queries Beacon API for changed memberships instead of checking all Supabase members
 */
async function syncBeaconStatuses(
  event?: any,
  context?: any
): Promise<{ statusCode: number; body: string }> {
  console.log('=== Starting Beacon membership status sync (optimized) ===');
  const startTime = Date.now();

  try {
    const supabase = createClient();

    // Step 1: Fetch changed memberships from Beacon API
    const { memberships: changedMemberships, complete: beaconFetchComplete } = await fetchChangedBeaconMemberships();

    console.log(`[DEBUG] Total changed memberships found: ${changedMemberships.length}`);
    if (changedMemberships.length > 0) {
      console.log(`[DEBUG] First few membership IDs: ${changedMemberships.slice(0, 5).map(m => m.id).join(', ')}`);
    }

    if (changedMemberships.length === 0) {
      console.log('No memberships found in Beacon');
      console.log('=== Function ran successfully: No changes to sync ===');
      return {
        statusCode: 200,
        body: JSON.stringify({ 
          message: 'No memberships found', 
          changedMemberships: 0,
          updated: 0 
        }),
      };
    }

    console.log(`Found ${changedMemberships.length} changed membership(s) in Beacon`);

    // Step 2: Separate memberships by type
    // Business Directory types should only update companies
    // Individual/Group Membership types should only update members
    const BUSINESS_DIRECTORY_TYPES = [
      'Business Directory',
      'Business Directory Basic',
      'Business Directory Standard',
      'Business Directory Enhanced'
    ];

    const businessDirectoryMemberships = changedMemberships.filter(membership => {
      const membershipTypes = membership.type || [];
      return membershipTypes.some(type => BUSINESS_DIRECTORY_TYPES.includes(type));
    });

    const individualGroupMemberships = changedMemberships.filter(membership => {
      const membershipTypes = membership.type || [];
      return !membershipTypes.some(type => BUSINESS_DIRECTORY_TYPES.includes(type));
    });

    console.log(`Split memberships: ${businessDirectoryMemberships.length} Business Directory, ${individualGroupMemberships.length} Individual/Group`);

    // Step 3: Extract membership IDs by type
    const businessDirectoryIds = businessDirectoryMemberships.map(m => m.id);
    const individualGroupIds = individualGroupMemberships.map(m => m.id);

    // Step 4: Extract emails and organization names/IDs from membership references
    // For Individual/Group memberships: collect all member emails
    // For Business Directory memberships: collect all organization names and IDs
    const memberEmailsToUpdate = new Set<string>();
    const organizationNamesToUpdate = new Set<string>();
    const organizationIdsToUpdate = new Set<string>();
    
    // Map membership ID to the membership object for status lookup
    const membershipMap = new Map<string, ChangedMembership>();
    
    individualGroupMemberships.forEach(membership => {
      membershipMap.set(membership.id, membership);
      membership.memberEmails.forEach(email => memberEmailsToUpdate.add(email));
    });
    
    businessDirectoryMemberships.forEach(membership => {
      membershipMap.set(membership.id, membership);
      membership.organizationIds.forEach(orgId => organizationIdsToUpdate.add(orgId));
      membership.organizationNames.forEach(orgName => organizationNamesToUpdate.add(orgName.toLowerCase().trim()));
    });
    
    console.log(`[DEBUG] Found ${memberEmailsToUpdate.size} unique member email(s) from Individual/Group memberships`);
    console.log(`[DEBUG] Found ${organizationIdsToUpdate.size} unique organization ID(s) and ${organizationNamesToUpdate.size} unique organization name(s) from Business Directory memberships`);

    // Step 5: Query Supabase for matching entities by email/organization ID
    let allMembers: Member[] = [];
    let allCompanies: Company[] = [];
    
    // Create a map to track which membership(s) each member/company should be updated with
    // A member might be referenced in multiple Individual/Group memberships - use the most recent non-Active one
    const memberEmailToMembershipMap = new Map<string, ChangedMembership>();
    // Map membership ID to membership (for companies matched by beacon_membership_id)
    const membershipIdToMembershipMap = new Map<string, ChangedMembership>();
    // Map organization ID (beacon_id) to membership (for companies matched by beacon_id)
    const organizationIdToMembershipMap = new Map<string, ChangedMembership>();

    // Query members by email for Individual/Group memberships
    if (memberEmailsToUpdate.size > 0) {
      const emailArray = Array.from(memberEmailsToUpdate);
      const BATCH_SIZE = 100;
      
      for (let i = 0; i < emailArray.length; i += BATCH_SIZE) {
        const batch = emailArray.slice(i, i + BATCH_SIZE);
        
        const { data: members, error: membersError } = await supabase
          .from('members')
          .select('id, email, firstname, lastname, beacon_membership, beacon_membership_status')
          .in('email', batch);

        if (membersError) {
          console.error(`Failed to fetch members batch:`, membersError);
        } else {
          // For each member found, determine which membership to use for status update
          (members || []).forEach(member => {
            const normalizedEmail = member.email.toLowerCase().trim();
            
            // Find all Individual/Group memberships that reference this member
            const matchingMemberships = individualGroupMemberships.filter(m =>
              m.memberEmails.includes(normalizedEmail)
            );
            
            if (matchingMemberships.length > 0) {
              // Use the membership with the most recent updated_at
              const mostRecent = matchingMemberships.reduce((latest, current) => {
                const latestDate = new Date(latest.updated_at);
                const currentDate = new Date(current.updated_at);
                return currentDate > latestDate ? current : latest;
              });
              
              memberEmailToMembershipMap.set(normalizedEmail, mostRecent);
              allMembers.push(member);
            }
          });
        }
      }
    }

    // Query members by beacon_id as well. That is the key that survives an email
    // change, so a member whose address was corrected in Beacon is still matched
    // and their members.email can be re-synced from the authoritative value.
    const memberIdToMembershipMap = new Map<string, ChangedMembership>();
    const personIdToBeaconEmail = new Map<string, string>();
    const personIdsToUpdate = new Set<string>();

    individualGroupMemberships.forEach(membership => {
      membership.memberIds.forEach(personId => personIdsToUpdate.add(personId));
      Object.entries(membership.memberEmailsById).forEach(([personId, email]) => {
        personIdToBeaconEmail.set(personId, email);
      });
    });

    if (personIdsToUpdate.size > 0) {
      const personIdArray = Array.from(personIdsToUpdate);
      const BATCH_SIZE = 100;

      for (let i = 0; i < personIdArray.length; i += BATCH_SIZE) {
        const batch = personIdArray.slice(i, i + BATCH_SIZE);

        const { data: members, error: membersError } = await supabase
          .from('members')
          .select('id, email, firstname, lastname, beacon_membership, beacon_membership_status, beacon_id')
          .in('beacon_id', batch);

        if (membersError) {
          console.error(`Failed to fetch members by beacon_id batch:`, membersError);
          continue;
        }

        console.log(`[DEBUG] Matched ${(members || []).length} member(s) by beacon_id`);

        (members || []).forEach(member => {
          const personId = String(member.beacon_id);

          const matchingMemberships = individualGroupMemberships.filter(m =>
            m.memberIds.includes(personId)
          );

          if (matchingMemberships.length === 0) {
            return;
          }

          const mostRecent = matchingMemberships.reduce((latest, current) => {
            const latestDate = new Date(latest.updated_at);
            const currentDate = new Date(current.updated_at);
            return currentDate > latestDate ? current : latest;
          });

          memberIdToMembershipMap.set(member.id, mostRecent);

          if (!allMembers.some(existing => existing.id === member.id)) {
            allMembers.push(member);
          }
        });
      }
    }

    // Query companies for Business Directory memberships
    // Match by beacon_membership_id first, then by organization ID (beacon_id field) if available
    if (businessDirectoryIds.length > 0) {
      const BATCH_SIZE = 100;
      
      // First, try matching by beacon_membership_id
      for (let i = 0; i < businessDirectoryIds.length; i += BATCH_SIZE) {
        const batch = businessDirectoryIds.slice(i, i + BATCH_SIZE);
        
        const { data: companies, error: companiesError } = await supabase
          .from('companies')
          .select('id, name, beacon_membership_id, beacon_membership_status, beacon_id')
          .in('beacon_membership_id', batch);

        if (companiesError) {
          console.error(`Failed to fetch companies batch:`, companiesError);
        } else {
          // For each company found, use the membership that matches its beacon_membership_id
          (companies || []).forEach(company => {
            const membershipId = company.beacon_membership_id;
            const membership = businessDirectoryMemberships.find(m => m.id === membershipId);
            
            if (membership) {
              // Store mapping by membership ID
              membershipIdToMembershipMap.set(membershipId, membership);
              allCompanies.push(company);
            }
          });
        }
      }
      
      // Also try matching by organization ID (beacon_id field) if companies have it
      // This handles cases where beacon_membership_id might not be set correctly
      if (organizationIdsToUpdate.size > 0) {
        const orgIdArray = Array.from(organizationIdsToUpdate);
        
        for (let i = 0; i < orgIdArray.length; i += BATCH_SIZE) {
          const batch = orgIdArray.slice(i, i + BATCH_SIZE);
          
          // Query companies by beacon_id (organization ID from Beacon)
          const { data: companies, error: companiesError } = await supabase
            .from('companies')
            .select('id, name, beacon_membership_id, beacon_membership_status, beacon_id')
            .in('beacon_id', batch);

          if (companiesError) {
            // beacon_id field might not exist, that's okay - we'll skip this matching method
            console.log(`[DEBUG] Companies table might not have beacon_id field, skipping organization ID matching`);
          } else {
            // For each company found, find the Business Directory membership that references this organization
            (companies || []).forEach(company => {
              // Skip if already matched
              if (allCompanies.some(c => c.id === company.id)) {
                return;
              }
              
              const orgId = String(company.beacon_id);
              const matchingMemberships = businessDirectoryMemberships.filter(m =>
                m.organizationIds.includes(orgId)
              );
              
              if (matchingMemberships.length > 0) {
                // Use the membership with the most recent updated_at
                const mostRecent = matchingMemberships.reduce((latest, current) => {
                  const latestDate = new Date(latest.updated_at);
                  const currentDate = new Date(current.updated_at);
                  return currentDate > latestDate ? current : latest;
                });
                
                // Store mapping by organization ID (beacon_id) for direct lookup
                organizationIdToMembershipMap.set(orgId, mostRecent);
                // Also store by membership ID for consistency
                membershipIdToMembershipMap.set(mostRecent.id, mostRecent);
                allCompanies.push(company);
                console.log(`[DEBUG] Matched company "${company.name}" (beacon_id: ${orgId}) to Business Directory membership ${mostRecent.id} by organization ID`);
              }
            });
          }
        }
      }
    }

    console.log(`Matched ${allMembers.length} member(s) for Individual/Group memberships and ${allCompanies.length} company(ies) for Business Directory memberships`);

    // Step 6: Process updates in parallel batches
    const updateBatchSize = 10; // Process 10 updates in parallel
    let updatedMemberCount = 0;
    let updatedCompanyCount = 0;
    let errorCount = 0;
    const updateDetails: Array<{
      entity_type: 'member' | 'company';
      member_id?: string | null;
      company_id?: string | null;
      member_email?: string;
      company_name?: string;
      old_status: string | null;
      new_status: string;
      beacon_membership_id: string;
      old_email?: string;
      new_email?: string;
    }> = [];

    // Process members in batches
    for (let i = 0; i < allMembers.length; i += updateBatchSize) {
      const batch = allMembers.slice(i, i + updateBatchSize);
      const updatePromises = batch.map(async (member) => {
        try {
          const normalizedEmail = member.email.toLowerCase().trim();
          // Prefer the beacon_id match: it survives an email change, whereas the
          // email map only matches while members.email still equals Beacon's value.
          const membership = memberIdToMembershipMap.get(member.id)
            || memberEmailToMembershipMap.get(normalizedEmail);
          
          if (membership) {
            const newStatus = membership.status?.[0] || null;
            const beaconEmail = member.beacon_id
              ? personIdToBeaconEmail.get(String(member.beacon_id))
              : undefined;

            // Rename the auth user first: it is the login credential. If that is
            // blocked, leave members.email alone too, so the next run retries both
            // instead of the row silently agreeing with Beacon while sign-in lags.
            let emailMirrorWritable = true;
            if (beaconEmail && beaconEmail !== normalizedEmail) {
              const outcome = await renameAuthUserEmail(supabase, member.email, beaconEmail, member.id);
              if (outcome === 'failed' || outcome === 'conflict') {
                emailMirrorWritable = false;
              }
            }

            const updateDetail = await updateMemberStatus(
              member,
              newStatus,
              supabase,
              emailMirrorWritable ? beaconEmail : undefined
            );
            if (updateDetail) {
              updatedMemberCount++;
              updateDetails.push({
                ...updateDetail,
                beacon_membership_id: membership.id
              });
            }
          }
        } catch (error) {
          console.error(`Error updating member ${member.id}:`, error);
          errorCount++;
        }
      });
      await Promise.all(updatePromises);
    }

    // Process companies in batches
    for (let i = 0; i < allCompanies.length; i += updateBatchSize) {
      const batch = allCompanies.slice(i, i + updateBatchSize);
      const updatePromises = batch.map(async (company) => {
        try {
          let membership: ChangedMembership | undefined;
          
          // Try matching by beacon_membership_id first (most reliable)
          const membershipId = company.beacon_membership_id;
          if (membershipId) {
            membership = membershipIdToMembershipMap.get(membershipId);
          }
          
          // Fallback to matching by organization ID (beacon_id) - now that all companies have beacon_id
          if (!membership && company.beacon_id) {
            const orgId = String(company.beacon_id);
            membership = organizationIdToMembershipMap.get(orgId);
            
            // If still not found, search through all Business Directory memberships
            // This handles edge cases where company wasn't matched in the initial query
            if (!membership) {
              const matchingMemberships = businessDirectoryMemberships.filter(m =>
                m.organizationIds.includes(orgId)
              );
              if (matchingMemberships.length > 0) {
                // Use the membership with the most recent updated_at
                membership = matchingMemberships.reduce((latest, current) => {
                  const latestDate = new Date(latest.updated_at);
                  const currentDate = new Date(current.updated_at);
                  return currentDate > latestDate ? current : latest;
                });
                // Cache it for future lookups
                organizationIdToMembershipMap.set(orgId, membership);
              }
            }
          }
          
          if (membership) {
            const newStatus = membership.status?.[0] || null;
            const updateDetail = await updateCompanyStatus(company, newStatus, supabase);
            if (updateDetail) {
              updatedCompanyCount++;
              updateDetails.push({
                ...updateDetail,
                beacon_membership_id: membership.id
              });
            }
          } else {
            console.warn(`[DEBUG] Could not find matching membership for company "${company.name}" (beacon_membership_id: ${company.beacon_membership_id || 'none'}, beacon_id: ${company.beacon_id || 'none'})`);
          }
        } catch (error) {
          console.error(`Error updating company ${company.id}:`, error);
          errorCount++;
        }
      });
      await Promise.all(updatePromises);
    }

    // Step 7: Reconcile removals.
    // The status pass above only updates members Beacon still references. A member
    // removed in Beacon (person deleted, or dropped from their membership) stops
    // appearing in the payload entirely, so nothing would ever clear their
    // 'Active' status. Absence from the complete membership list is the only
    // signal, and it is only trustworthy when every page was fetched cleanly.
    let removalCount = 0;

    if (!beaconFetchComplete) {
      console.warn('[REMOVAL_SYNC] Beacon membership fetch was incomplete, skipping removal reconciliation');
    } else {
      const personIdsInBeacon = new Set<string>();
      const organizationIdsInBeacon = new Set<string>();
      changedMemberships.forEach(membership => {
        membership.memberIds.forEach(id => personIdsInBeacon.add(id));
        membership.organizationIds.forEach(id => organizationIdsInBeacon.add(id));
      });

      // Fetch every member row that carries a Beacon person ID
      const allMemberRows: Member[] = [];
      const memberPageSize = 1000;
      for (let from = 0; ; from += memberPageSize) {
        const { data: memberRows, error: memberRowsError } = await supabase
          .from('members')
          .select('id, email, firstname, lastname, beacon_membership, beacon_membership_status, beacon_id')
          .not('beacon_id', 'is', null)
          .range(from, from + memberPageSize - 1);

        if (memberRowsError) {
          console.error('[REMOVAL_SYNC] Failed to fetch members:', memberRowsError);
          break;
        }

        allMemberRows.push(...(memberRows || []));
        if (!memberRows || memberRows.length < memberPageSize) {
          break;
        }
      }

      // A member still marked Active whose Beacon person ID appears in no
      // membership record is stale: Beacon no longer knows them as a member.
      const cancellableRows: Member[] = [];
      for (const row of allMemberRows) {
        if ((row.beacon_membership_status || '').trim() !== 'Active') {
          continue;
        }
        if (personIdsInBeacon.has(String(row.beacon_id))) {
          continue;
        }
        if (organizationIdsInBeacon.has(String(row.beacon_id))) {
          console.warn(`[REMOVAL_SYNC] Skipping member ${row.id} (${row.email}): beacon_id ${row.beacon_id} looks like an organization ID, not a person ID`);
          continue;
        }
        cancellableRows.push(row);
      }

      for (let i = 0; i < cancellableRows.length; i += updateBatchSize) {
        const batch = cancellableRows.slice(i, i + updateBatchSize);
        const { error: cancelError } = await supabase
          .from('members')
          .update({ beacon_membership_status: 'Cancelled' })
          .in('id', batch.map(row => row.id));

        if (cancelError) {
          console.error('[REMOVAL_SYNC] Failed to cancel removed members:', cancelError);
          errorCount++;
          continue;
        }

        batch.forEach(row => {
          console.log(`[REMOVAL_SYNC] Member ${row.id} (${row.email}, beacon_id ${row.beacon_id}) no longer appears in any Beacon membership: Active -> Cancelled`);
        });
        removalCount += batch.length;
      }

      console.log(`[REMOVAL_SYNC] Reconciled removals: ${removalCount} stale Active member(s) marked Cancelled`);
    }

    const duration = Date.now() - startTime;
    const updatedCount = updatedMemberCount + updatedCompanyCount;
    const totalChanges = updatedCount + removalCount;

    // Logging
    if (totalChanges === 0) {
      console.log(`=== Function ran successfully: No changes to Supabase required ===`);
      console.log(`Found ${changedMemberships.length} changed membership(s) in Beacon`);
      console.log(`  - ${businessDirectoryMemberships.length} Business Directory memberships`);
      console.log(`  - ${individualGroupMemberships.length} Individual/Group memberships`);
      console.log(`Matched ${allMembers.length} member(s) and ${allCompanies.length} company(ies) in Supabase`);
      console.log(`All statuses are up to date. Duration: ${duration}ms`);
    } else {
      console.log(`=== Function ran successfully: Made ${totalChanges} change(s) to Supabase ===`);
      console.log(`Found ${changedMemberships.length} changed membership(s) in Beacon`);
      console.log(`  - ${businessDirectoryMemberships.length} Business Directory memberships`);
      console.log(`  - ${individualGroupMemberships.length} Individual/Group memberships`);
      console.log(`Matched ${allMembers.length} member(s) and ${allCompanies.length} company(ies) in Supabase`);
      console.log(`Updated ${updatedMemberCount} member(s) and ${updatedCompanyCount} company(ies)`);
      console.log(`Reconciled ${removalCount} removal(s): member(s) no longer in Beacon marked Cancelled`);
      console.log(`Duration: ${duration}ms`);
      
      // Log all updates in a structured format
      console.log(`=== All Status Updates (${updateDetails.length} total) ===`);
      updateDetails.forEach((update, index) => {
        console.log(`[UPDATE ${index + 1}/${updateDetails.length}] ${JSON.stringify(update)}`);
      });
    }

    const summary = {
      message: 'Sync completed',
      changedMemberships: {
        total: changedMemberships.length,
        businessDirectory: businessDirectoryMemberships.length,
        individualGroup: individualGroupMemberships.length,
      },
      matched: {
        members: allMembers.length,
        companies: allCompanies.length,
        total: allMembers.length + allCompanies.length,
      },
      updated: {
        members: updatedMemberCount,
        companies: updatedCompanyCount,
        removals: removalCount,
        total: totalChanges,
      },
      errors: errorCount,
      durationMs: duration,
    };

    console.log(`Sync summary: ${JSON.stringify(summary, null, 2)}`);

    if (totalChanges > 0) {
      await purgeCachedPages(totalChanges);
    }

    console.log('=== Beacon sync completed ===');

    return {
      statusCode: 200,
      body: JSON.stringify(summary),
    };
  } catch (error) {
    console.error('=== Unexpected error during sync ===');
    console.error('Error details:', error);
    console.error('Stack:', error instanceof Error ? error.stack : 'No stack trace');
    return {
      statusCode: 500,
      body: JSON.stringify({ 
        error: 'Unexpected error', 
        details: error instanceof Error ? error.message : String(error) 
      }),
    };
  }
}

// Export the scheduled function handler
// Runs daily at midnight UTC
export const handler = schedule('@daily', async (event, context) => {
  console.log('=== Netlify scheduled function triggered ===');
  console.log('Event:', JSON.stringify(event, null, 2));
  
  try {
    const result = await syncBeaconStatuses(event, context);
    
    console.log('=== Handler completed successfully ===');
    console.log(`Status: ${result.statusCode}`);
    
    // schedule() wrapper handles both formats - return HandlerResponse
    // For manual HTTP invocations, Netlify will show a warning but still return the body
    return {
      statusCode: result.statusCode,
      body: result.body,
    };
  } catch (error) {
    console.error('=== Handler error ===');
    console.error('Error:', error);
    console.error('Stack:', error instanceof Error ? error.stack : 'No stack trace');
    
    const errorBody = JSON.stringify({
      error: 'Function execution failed',
      details: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    
    return {
      statusCode: 500,
      body: errorBody,
    };
  }
});

