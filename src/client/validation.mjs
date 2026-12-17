const CHAT_ID_PATTERN = /^[ug](?=[A-Za-z0-9_-]{1,127}$)[A-Za-z0-9_-]*[A-Za-z0-9]$/;

export class InputValidationError extends Error {
  constructor(code, field, invalidIds = []) {
    super(code);
    this.name = 'InputValidationError';
    this.code = code;
    this.field = field;
    this.invalidIds = Object.freeze([...invalidIds]);
  }
}

export function parseChatIds(input) {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new InputValidationError('chats-required', 'chats');
  }
  const parts = input.split(/\r\n|[\r\n,]/u);
  if (parts.some(part => part.trim() === '')) {
    throw new InputValidationError('chats-empty-item', 'chats');
  }
  const ids = parts.map(part => part.trim());
  const invalid = ids.filter(id => !CHAT_ID_PATTERN.test(id));
  if (invalid.length > 0) {
    throw new InputValidationError('chats-invalid', 'chats', [...new Set(invalid)]);
  }
  return [...new Set(ids)];
}

export function createProvisionRequest(label, chatInput) {
  if (typeof label !== 'string' || label.trim() === '') {
    throw new InputValidationError('label-required', 'label');
  }
  const chats = parseChatIds(chatInput);
  return {
    platform: 'ecpan',
    label: label.trim(),
    enabled: false,
    access: {
      chats,
      users: [],
      writable: true,
    },
    admitOwner: false,
  };
}

export function validationText(error, t) {
  if (!(error instanceof InputValidationError)) return undefined;
  switch (error.code) {
    case 'label-required': return t('validationLabel');
    case 'chats-required': return t('validationChatsRequired');
    case 'chats-empty-item': return t('validationChatEmpty');
    case 'chats-invalid': return t('validationChatInvalid', { ids: error.invalidIds.join(', ') });
    default: return t('errorGeneric');
  }
}
