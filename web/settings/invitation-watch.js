// @ts-check
// Only the opaque request ID survives a reload. Recover the identity, never the link.
/** @param {string} key @param {string} [value] */
function storedRequest(key, value) {
  try {
    if (value === undefined) return sessionStorage.getItem(key) || '';
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
  } catch {
    // Keep the request in memory where storage is disabled.
  }
  return '';
}

/**
 * @typedef {{ principal_id: string, status: 'invited'|'pending'|'approved'|'rejected'|'expired' }} Receipt
 * @param {{ api: import('../shared/api-client.js').Api, onStatus: (receipt: Receipt, pending: boolean) => void, onFailure: (error: any) => void }} options
 */
export function invitationWatch({ api, onStatus, onFailure }) {
  let key = '',
    request = '',
    timer = 0,
    interval = 1500,
    generation = 0,
    checking = false;

  function stop() {
    generation++;
    clearTimeout(timer);
    interval = 1500;
    checking = false;
    request = '';
  }
  /** @param {string} value */
  function remember(value) {
    stop();
    request = value;
    storedRequest(key, value);
  }
  /** @param {string} owner */
  function start(owner) {
    stop();
    key = 'openrelay-invitation:' + owner;
  }
  function resume() {
    request = storedRequest(key);
  }
  function schedule() {
    clearTimeout(timer);
    if (!request || document.hidden || !navigator.onLine) return;
    timer = window.setTimeout(check, interval);
    interval = Math.min(15000, Math.round(interval * 1.6));
  }
  async function check() {
    if (!request || checking || document.hidden || !navigator.onLine) return;
    clearTimeout(timer);
    const current = generation;
    checking = true;
    try {
      const receipt = await api('/pairings/status/' + encodeURIComponent(request));
      if (generation !== current) return;
      const pending = ['invited', 'pending'].includes(receipt.status);
      if (!pending) remember('');
      onStatus(receipt, pending);
    } catch (error) {
      if (generation !== current) return;
      onFailure(error);
    } finally {
      if (generation === current) {
        checking = false;
        schedule();
      }
    }
  }
  return { start, resume, remember, check, schedule, stop, active: () => Boolean(request) };
}
