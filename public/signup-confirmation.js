export function confirmsSignup(receipt, channel) {
  if (receipt?.ok !== true || receipt.channel !== channel) return false;
  if (channel === 'line') return typeof receipt.code === 'string' && /^\d{6}$/.test(receipt.code);
  return [receipt.id, receipt.unsubToken].every(value => typeof value === 'string' && value.trim().length > 0);
}
