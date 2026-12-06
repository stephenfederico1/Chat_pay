'use strict';

// Telegram channel tests. These exercise the transport, identity linking,
// webhook normalisation, secret verification and the background processor
// without touching Telegram, Redis or PostgreSQL.

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'b'.repeat(64);
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'testpassword123';
process.env.NODE_ENV = process.env.NODE_ENV || 'development';
process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || 'test-bot-token';
process.env.TELEGRAM_WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET || 'test-webhook-secret';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const config = require('../src/config/env');
const telegram = require('../src/telegram/telegram.client');
const identity = require('../src/telegram/identity');
const verifyTelegramSecret = require('../src/middlewares/verifyTelegramSecret');
const { normalizeTelegramUpdate } = require('../src/controllers/telegramWebhook.controller');
const { createTelegramProcessor, normalizeCommand } = require('../src/jobs/telegram.jobs');

config.telegram.enabled = true;
config.telegram.token = 'test-bot-token';
config.telegram.webhookSecret = 'test-webhook-secret';
config.telegram.retryBaseDelayMs = 1;
config.telegram.maxRetries = 2;

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------
test('chunkMessage splits long text without losing characters', () => {
  const body = Array.from({ length: 120 }, (_, i) => `line ${i} with some content`).join('\n');
  const chunks = telegram.chunkMessage(body, 120);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.length <= 120));
  assert.equal(chunks.join('').replace(/\s/g, ''), body.replace(/\s/g, ''));
});

test('sendTextMessage posts to the bot sendMessage endpoint', async () => {
  let seen;
  const fakeAxios = {
    post: async (url, payload) => {
      seen = { url, payload };
      return { status: 200, data: { ok: true, result: { message_id: 42 } } };
    },
  };

  const result = await telegram.sendTextMessage(123456, 'hello from ChatPay', {
    axiosImpl: fakeAxios,
    messageTransport: 'meta',
  });

  assert.equal(result.outcome, 'accepted');
  assert.equal(result.providerMessageId, '42');
  assert.match(seen.url, /\/bottest-bot-token\/sendMessage$/);
  assert.equal(seen.payload.chat_id, '123456');
  assert.equal(seen.payload.text, 'hello from ChatPay');
});

test('sendTextMessage retries transient failures', async () => {
  let attempts = 0;
  const fakeAxios = {
    post: async () => {
      attempts += 1;
      if (attempts === 1) {
        const error = new Error('server error');
        error.response = { status: 500, data: { ok: false, description: 'server error' } };
        throw error;
      }
      return { status: 200, data: { ok: true, result: { message_id: 7 } } };
    },
  };

  const result = await telegram.sendTextMessage(1, 'retry me', {
    axiosImpl: fakeAxios,
    messageTransport: 'meta',
  });

  assert.equal(attempts, 2);
  assert.equal(result.outcome, 'accepted');
  assert.equal(result.providerMessageId, '7');
});

test('sendTextMessage does not retry permanent 4xx failures', async () => {
  let attempts = 0;
  const fakeAxios = {
    post: async () => {
      attempts += 1;
      const error = new Error('bad request');
      error.response = { status: 400, data: { ok: false, description: 'chat not found' } };
      throw error;
    },
  };

  const result = await telegram.sendTextMessage(1, 'nope', {
    axiosImpl: fakeAxios,
    messageTransport: 'meta',
  });

  assert.equal(attempts, 1);
  assert.equal(result.outcome, 'permanent_failure');
});

test('sendTextMessage records a Notification row with the telegram channel', async () => {
  const created = [];
  const fakePrisma = {
    notification: {
      create: async ({ data }) => {
        created.push(data);
        return { id: 'n_1', ...data };
      },
    },
  };
  const fakeAxios = {
    post: async () => ({ status: 200, data: { ok: true, result: { message_id: 99 } } }),
  };

  await telegram.sendTextMessage('555', 'receipt', {
    axiosImpl: fakeAxios,
    prisma: fakePrisma,
    messageTransport: 'meta',
    notification: { userId: 'u_1', type: 'generic', referenceType: 'tx', referenceId: 't_1' },
  });

  assert.equal(created.length, 1);
  assert.equal(created[0].channel, 'telegram');
  assert.equal(created[0].status, 'sent');
  assert.equal(created[0].providerMessageId, '99');
});

