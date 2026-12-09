const cooldownMs = 60 * 60 * 1000;
const chatPattern = /^(?:-?[1-9]\d{0,19}|@[A-Za-z0-9_]{5,32})$/;
const tokenPattern = /^\d{1,20}:[A-Za-z0-9_-]{1,128}$/;

export const emptyTelegram = () => ({ enabled: false, chatId: '', token: '' });

export function telegramFromForm(form, previous) {
  const enabled = form.get('enabled') === 'on';
  const chatId = (form.get('chatId') || '').trim();
  const token = (form.get('token') || '').trim() || previous.token;
  if (chatId && !chatPattern.test(chatId)) throw new Error('TELEGRAM_INVALID_CHAT_ID');
  if (token && !tokenPattern.test(token)) throw new Error('TELEGRAM_INVALID_TOKEN');
  if (enabled && (!chatId || !token)) throw new Error('TELEGRAM_CREDENTIALS_REQUIRED');
  return { enabled, chatId, token };
}

export async function sendTelegramMessage({ chatId, token }, message, { fetchImpl = fetch } = {}) {
  if (!chatId || !token) throw new Error('TELEGRAM_CREDENTIALS_REQUIRED');
  if (!chatPattern.test(chatId)) throw new Error('TELEGRAM_INVALID_CHAT_ID');
  if (!tokenPattern.test(token)) throw new Error('TELEGRAM_INVALID_TOKEN');

  let response, result;
  try {
    response = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: message, link_preview_options: { is_disabled: true } }),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (response.ok) result = await response.json();
    else await response.body?.cancel();
  } catch {
    // A network error may include the credential-bearing request URL.
    throw new Error('TELEGRAM_NETWORK_ERROR');
  }
  if (!response.ok) throw new Error(`TELEGRAM_HTTP_${response.status}`);
  if (result?.ok !== true) throw new Error('TELEGRAM_REJECTED');
}

export function createTelegramNotifier({ send = sendTelegramMessage, now = Date.now } = {}) {
  const pending = new Map();
  const sent = new Map();
  let lastError = null;

  return {
    record({ stage, id, code }) {
      const key = `${stage}:${id || ''}:${code}`;
      const sentAt = sent.get(key);
      if (sentAt !== undefined && now() - sentAt < cooldownMs) return;
      const link = /^\d{1,24}$/.test(id) ? `\nhttps://x.com/i/status/${id}` : '';
      const item = stage === 'bookmarks'
        ? `书签列表读取失败：${code.slice(0, 80)}`
        : `内容读取或转存失败：${code.slice(0, 80)}${link}`;
      pending.set(key, item);
    },
    get hasPending() { return pending.size > 0; },
    get lastError() { return lastError; },
    async flush(config) {
      if (!config.enabled || !pending.size) return;
      const entries = [...pending].slice(0, 15);
      try {
        await send(config, ['X 书签同步异常', ...entries.map(([, item]) => item)].join('\n\n'));
      } catch (error) {
        lastError = /^TELEGRAM_[A-Z0-9_]+$/.test(error?.message) ? error.message : 'TELEGRAM_DELIVERY_FAILED';
        return;
      }
      lastError = null;
      const time = now();
      for (const [key, sentAt] of sent) {
        if (time - sentAt >= cooldownMs) sent.delete(key);
      }
      for (const [key] of entries) {
        pending.delete(key);
        sent.set(key, time);
      }
    },
  };
}
