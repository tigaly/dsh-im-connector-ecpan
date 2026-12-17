export const NS = 'ecpanConnector';

export const en = Object.freeze({
  title: 'Connect this Cloud Space client',
  description: 'Use the Cloud Space desktop client already signed in on this computer. The connector creates one local bot without asking for platform credentials.',
  privacy: 'No UID, Cookie, or secret is shown or collected here. Connection credentials stay in the Host connector.',
  statusLabel: 'Local connection status',
  statusIdle: 'Not created. New bots are always disabled.',
  statusCreating: 'Creating through the local Cloud Space client. The bot will remain disabled.',
  statusCancelling: 'Cancelling. Waiting for the connector’s final result; if a bot was created, it remains disabled.',
  statusCancelled: 'Cancellation requested. Check the Bots page for the result; any bot that was created remains disabled.',
  statusConflict: 'An existing bot was found. Open the Bots page to manage it.',
  createdDisabled: 'Created disabled. Configure an agent on the Bots page and enable it there.',
  label: 'Bot name',
  labelPlaceholder: 'Cloud Space assistant',
  chats: 'Allowed chat IDs',
  chatsPlaceholder: 'u123456, g789012\nu-peer',
  chatsHint: 'Enter at least one private chat ID starting with u or group chat ID starting with g. Separate IDs with commas or new lines. Duplicates are removed; empty or invalid IDs are rejected.',
  create: 'Create disabled bot',
  creating: 'Creating…',
  cancelling: 'Cancelling…',
  cancel: 'Cancel',
  openBots: 'Open Bots page',
  notice: 'Connector update',
  conflictTitle: 'A bot already exists for this local Cloud Space app.',
  conflictDetail: 'Open the Bots page to edit the existing bot. This attempt did not create or enable another bot.',
  errorUnavailable: 'Cloud Space is unavailable. Check that the desktop client is signed in and the connector is enabled, then try again.',
  errorConfiguration: 'The Host rejected the settings. Check the bot name and chat IDs.',
  errorProvision: 'Local provisioning did not finish. Check the signed-in Cloud Space client and try again.',
  errorGeneric: 'The bot could not be created. Try again.',
  validationLabel: 'Enter a bot name.',
  validationChatsRequired: 'Enter at least one chat ID.',
  validationChatEmpty: 'Remove empty entries between commas or new lines.',
  validationChatInvalid: 'Invalid chat IDs: {ids}. Use u or g followed by letters, digits, underscores, or hyphens.',
});

export const zh = Object.freeze({
  title: '接入本机云空间客户端',
  description: '使用这台电脑上已登录的云空间桌面客户端，由官方连接器创建一个本机机器人，无需填写平台凭据。',
  privacy: '此页面不显示、不收集 UID、Cookie 或密钥；连接凭据仅由 Host 连接器持有。',
  statusLabel: '本机接入状态',
  statusIdle: '尚未创建；新机器人始终保持停用。',
  statusCreating: '正在通过本机云空间客户端创建；机器人将保持停用。',
  statusCancelling: '正在取消，等待连接器最终结果；若已创建，机器人仍保持停用。',
  statusCancelled: '已请求取消；请在 Bots 页确认结果，任何已创建 bot 均保持停用。',
  statusConflict: '已存在机器人，请在 Bots 页管理；本次未创建新机器人。',
  createdDisabled: '已创建为停用，请在 Bots 页配置 Agent 并启用',
  label: '机器人名称',
  labelPlaceholder: '云空间助手',
  chats: '允许接入的会话 ID',
  chatsPlaceholder: 'u123456, g789012\nu-peer',
  chatsHint: '至少填写一个 u 开头的私聊 ID 或 g 开头的群聊 ID，可用逗号或换行分隔。重复项自动去重，空项和非法 ID 会被拒绝。',
  create: '创建停用机器人',
  creating: '正在创建…',
  cancelling: '正在取消…',
  cancel: '取消',
  openBots: '打开 Bots 页',
  notice: '连接器进度',
  conflictTitle: '此本机云空间应用已有机器人。',
  conflictDetail: '请在 Bots 页编辑现有机器人。本次操作没有创建或启用另一个机器人。',
  errorUnavailable: '云空间平台不可用。请确认桌面客户端已登录、连接器已启用后重试。',
  errorConfiguration: 'Host 未接受创建参数，请检查机器人名称和会话 ID。',
  errorProvision: '本机接入未完成。请检查已登录的云空间客户端后重试。',
  errorGeneric: '机器人创建失败，请重试。',
  validationLabel: '请输入机器人名称。',
  validationChatsRequired: '请至少输入一个会话 ID。',
  validationChatEmpty: '请删除逗号或换行之间的空项。',
  validationChatInvalid: '会话 ID 非法：{ids}。请以 u 或 g 开头，后接字母、数字、下划线或连字符。',
});

export function translator(locale = 'en') {
  const dictionary = locale.toLowerCase().startsWith('zh') ? zh : en;
  return (key, variables = {}) => {
    const template = dictionary[key] ?? en[key] ?? key;
    return template.replace(/\{([A-Za-z]+)\}/g, (match, name) => (
      Object.hasOwn(variables, name) ? String(variables[name]) : match
    ));
  };
}