// ---------------------------------------------------------------------------
// Update normalisation
// ---------------------------------------------------------------------------
const baseUpdate = (message, updateId = 10) => ({ update_id: updateId, message });

test('normalizeTelegramUpdate maps private text messages', () => {
  const normalized = normalizeTelegramUpdate(baseUpdate({
    message_id: 1,
    date: 1_700_000_000,
    chat: { id: 123, type: 'private' },
    from: { id: 123, first_name: 'Ada', last_name: 'Lovelace', username: 'ada' },
    text: '/start',
  }));

  assert.equal(normalized.chatId, '123');
  assert.equal(normalized.fromUserId, '123');
  assert.equal(normalized.displayName, 'Ada Lovelace');
  assert.equal(normalized.messageType, 'text');
  assert.equal(normalized.text, '/start');
  assert.equal(normalized.providerTimestamp, 1_700_000_000_000);
  assert.equal(normalized.providerMessageId, 'telegram:10');
});

test('normalizeTelegramUpdate maps contact, voice, captioned photo and callbacks', () => {
  const contact = normalizeTelegramUpdate(baseUpdate({
    date: 1,
    chat: { id: 1, type: 'private' },
    from: { id: 1, first_name: 'A' },
    contact: { phone_number: '+2348000000001', user_id: 1 },
  }));
  assert.equal(contact.messageType, 'contact');
  assert.equal(contact.contact.phone_number, '+2348000000001');

  const voice = normalizeTelegramUpdate(baseUpdate({
    date: 1,
    chat: { id: 1, type: 'private' },
    from: { id: 1, first_name: 'A' },
    voice: { file_id: 'voice_1' },
  }));
  assert.equal(voice.messageType, 'voice');
  assert.equal(voice.mediaId, 'voice_1');

  const photo = normalizeTelegramUpdate(baseUpdate({
    date: 1,
    chat: { id: 1, type: 'private' },
    from: { id: 1, first_name: 'A' },
    photo: [{ file_id: 'small' }, { file_id: 'large' }],
    caption: 'send 5 XLM to Ada',
  }));
  assert.equal(photo.messageType, 'image');
  assert.equal(photo.mediaId, 'large');
  assert.equal(photo.text, 'send 5 XLM to Ada');

  const callback = normalizeTelegramUpdate({
    update_id: 11,
    callback_query: {
      id: 'cb_1',
      from: { id: 1, first_name: 'A' },
      data: 'corridor:NGN-GHS',
      message: { date: 2, chat: { id: 1, type: 'private' } },
    },
  });
  assert.equal(callback.messageType, 'callback');
  assert.equal(callback.callbackQueryId, 'cb_1');
  assert.equal(callback.text, 'corridor:NGN-GHS');
});

test('normalizeTelegramUpdate ignores group chats and unrelated updates', () => {
  assert.equal(normalizeTelegramUpdate(baseUpdate({
    date: 1,
    chat: { id: -99, type: 'group' },
    from: { id: 1, first_name: 'A' },
    text: 'hello',
  })), null);
  assert.equal(normalizeTelegramUpdate({ update_id: 1, edited_message: {} }), null);
});

test('normalizeCommand strips bot suffix and maps start to the menu', () => {
  assert.equal(normalizeCommand('/start@ChatPayBot'), 'hi');
  assert.equal(normalizeCommand('/balance'), 'balance');
  assert.equal(normalizeCommand('send 5 XLM to Ada'), 'send 5 XLM to Ada');
});

