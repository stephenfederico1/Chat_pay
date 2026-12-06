'use strict';

// Background processor for Telegram updates.
//
// All identity linking, voice download/transcription and assistant work happens
// here, off the webhook request path. Replies are sent through a notifier bound
// to the originating chat so they can never leak onto WhatsApp.

const { registerProcessor } = require('../queues/queue.service');
const { withOrdering, createInMemoryOrderingStore, createDistributedOrderingStore } = require('../queues/ordering.service');
const { processMessage } = require('../whatsapp/assistant.service');
const { processVoiceMessage } = require('../voice/voice.service');
const { createNotifier } = require('../channels/outbound');
const identity = require('../telegram/identity');
const telegram = require('../telegram/telegram.client');
const config = require('../config/env');
const logger = require('../utils/logger');
const prisma = require('../common/prisma');

const COMMANDS = {
  '/start': 'hi',
  '/menu': 'hi',
  '/help': 'help',
  '/balance': 'balance',
  '/receive': 'receive',
  '/history': 'history',
};

/** Trim `/command@BotName` and map known bot commands to assistant intents. */
const normalizeCommand = (text) => {
  const raw = String(text || '').trim();
  if (!raw.startsWith('/')) return raw;
  const [command] = raw.split(/\s+/);
  const bare = command.split('@')[0].toLowerCase();
  return COMMANDS[bare] || raw;
};

const createOrderingStore = () => {
  if (config.isProduction) {
    if (!config.redis?.url) {
      throw new Error('Production requires REDIS_URL for shared Telegram message ordering.');
    }
    return createDistributedOrderingStore();
  }
  return createInMemoryOrderingStore();
};

const markProcessed = async (messageId, status, lastError = null, db = prisma) => {
  if (!messageId) return;
  try {
    await db.processedMessage.update({
      where: { messageId },
      data: { status, lastError },
    });
  } catch (error) {
    logger.error('telegram_delivery_state_update_failed', {
      messageId,
      status,
      message: error.message,
    });
  }
};

/**
 * Build the Telegram processor. `deps` is injectable for tests.
 */
const createTelegramProcessor = (deps = {}) => {
  const db = deps.prisma || prisma;
  const telegramClient = deps.telegram || telegram;
  const identityService = deps.identity || identity;
  const assistant = deps.assistant || { processMessage };
  const voice = deps.voice || { processVoiceMessage };

  return async (job) => {
    const data = job.data || {};
    const chatId = String(data.chatId || data.from || '');
    if (!chatId) return;

    const handle = async () => {
      if (data.messageType === 'callback' && data.callbackQueryId) {
        await telegramClient.answerCallbackQuery(data.callbackQueryId);
      }

      let linked = await identityService.getIdentity(chatId, { db });
      let linkedViaContact = false;

      if (data.messageType === 'contact') {
        const result = await identityService.linkPhoneToChat({
          chatId,
          fromUserId: data.fromUserId,
          contact: data.contact,
          displayName: data.displayName,
          username: data.username,
          db,
        });

        if (!result.ok) {
          await identityService.rejectPhoneShare(chatId, result.reason, telegramClient);
          return;
        }

        await identityService.sendLinkedConfirmation(chatId, { createdUser: result.createdUser }, telegramClient);
        linked = { ...result.identity, user: result.user };
        linkedViaContact = true;
      }

      if (!linked) {
        await identityService.sendPhonePrompt(chatId, telegramClient);
        return;
      }

      await identityService.touchIdentity(chatId, { db, displayName: data.displayName });

      const user = linked.user;
      if (!user?.phoneNumber) {
        logger.error('telegram_identity_missing_user', { chatId });
        await identityService.sendPhonePrompt(chatId, telegramClient);
        return;
      }

      const notify = createNotifier({
        channel: 'telegram',
        address: chatId,
        phoneNumber: user.phoneNumber,
        userId: user.id,
        prisma: db,
      });

      if (data.messageType === 'voice' || data.messageType === 'audio') {
        if (!data.mediaId) {
          await notify(user.phoneNumber, 'I could not open that voice note. Please send it again.');
          return;
        }
        await voice.processVoiceMessage({
          phoneNumber: user.phoneNumber,
          whatsappName: data.displayName,
          mediaId: data.mediaId,
          whatsappMessageId: data.providerMessageId,
          downloadMedia: (fileId) => telegramClient.downloadFile(fileId),
          notify,
          channel: 'telegram',
        });
        return;
      }

      const text = linkedViaContact
        ? 'hi'
        : (data.messageType === 'callback' ? data.text : normalizeCommand(data.text));

      if ((data.messageType === 'image' || data.messageType === 'document') && !String(text || '').trim()) {
        await notify(
          user.phoneNumber,
          'I can read captions on photos and documents. Add a short caption like “send 5 XLM to Ada”.',
        );
        return;
      }

      if (!String(text || '').trim()) {
        await notify(user.phoneNumber, 'I did not catch that. Send a message or a voice note and I will help.');
        return;
      }

      // Contact shares also get a short welcome menu on top of the confirmation.
      await assistant.processMessage(user.phoneNumber, data.displayName, text, { notify, prisma: db });
    };

    try {
      await handle();
      await markProcessed(data.providerMessageId, 'completed', null, db);
    } catch (error) {
      logger.error('telegram_update_processing_failed', {
        chatId,
        message: error.message,
      });
      await markProcessed(data.providerMessageId, 'failed', String(error.message).slice(0, 500), db);
      throw error;
    }
  };
};

const registerTelegramJobs = ({ orderingStore, deps = {}, processor } = {}) => {
  const store = orderingStore || createOrderingStore();
  const processorFn = processor || createTelegramProcessor(deps);
  const orderedProcessor = withOrdering(processorFn, {
    store,
    requeueDelayMs: config.whatsappOrdering?.requeueDelayMs,
    maxRequeues: config.whatsappOrdering?.maxRequeues,
    senderOf: (job) => String(job.data?.chatId || job.data?.from || '').trim(),
    messageIdOf: (job) => job.data?.providerMessageId || job.id,
  });

  const worker = registerProcessor('telegram-inbound', orderedProcessor);
  logger.info('Telegram queue processor registered');
  return worker;
};

module.exports = {
  registerTelegramJobs,
  createTelegramProcessor,
  normalizeCommand,
  createOrderingStore,
  markProcessed,
};
