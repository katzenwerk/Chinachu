const cardDate = new Intl.DateTimeFormat('ja-JP', { month: '2-digit', day: '2-digit' });
const rowDate = new Intl.DateTimeFormat('ja-JP', { month: '2-digit', day: '2-digit', weekday: 'short' });
const clock = new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function validDate(value) {
  return typeof value === 'number' && value > 0 && Number.isFinite(new Date(value).getTime());
}

export function formatRecordedCardDateTime(start, end, { withEnd = true } = {}) {
  const first = Number(start);
  const last = Number(end);
  if (!validDate(first) || (withEnd && !validDate(last))) return withEnd ? '放送日時未取得' : '日時未取得';
  const dateTime = `${cardDate.format(first)} ${clock.format(first)}`;
  return withEnd ? `${dateTime}–${clock.format(last)}` : dateTime;
}

export function formatRecordedListDateTime(start, end, { withEnd = true } = {}) {
  const dateText = validDate(start) ? rowDate.format(start).replace(/\s/g, '') : '日付未取得';
  const timeText = validDate(start) ? clock.format(start) : '未取得';
  return { dateText, timeText: withEnd ? `${timeText}–${validDate(end) ? clock.format(end) : '未取得'}` : timeText };
}

export function formatRecordedCardDuration(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return null;
  const wholeSeconds = Math.floor(value);
  const hours = Math.floor(wholeSeconds / 3600);
  const minutes = Math.floor((wholeSeconds % 3600) / 60);
  const rest = wholeSeconds % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
    : `${minutes}:${String(rest).padStart(2, '0')}`;
}

export function formatRecordedListDuration(seconds, label = '実録画') {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${label} ${minutes}分`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${label} ${hours}時間` : `${label} ${hours}時間${rest}分`;
}

export function recordedChannelLogoUrl(channel) {
  const id = channel?.id;
  return typeof id === 'string' && id.trim() && channel.hasLogoData === true
    ? `/api/channel/${encodeURIComponent(id)}/logo.png` : null;
}
