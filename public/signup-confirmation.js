export function confirmsSignup(receipt, channel) {
  if (receipt?.ok !== true || receipt.channel !== channel) return false;
  if (channel === 'line') return typeof receipt.code === 'string' && /^\d{6}$/.test(receipt.code);
  return [receipt.id, receipt.unsubToken].every(value => typeof value === 'string' && value.trim().length > 0);
}

export function lineCodeExpiresAt(receipt, requestedAt) {
  const maxSeconds = 15 * 60;
  const seconds = receipt.expiresInSec === undefined ? maxSeconds : receipt.expiresInSec;
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return requestedAt;
  return requestedAt + Math.min(seconds, maxSeconds) * 1000;
}

export function pushTestOutcome(httpStatus, body) {
  if (httpStatus === 403 || httpStatus === 410) return 'pushTestUnavailable';
  if (httpStatus === 429) return 'limited';
  if (httpStatus === 202 && body?.status === 'accepted') return 'pushAccepted';
  if (httpStatus === 200 && body?.status === 'simulated') return 'pushSimulated';
  return 'pushFailed';
}
