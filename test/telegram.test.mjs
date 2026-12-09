import test from 'node:test';
import assert from 'node:assert/strict';
import { sendTelegramMessage } from '../src/telegram.mjs';

test('Telegram delivery sends plain text to the configured chat and sanitizes API failures', async () => {
  const config = { chatId: '-1001234567', token: '12345:example_token' };
  await sendTelegramMessage(config, '测试通知', { fetchImpl: async (url, request) => {
    assert.equal(url, 'https://api.telegram.org/bot12345:example_token/sendMessage');
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    assert.deepEqual(JSON.parse(request.body), {
      chat_id: config.chatId,
      text: '测试通知',
      link_preview_options: { is_disabled: true },
    });
    return Response.json({ ok: true });
  } });

  await assert.rejects(sendTelegramMessage(config, '测试通知', {
    fetchImpl: async url => { throw new Error(url); },
  }), { message: 'TELEGRAM_NETWORK_ERROR' });
  await assert.rejects(sendTelegramMessage(config, '测试通知', {
    fetchImpl: async () => Response.json({ ok: false, description: config.token }, { status: 403 }),
  }), { message: 'TELEGRAM_HTTP_403' });
  await assert.rejects(sendTelegramMessage(config, '测试通知', {
    fetchImpl: async () => Response.json({ ok: false }),
  }), { message: 'TELEGRAM_REJECTED' });
});
