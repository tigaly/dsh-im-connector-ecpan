/**
 * Turning "who may talk to the bot" into names and phone numbers.
 *
 * Users know their colleagues by name, not by `fromUserId`. The client cannot
 * search the directory by name, but it can list recent conversations and it can
 * resolve a uid to a full profile (which includes name and mobile). So the
 * settings page offers people harvested from recent chats instead of asking for
 * a 17-digit id.
 */

const MAX_CONTACTS = 60;

function maskMobile(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length < 7) return null;
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`;
}

/** Build a label like `张三（138****0000）`, falling back to whatever we have. */
export function describeContact(contact) {
  const name = typeof contact?.name === 'string' && contact.name.trim() ? contact.name.trim() : null;
  const mobile = maskMobile(contact?.mobile);
  if (name && mobile) return `${name}（${mobile}）`;
  if (name) return name;
  if (mobile) return mobile;
  return contact?.userId ?? '未知联系人';
}

/**
 * List people the bot has chatted with, enriched from the directory.
 *
 * Only one-to-one conversations are listed: a group id is not a sender id, so
 * choosing a group here would produce an allowlist entry that never matches.
 */
export async function listEcpanContacts({
  connect,
  logger = console,
  limit = MAX_CONTACTS,
  lookupLimit = MAX_CONTACTS,
} = {}) {
  if (typeof connect !== 'function') throw new TypeError('listEcpanContacts requires a connect function');
  const channel = await connect();
  try {
    const sessions = await channel.getSessionList();
    const direct = (Array.isArray(sessions) ? sessions : [])
      .filter((session) => typeof session?.chatId === 'string' && session.chatId.startsWith('u'))
      .slice(0, limit);

    const contacts = [];
    let lookups = 0;
    for (const session of direct) {
      const userId = session.chatId.slice(1);
      let profile = null;
      if (lookups < lookupLimit) {
        lookups += 1;
        profile = await channel.userInfo(userId).catch((error) => {
          logger?.warn?.('[dsh-ecpan] contact lookup failed:', userId, error?.message ?? error);
          return null;
        });
      }
      contacts.push({
        userId,
        name: profile?.name ?? null,
        mobile: profile?.mobile ?? null,
        chatName: typeof session.chatName === 'string' ? session.chatName : null,
        label: describeContact({
          userId,
          name: profile?.name ?? session.chatName ?? null,
          mobile: profile?.mobile ?? null,
        }),
      });
    }
    // Named contacts first, then by label, so the list is easy to scan.
    contacts.sort((left, right) => {
      if (Boolean(left.name) !== Boolean(right.name)) return left.name ? -1 : 1;
      return String(left.label).localeCompare(String(right.label), 'zh-Hans-CN');
    });
    return contacts;
  } finally {
    await channel.close().catch(() => undefined);
  }
}

/**
 * Normalise one directory hit.
 *
 * `label` is the compact identity used on a chip; `deptName` stays separate so
 * the suggestion row can put it on its own line instead of truncating both.
 */
export function describeSearchHit(user) {
  const name = typeof user?.name === 'string' && user.name.trim() ? user.name.trim() : null;
  const mobile = maskMobile(user?.mobile);
  const dept = typeof user?.deptAllPath === 'string' && user.deptAllPath.trim()
    ? user.deptAllPath.trim()
    : (typeof user?.deptName === 'string' && user.deptName.trim() ? user.deptName.trim() : null);
  const label = name && mobile ? `${name}（${mobile}）` : (name ?? mobile ?? String(user?.uid ?? '未知'));
  return {
    userId: typeof user?.uid === 'string' ? user.uid : String(user?.uid ?? ''),
    name,
    mobile: user?.mobile ?? null,
    deptName: dept,
    label: dept ? `${label} · ${dept}` : label,
    base: label,
  };
}

/**
 * Resolve saved allowlist ids to display names.
 *
 * Saved users are plain ids, so without this the chips would show a 17-digit
 * number after a reload. Unknown ids simply stay unresolved.
 */
export async function resolveEcpanContacts({ connect, ids, logger = console } = {}) {
  if (typeof connect !== 'function') throw new TypeError('resolveEcpanContacts requires a connect function');
  const wanted = Array.isArray(ids) ? ids.map((id) => String(id ?? '').trim()).filter(Boolean).slice(0, 60) : [];
  if (wanted.length === 0) return [];
  const channel = await connect();
  try {
    const resolved = [];
    for (const id of wanted) {
      const profile = await channel.userInfo(id).catch((error) => {
        logger?.warn?.('[dsh-ecpan] resolve failed:', id, error?.message ?? error);
        return null;
      });
      if (!profile) continue;
      const hit = describeSearchHit({
        uid: profile.uid ?? id, name: profile.name ?? null, mobile: profile.mobile ?? null, deptName: null,
      });
      resolved.push({ ...hit, userId: id });
    }
    return resolved;
  } finally {
    await channel.close().catch(() => undefined);
  }
}

/** Normalise one group hit. The id is the bare groupId used by the allowlist. */
export function describeGroupHit(group) {
  const groupId = group?.groupId != null ? String(group.groupId) : '';
  const name = typeof group?.name === 'string' && group.name.trim() ? group.name.trim() : null;
  const count = Number.isSafeInteger(Number(group?.memberCount)) ? Number(group.memberCount) : null;
  return {
    userId: groupId,
    kind: 'group',
    name,
    memberCount: count,
    label: name ?? groupId,
    base: name ?? groupId,
    deptName: count === null ? null : `${count} 人`,
  };
}

/** Search groups by name. */
export async function searchEcpanGroups({ connect, keyword, logger = console, limit = 20 } = {}) {
  if (typeof connect !== 'function') throw new TypeError('searchEcpanGroups requires a connect function');
  const value = String(keyword ?? '').trim();
  if (!value) return [];
  const channel = await connect();
  try {
    const result = await channel.searchGroups(value);
    const hits = (Array.isArray(result?.groups) ? result.groups : [])
      .map(describeGroupHit)
      .filter((entry) => entry.userId);
    if (result?.hasMore && hits.length > 0) {
      logger?.warn?.('[dsh-ecpan] group search is truncated; refine the keyword');
    }
    return hits.slice(0, limit);
  } finally {
    await channel.close().catch(() => undefined);
  }
}

/** Resolve saved group ids to names. */
export async function resolveEcpanGroups({ connect, ids, logger = console } = {}) {
  if (typeof connect !== 'function') throw new TypeError('resolveEcpanGroups requires a connect function');
  const wanted = Array.isArray(ids) ? ids.map((id) => String(id ?? '').trim()).filter(Boolean).slice(0, 60) : [];
  if (wanted.length === 0) return [];
  const channel = await connect();
  try {
    const resolved = [];
    for (const id of wanted) {
      const info = await channel.groupInfo(id).catch((error) => {
        logger?.warn?.('[dsh-ecpan] group resolve failed:', id, error?.message ?? error);
        return null;
      });
      if (!info) continue;
      resolved.push({ userId: id, kind: 'group', name: info.name, label: info.name, base: info.name });
    }
    return resolved;
  } finally {
    await channel.close().catch(() => undefined);
  }
}

/**
 * Search the directory by keyword.
 *
 * This is what lets people type a name or a mobile number instead of a uid.
 */
export async function searchEcpanContactsDetailed({ connect, keyword, logger = console } = {}) {
  if (typeof connect !== 'function') throw new TypeError('searchEcpanContactsDetailed requires a connect function');
  const value = String(keyword ?? '').trim();
  if (!value) return { contacts: [], complete: true, hasMore: false };
  const channel = await connect();
  try {
    if (typeof channel?.searchUsers !== 'function') {
      const error = new Error('capability-unavailable');
      error.code = 'capability-unavailable';
      throw error;
    }
    const result = await channel.searchUsers(value);
    if (!result || typeof result !== 'object' || Array.isArray(result)
      || !Array.isArray(result.users) || typeof result.hasMore !== 'boolean') {
      throw new TypeError('Invalid contact search response');
    }
    const contacts = Array.from(result.users, (user) => {
      const rawId = user?.uid;
      const userId = typeof rawId === 'string'
        ? rawId.trim() : (Number.isSafeInteger(rawId) ? String(rawId) : '');
      if (!userId) throw new TypeError('Contact search response contains an invalid user id');
      return { ...describeSearchHit(user), userId };
    });
    const hasMore = result.hasMore;
    if (hasMore && contacts.length > 0) {
      logger?.warn?.('[dsh-ecpan] directory search is truncated; refine the keyword for more results');
    }
    return { contacts, complete: !hasMore, hasMore };
  } finally {
    await channel.close().catch(() => undefined);
  }
}

/** Legacy array search for the settings UI and other existing callers. */
export async function searchEcpanContacts({ connect, keyword, logger = console, limit = 20 } = {}) {
  if (typeof connect !== 'function') throw new TypeError('searchEcpanContacts requires a connect function');
  const { contacts } = await searchEcpanContactsDetailed({ connect, keyword, logger });
  return contacts.slice(0, limit);
}

export { maskMobile, MAX_CONTACTS };
