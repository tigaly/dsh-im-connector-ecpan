import { ImConnector, ImConnectorError } from '@deepseek-ai/dsh-im-connector';

// Keep this rule identical to src/client/validation.mjs. Host-side validation is
// required because Remote and the generic Add bot surface do not use the Client.
const CHAT_ID_PATTERN = /^[ug](?=[A-Za-z0-9_-]{1,127}$)[A-Za-z0-9_-]*[A-Za-z0-9]$/;

function invalidChats(message) {
  return new ImConnectorError('configuration', `Invalid Ecpan IM connector access.chats: ${message}`);
}

function secureEcpanAccess(access) {
  if (typeof access !== 'object' || access === null) {
    throw invalidChats('a non-empty array is required.');
  }
  const values = access.chats;
  if (!Array.isArray(values)) {
    throw invalidChats('a non-empty array is required.');
  }
  if (values.length === 0) {
    throw invalidChats('an empty allowlist would admit every chat.');
  }
  const chats = Array.from(values, value => {
    if (typeof value !== 'string') throw invalidChats('every chat ID must be a string.');
    const chat = value.trim();
    if (!CHAT_ID_PATTERN.test(chat)) throw invalidChats('chat IDs must use the Client u/g format.');
    return chat;
  });
  return {
    ...access,
    chats: [...new Set(chats)],
    users: [],
  };
}

/**
 * Official connector with mandatory Host-side safeguards for local Ecpan bots.
 * Other platforms retain the official create, provision and update behavior unchanged.
 */
export class SafeImConnector extends ImConnector {
  async create(input) {
    if (input.platform !== 'ecpan') return super.create(input);
    const secured = {
      ...input,
      enabled: false,
      access: secureEcpanAccess(input.access),
    };
    delete secured.owner;
    return super.create(secured);
  }

  async provision(request) {
    if (request.platform !== 'ecpan') return super.provision(request);
    return super.provision({
      ...request,
      enabled: false,
      admitOwner: false,
      access: secureEcpanAccess(request.access),
    });
  }

  /**
   * The official update only schema-checks access, so an empty `chats` list
   * would silently turn an Ecpan bot into "admit every chat" — the one-click
   * "anyone" option of the Bots page. Re-apply the same Host-side safeguard as
   * create/provision, and fail closed when the stored record itself is unsafe.
   */
  async update(id, patch) {
    const existing = this.get(id);
    if (existing === undefined || existing.platform !== 'ecpan') return super.update(id, patch);
    if (patch.access === undefined) {
      // Validate only: a label or enabled toggle must not rewrite a safe record.
      secureEcpanAccess(existing.access);
      return super.update(id, patch);
    }
    return super.update(id, { ...patch, access: secureEcpanAccess(patch.access) });
  }
}

export default SafeImConnector;
