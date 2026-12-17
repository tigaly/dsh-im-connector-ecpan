export const PROVISION_CANCELLED = 'ecpan-provision-cancelled';
export const PROVISION_ENDED = 'ecpan-provision-ended';

export class ProvisionCancelledError extends Error {
  constructor() {
    super('Cloud Space provisioning was cancelled.');
    this.name = 'ProvisionCancelledError';
    this.code = PROVISION_CANCELLED;
  }
}

export function startProvision(remote, request, { onNotice = () => {} } = {}) {
  if (!remote || typeof remote.provision !== 'function') {
    throw new TypeError('remote.imConnector.provision is required.');
  }
  const controller = new AbortController();
  const handle = remote.provision(request, controller.signal);
  if (!handle || typeof handle[Symbol.asyncIterator] !== 'function') {
    throw new TypeError('remote.imConnector.provision must return an async stream.');
  }
  let settled = false;

  const consume = async () => {
    try {
      for await (const frame of handle) {
        if (frame?.kind === 'notice') {
          onNotice(frame);
        } else if (frame?.kind === 'created' && frame.bot) {
          return frame.bot;
        } else {
          throw new Error('The provisioning stream returned an unknown frame.');
        }
      }
    } catch (error) {
      if (controller.signal.aborted && !errorCode(error)) throw new ProvisionCancelledError();
      throw error;
    }
    if (controller.signal.aborted) {
      throw new ProvisionCancelledError();
    }
    throw Object.assign(new Error('The provisioning stream ended without creating a bot.'), {
      code: PROVISION_ENDED,
    });
  };

  const done = (async () => {
    try {
      return await consume();
    } finally {
      settled = true;
    }
  })();

  return {
    done,
    cancel() {
      if (settled || controller.signal.aborted) return Promise.resolve();
      controller.abort(new ProvisionCancelledError());
      try {
        return Promise.resolve(handle.dispose?.()).catch(() => {});
      } catch {
        return Promise.resolve();
      }
    },
  };
}

export function errorCode(error) {
  return typeof error?.code === 'string' ? error.code : undefined;
}
