import React, { useEffect, useId, useRef, useState } from 'react';
import { translator } from './locales.mjs';
import { createProvisionRequest, validationText } from './validation.mjs';
import { errorCode, PROVISION_CANCELLED, startProvision } from './provision.mjs';

const h = React.createElement;

const styles = `
.ecpan-connect,.ecpan-connect *{box-sizing:border-box}
.ecpan-connect{display:grid;gap:14px;width:100%;max-width:680px;min-width:0;color:var(--dsw-alias-label-primary);font:inherit}
.ecpan-connect__intro{display:grid;gap:7px;min-width:0}
.ecpan-connect__title{margin:0;font-size:16px;line-height:1.4;font-weight:650}
.ecpan-connect__copy{margin:0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:1.55;overflow-wrap:anywhere}
.ecpan-connect__privacy{padding:9px 11px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;font-size:12px;line-height:1.5}
.ecpan-connect__status{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-1);font-size:12px;line-height:1.5}
.ecpan-connect__status-label{font-weight:650;flex:0 0 auto}
.ecpan-connect__status-value{min-width:0;flex:1 1 220px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.ecpan-connect__form{display:grid;gap:12px;min-width:0}
.ecpan-connect__field{display:grid;gap:6px;min-width:0}
.ecpan-connect__label{font-size:13px;font-weight:600}
.ecpan-connect__input{width:100%;min-width:0;margin:0;padding:8px 10px;border:1px solid var(--dsw-alias-border-l3);border-radius:7px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:1.45}
.ecpan-connect__input:focus{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.ecpan-connect__input:disabled{opacity:.58}
textarea.ecpan-connect__input{min-height:82px;resize:vertical}
.ecpan-connect__hint{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.5}
.ecpan-connect__actions{display:flex;gap:8px;flex-wrap:wrap;min-width:0}
.ecpan-connect__button{min-height:34px;padding:7px 13px;border:1px solid var(--dsw-alias-border-l3);border-radius:7px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;font-weight:600;cursor:pointer}
.ecpan-connect__button--primary{border-color:var(--dsw-alias-border-l4)}
.ecpan-connect__button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.ecpan-connect__button:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.ecpan-connect__button:disabled{opacity:.5;cursor:not-allowed}
.ecpan-connect__message{margin:0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5;overflow-wrap:anywhere}
.ecpan-connect__message--error{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.ecpan-connect__message--success{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}
.ecpan-connect__message-title{display:block;font-weight:650;margin-bottom:4px}
.ecpan-connect__notice{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
@media(max-width:380px){.ecpan-connect__actions{display:grid;grid-template-columns:minmax(0,1fr)}.ecpan-connect__button{width:100%}.ecpan-connect__status{display:grid;gap:4px}.ecpan-connect__status-value{flex-basis:auto}}
@media(prefers-reduced-motion:reduce){.ecpan-connect *{scroll-behavior:auto!important}}
`;

function failureKey(error) {
  switch (errorCode(error)) {
    case 'imConnector/unavailable': return 'errorUnavailable';
    case 'imConnector/configuration': return 'errorConfiguration';
    case 'imConnector/provision-failed': return 'errorProvision';
    default: return 'errorGeneric';
  }
}

