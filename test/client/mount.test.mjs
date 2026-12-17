import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, BUNDLE, inject } from '../../src/client/index.mjs';
import { EcpanConnectPanel } from '../../src/client/panel.mjs';

test('client mounts only this bundle config slot and reuses remote.imConnector', () => {
  const remote = { imConnector: { marker: true } };
  const opened = [];
  const registrations = [];
  const effects = [];
  const ctx = {
    remote,
    locale: { register: () => () => {} },
    layout: { selectPanel: id => opened.push(id) },
    effect: (callback, name) => { effects.push({ callback, name }); return callback(); },
    slots: {
      inject(name, callback) { assert.equal(name, 'plugins.bundle.config'); callback(); },
      register(options, component) { registrations.push({ options, component }); },
    },
  };
  apply(ctx);
  assert.deepEqual(inject, ['remote.imConnector', 'slots', 'locale', 'layout']);
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].options.key, BUNDLE);
  assert.equal(registrations[0].component, EcpanConnectPanel);
  const props = registrations[0].options.inject();
  assert.equal(props.remote, remote.imConnector);
  props.openBots();
  assert.deepEqual(opened, ['im-bots']);
  assert.equal(effects.length, 1);
});
