import { EcpanConnectPanel } from './panel.mjs';
import { en, NS, zh } from './locales.mjs';

export const inject = ['remote.imConnector', 'slots', 'locale', 'layout'];
export const BUNDLE = '@tigaly/dsh-im-connector-ecpan';

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'ecpan-connector-ui: dictionaries');
  ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
    name: 'plugins.bundle.config',
    key: BUNDLE,
    locale: NS,
    inject: () => ({
      remote: ctx.remote.imConnector,
      openBots: () => { ctx.layout.selectPanel('im-bots'); },
    }),
  }, EcpanConnectPanel));
}

export { EcpanConnectPanel } from './panel.mjs';
export { createProvisionRequest, parseChatIds } from './validation.mjs';
export { startProvision } from './provision.mjs';