// ---------------------------------------------------------------------------
// Identity linking
// ---------------------------------------------------------------------------
const makeIdentityDb = ({ existingUser = null } = {}) => {
  const state = { users: existingUser ? [existingUser] : [], identities: [], upserts: 0 };
  const db = {
    user: {
      findUnique: async ({ where }) => state.users.find((u) => u.phoneNumber === where.phoneNumber) || null,
      create: async ({ data }) => {
        const user = { id: `user_${state.users.length + 1}`, ...data };
        state.users.push(user);
        return user;
      },
    },
    channelIdentity: {
      upsert: async ({ where, update, create }) => {
        state.upserts += 1;
        const existing = state.identities.find((i) => i.channel === where.channel_externalId.channel
          && i.externalId === where.channel_externalId.externalId);
        const row = existing ? { ...existing, ...update } : { id: 'ci_1', ...create };
        if (!existing) state.identities.push(row);
        return row;
      },
    },
  };
  return { db, state };
};

test('linkPhoneToChat rejects a contact card that is not owned by the sender', async () => {
  const { db, state } = makeIdentityDb();
  const result = await identity.linkPhoneToChat({
    chatId: '123',
    fromUserId: '123',
    contact: { phone_number: '+2348000000001', user_id: 999 },
    db,
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'not_self_shared');
  assert.equal(state.users.length, 0);
});

test('linkPhoneToChat creates the user and channel identity for a self-shared number', async () => {
  const { db, state } = makeIdentityDb();
  const result = await identity.linkPhoneToChat({
    chatId: '123',
    fromUserId: '123',
    contact: { phone_number: '08030000001', user_id: 123 },
    displayName: 'Ada',
    username: 'ada',
    db,
  });

  assert.equal(result.ok, true);
  assert.equal(result.createdUser, true);
  assert.equal(state.users[0].phoneNumber, '+2348030000001');
  assert.equal(state.identities[0].channel, 'telegram');
  assert.equal(state.identities[0].externalId, '123');
  assert.equal(state.identities[0].metadata.telegramUserId, '123');
});

test('linkPhoneToChat reuses the existing phone-based wallet', async () => {
  const existing = { id: 'user_existing', phoneNumber: '+2348030000001' };
  const { db, state } = makeIdentityDb({ existingUser: existing });
  const result = await identity.linkPhoneToChat({
    chatId: '123',
    fromUserId: '123',
    contact: { phone_number: '+2348030000001', user_id: 123 },
    db,
  });

  assert.equal(result.ok, true);
  assert.equal(result.createdUser, false);
  assert.equal(result.user.id, 'user_existing');
  assert.equal(state.users.length, 1);
});

// ---------------------------------------------------------------------------
// Webhook secret
// ---------------------------------------------------------------------------
const runMiddleware = (headerValue) => {
  const req = { get: () => headerValue };
  let statusCode = null;
  let nextCalled = false;
  const res = {
    sendStatus: (code) => { statusCode = code; return res; },
  };
  verifyTelegramSecret(req, res, () => { nextCalled = true; });
  return { statusCode, nextCalled };
};

test('verifyTelegramSecret accepts the configured token and rejects everything else', () => {
  assert.deepEqual(runMiddleware('test-webhook-secret'), { statusCode: null, nextCalled: true });
  assert.deepEqual(runMiddleware('wrong-secret'), { statusCode: 403, nextCalled: false });
  assert.deepEqual(runMiddleware(undefined), { statusCode: 403, nextCalled: false });
});

// ---------------------------------------------------------------------------
// Background processor
// ---------------------------------------------------------------------------
const makeProcessorDeps = (overrides = {}) => {
  const calls = { prompts: 0, confirmations: 0, rejections: [], touches: 0, assistant: [], voice: [] };
  const deps = {
    prisma: { processedMessage: { update: async () => ({}) } },
    telegram: {
      answerCallbackQuery: async () => null,
    },
    identity: {
      getIdentity: async () => null,
      linkPhoneToChat: async () => ({ ok: false, reason: 'missing_phone' }),
      sendPhonePrompt: async () => { calls.prompts += 1; },
      sendLinkedConfirmation: async () => { calls.confirmations += 1; },
      rejectPhoneShare: async (_chatId, reason) => { calls.rejections.push(reason); },
      touchIdentity: async () => { calls.touches += 1; },
    },
    assistant: {
      processMessage: async (phone, name, text, options) => {
        calls.assistant.push({ phone, name, text, options });
      },
    },
    voice: {
      processVoiceMessage: async (input) => { calls.voice.push(input); },
    },
    ...overrides,
  };
  return { deps, calls };
};

test('processor asks unlinked chats to share their phone number', async () => {
  const { deps, calls } = makeProcessorDeps();
  const processor = createTelegramProcessor(deps);

  await processor({ data: { chatId: '123', messageType: 'text', text: 'hi' } });

  assert.equal(calls.prompts, 1);
  assert.equal(calls.assistant.length, 0);
});

test('processor links a shared contact then routes text to the assistant', async () => {
  const { deps, calls } = makeProcessorDeps();
  deps.identity.getIdentity = async () => null;
  deps.identity.linkPhoneToChat = async () => ({
    ok: true,
    createdUser: false,
    user: { id: 'u_1', phoneNumber: '+2348030000001' },
    identity: { id: 'ci_1', channel: 'telegram', externalId: '123', user: { id: 'u_1', phoneNumber: '+2348030000001' } },
  });
  const processor = createTelegramProcessor(deps);

  await processor({
    data: {
      chatId: '123',
      fromUserId: '123',
      messageType: 'contact',
      contact: { phone_number: '+2348030000001', user_id: 123 },
      displayName: 'Ada',
    },
  });

  assert.equal(calls.confirmations, 1);
  assert.equal(calls.assistant.length, 1);
  assert.equal(calls.assistant[0].text, 'hi');
  assert.equal(calls.assistant[0].options.notify.channel, 'telegram');
});

test('processor routes linked text and voice through a Telegram-bound notifier', async () => {
  const linkedUser = { id: 'u_1', phoneNumber: '+2348030000001', locale: 'en' };
  const { deps, calls } = makeProcessorDeps();
  deps.identity.getIdentity = async () => ({
    id: 'ci_1', channel: 'telegram', externalId: '123', user: linkedUser,
  });
  const processor = createTelegramProcessor(deps);

  await processor({ data: { chatId: '123', messageType: 'text', text: '/balance', providerMessageId: 'telegram:1' } });
  await processor({ data: { chatId: '123', messageType: 'voice', mediaId: 'file_1', providerMessageId: 'telegram:2' } });

  assert.equal(calls.touches, 2);
  assert.equal(calls.assistant.length, 1);
  assert.equal(calls.assistant[0].phone, linkedUser.phoneNumber);
  assert.equal(calls.assistant[0].text, 'balance');
  assert.equal(calls.assistant[0].options.notify.channel, 'telegram');
  assert.equal(calls.assistant[0].options.notify.address, '123');

  assert.equal(calls.voice.length, 1);
  assert.equal(calls.voice[0].channel, 'telegram');
  assert.equal(calls.voice[0].notify.channel, 'telegram');
  assert.equal(typeof calls.voice[0].downloadMedia, 'function');
});

test('processor rejects a mismatched contact share without touching the assistant', async () => {
  const { deps, calls } = makeProcessorDeps();
  deps.identity.getIdentity = async () => null;
  deps.identity.linkPhoneToChat = async () => ({ ok: false, reason: 'not_self_shared' });
  const processor = createTelegramProcessor(deps);

  await processor({
    data: {
      chatId: '123',
      fromUserId: '123',
      messageType: 'contact',
      contact: { phone_number: '+2348000000009', user_id: 999 },
    },
  });

  assert.deepEqual(calls.rejections, ['not_self_shared']);
  assert.equal(calls.assistant.length, 0);
});
