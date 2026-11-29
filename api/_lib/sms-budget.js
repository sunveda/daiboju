// GSM 03.38 default alphabet and extension table. An extension uses two septets.
import { store } from './store.js';

const basic = new Set('@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà');
const extended = new Set('\f^{}\\[~]|€');

export function smsSegments(body, { shortMultipart = false } = {}) {
  const chars = Array.from(body);
  const gsm = chars.every((ch) => basic.has(ch) || extended.has(ch));
  const widths = chars.map((ch) => gsm ? (extended.has(ch) ? 2 : 1) : ch.length);
  if (widths.reduce((total, width) => total + width, 0) <= (gsm ? 160 : 70)) return 1;
  const capacity = (gsm ? 153 : 67) - Number(shortMultipart);
  let segments = 1;
  let used = 0;
  for (const width of widths) {
    // Do not split a two-unit character across the segment boundary.
    if (used + width > capacity) {
      segments++;
      used = 0;
    }
    used += width;
  }
  return segments;
}

// Reserve before dispatch. A timeout can mean the provider accepted the SMS.
export async function reserveSms(body, from, to, drill) {
  const configured = drill ? process.env.SMS_DRILL_DAILY_SEGMENTS : process.env.SMS_LIVE_DAILY_SEGMENTS;
  if (configured === undefined || configured === '') return null;
  const limit = Number(configured);
  if (!/^\d+$/.test(configured) || !Number.isSafeInteger(limit)) return 'sms_budget_invalid';
  const shortMultipart = /^\+18(?:00|33|44|55|66|77|88)\d{7}$/.test(from) && to.startsWith('+1');
  const segments = smsSegments(body, { shortMultipart });
  if (segments > limit) return 'sms_daily_segment_limit';
  const s = store();
  if (s.kind !== 'upstash') return 'sms_budget_unavailable';
  const day = new Date().toISOString().slice(0, 10);
  try {
    const ok = await s.reserveDailySegments('sms:segments:' + (drill ? 'drill:' : 'live:') + day, segments, limit);
    return ok ? null : 'sms_daily_segment_limit';
  } catch {
    return 'sms_budget_unavailable';
  }
}

export function smsBudgetCounts(deliveries) {
  let smsLimited = 0;
  let smsBudgetErrors = 0;
  for (const delivery of deliveries) {
    if (delivery.ch !== 'sms') continue;
    if (delivery.error === 'sms_daily_segment_limit') smsLimited++;
    if (delivery.error === 'sms_budget_invalid' || delivery.error === 'sms_budget_unavailable') smsBudgetErrors++;
  }
  return { smsLimited, smsBudgetErrors };
}