export function EcpanConnectPanel({ t: suppliedT, locale, remote, openBots }) {
  const fallbackT = translator(locale);
  const t = typeof suppliedT === 'function' ? suppliedT : fallbackT;
  const labelId = useId();
  const chatsId = useId();
  const labelHintId = `${labelId}-error`;
  const chatsHintId = `${chatsId}-hint`;
  const chatsErrorId = `${chatsId}-error`;
  const [label, setLabel] = useState('');
  const [chatInput, setChatInput] = useState('');
  const [phase, setPhase] = useState('idle');
  const [validation, setValidation] = useState(null);
  const [failure, setFailure] = useState(null);
  const [notice, setNotice] = useState(null);
  const runRef = useRef(null);
  const mountedRef = useRef(true);
  const busy = phase === 'creating' || phase === 'cancelling';
  const cancelling = phase === 'cancelling';
  const conflict = phase === 'conflict';
  const locked = busy || phase === 'success' || conflict;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const run = runRef.current;
      runRef.current = null;
      if (run) void run.cancel();
    };
  }, []);

  const cancel = () => {
    const run = runRef.current;
    if (!run) return;
    void run.cancel();
    setNotice(null);
    setPhase('cancelling');
  };

  const submit = async event => {
    event?.preventDefault?.();
    if (runRef.current || locked) return;
    let request;
    try {
      request = createProvisionRequest(label, chatInput);
    } catch (error) {
      setValidation(error);
      setFailure(null);
      setNotice(null);
      setPhase('idle');
      return;
    }
    setValidation(null);
    setFailure(null);
    setNotice(null);
    setPhase('creating');
    let started;
    try {
      started = startProvision(remote, request, {
        onNotice(frame) {
          if (runRef.current === started) setNotice(frame);
        },
      });
    } catch (error) {
      if (mountedRef.current) {
        setFailure(error);
        setPhase(errorCode(error) === 'imConnector/conflict' ? 'conflict' : 'error');
      }
      return;
    }
    runRef.current = started;
    try {
      await started.done;
      if (runRef.current !== started) return;
      runRef.current = null;
      setNotice(null);
      setPhase('success');
    } catch (error) {
      if (runRef.current !== started) return;
      runRef.current = null;
      setNotice(null);
      if (errorCode(error) === PROVISION_CANCELLED) {
        setPhase('cancelled');
      } else {
        setFailure(error);
        setPhase(errorCode(error) === 'imConnector/conflict' ? 'conflict' : 'error');
      }
    }
  };

  const statusKey = phase === 'creating' ? 'statusCreating'
    : cancelling ? 'statusCancelling'
      : phase === 'success' ? 'createdDisabled'
        : phase === 'cancelled' ? 'statusCancelled'
          : conflict ? 'statusConflict' : 'statusIdle';
  const validationMessage = validationText(validation, t);
  const labelError = validation?.field === 'label' ? validationMessage : undefined;
  const chatsError = validation?.field === 'chats' ? validationMessage : undefined;
  const genericFailure = phase === 'error' ? failure : null;

  return h('section', { className: 'ecpan-connect', 'aria-labelledby': `${labelId}-title` },
    h('style', null, styles),
    h('div', { className: 'ecpan-connect__intro' },
      h('h4', { className: 'ecpan-connect__title', id: `${labelId}-title` }, t('title')),
      h('p', { className: 'ecpan-connect__copy' }, t('description')),
      h('p', { className: 'ecpan-connect__copy ecpan-connect__privacy' }, t('privacy')),
    ),
    h('div', { className: 'ecpan-connect__status', 'data-testid': 'connection-status' },
      h('span', { className: 'ecpan-connect__status-label' }, t('statusLabel')),
      h('span', { className: 'ecpan-connect__status-value', role: 'status', 'aria-live': 'polite' }, t(statusKey)),
    ),
    phase === 'success' ? h('p', {
      className: 'ecpan-connect__message ecpan-connect__message--success',
      'data-testid': 'provision-success', role: 'status',
    }, t('createdDisabled')) : null,
    conflict ? h('div', {
      className: 'ecpan-connect__message ecpan-connect__message--error',
      'data-testid': 'provision-conflict', role: 'alert',
    },
    h('span', { className: 'ecpan-connect__message-title' }, t('conflictTitle')),
    t('conflictDetail')) : null,
    genericFailure ? h('p', {
      className: 'ecpan-connect__message ecpan-connect__message--error',
      'data-testid': 'provision-error', role: 'alert',
    }, t(failureKey(genericFailure))) : null,
    notice && busy ? h('p', { className: 'ecpan-connect__notice', 'data-testid': 'provision-notice', role: 'status' },
      h('strong', null, `${t('notice')}: `), notice.message) : null,
    h('form', { className: 'ecpan-connect__form', onSubmit: submit, noValidate: true },
      h('div', { className: 'ecpan-connect__field' },
        h('label', { className: 'ecpan-connect__label', htmlFor: labelId }, t('label')),
        h('input', {
          id: labelId, className: 'ecpan-connect__input', 'data-testid': 'label-input',
          value: label, disabled: locked, onChange: event => setLabel(event.target.value),
          placeholder: t('labelPlaceholder'), autoComplete: 'off',
          'aria-invalid': labelError ? true : undefined, 'aria-describedby': labelError ? labelHintId : undefined,
        }),
        labelError ? h('p', { id: labelHintId, className: 'ecpan-connect__message ecpan-connect__message--error', role: 'alert' }, labelError) : null,
      ),
      h('div', { className: 'ecpan-connect__field' },
        h('label', { className: 'ecpan-connect__label', htmlFor: chatsId }, t('chats')),
        h('textarea', {
          id: chatsId, className: 'ecpan-connect__input', 'data-testid': 'chats-input',
          value: chatInput, disabled: locked, onChange: event => setChatInput(event.target.value),
          placeholder: t('chatsPlaceholder'), autoComplete: 'off', spellCheck: false,
          'aria-invalid': chatsError ? true : undefined,
          'aria-describedby': `${chatsHintId}${chatsError ? ` ${chatsErrorId}` : ''}`,
        }),
        h('p', { id: chatsHintId, className: 'ecpan-connect__hint' }, t('chatsHint')),
        chatsError ? h('p', { id: chatsErrorId, className: 'ecpan-connect__message ecpan-connect__message--error', role: 'alert' }, chatsError) : null,
      ),
      h('div', { className: 'ecpan-connect__actions' },
        h('button', {
          type: 'submit', className: 'ecpan-connect__button ecpan-connect__button--primary',
          'data-testid': 'create-bot', disabled: locked,
        }, cancelling ? t('cancelling') : busy ? t('creating') : t('create')),
        phase === 'creating' ? h('button', {
          type: 'button', className: 'ecpan-connect__button', 'data-testid': 'cancel-provision', onClick: cancel,
        }, t('cancel')) : null,
        h('button', {
          type: 'button', className: 'ecpan-connect__button', 'data-testid': 'open-bots', onClick: () => openBots(),
        }, t('openBots')),
      ),
    ),
  );
}
