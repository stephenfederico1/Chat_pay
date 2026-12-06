'use strict';

// Telegram webhook transport adapter.
//
// Mirrors the WhatsApp webhook controller: verify + normalise + dedupe + enqueue,
// with all conversation/payment logic kept off the request path. Telegram
// redelivers un-acked updates, so `update_id` is the idempotency key.

const { enqueue } = require('../queues/queue.service');
const { withPriority } = require('../queues/priorityQueues');
const { consume } = require('../services/rateLimit.service');
const { replies } = require('../services/agent/replies');
const prisma = require('../common/prisma');
const config = require('../config/env');
const logger = require('../utils/logger');
const { increment } = require('../observability/metrics');
const { captureException } = require('../observability/errors');

const OUTCOMES = Object.freeze({
  ENQUEUED: 'enqueued',
  DUPLICATE: 'duplicate',
  THROTTLED: 'throttled',
  UNSUPPORTED: 'unsupported',
  CLAIMING_CONFLICT: 'claiming_conflict',
  FAILED: 'failed',
});

const displayNameOf = (from) => {
  if (!from) return null;
  return [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || null;
};

/**
 * Flatten a Telegram update into the internal message envelope.
 * Returns null for updates ChatPay does not handle (groups, edits, etc.).
 */
const normalizeTelegramUpdate = (update) => {
  if (!update || typeof update !== 'object') return null;

  const callback = update.callback_query;
  if (callback) {
    const chat = callback.message?.chat;
    if (!chat || chat.type !== 'private') return null;
    return {
      providerMessageId: `telegram:${update.update_id}`,
      chatId: String(chat.id),
      fromUserId: String(callback.from?.id ?? ''),
      displayName: displayNameOf(callback.from),
      username: callback.from?.username || null,
      text: String(callback.data || ''),
      mediaId: null,
      messageType: 'callback',
      providerTimestamp: callback.message?.date ? Number(callback.message.date) * 1000 : undefined,
      callbackQueryId: callback.id || null,
    };
  }

  const message = update.message;
  if (!message) return null;

  const chat = message.chat;
  if (!chat || chat.type !== 'private') return null;

  const base = {
    providerMessageId: `telegram:${update.update_id}`,
    chatId: String(chat.id),
    fromUserId: String(message.from?.id ?? ''),
    displayName: displayNameOf(message.from),
    username: message.from?.username || null,
    text: null,
    mediaId: null,
    messageType: 'text',
    providerTimestamp: message.date ? Number(message.date) * 1000 : undefined,
  };

  if (message.contact) {
    return { ...base, messageType: 'contact', contact: message.contact, text: null };
  }

  if (Array.isArray(message.photo) && message.photo.length) {
    const largest = message.photo[message.photo.length - 1];
    return {
      ...base,
      messageType: 'image',
      mediaId: largest?.file_id || null,
      text: message.caption || null,
    };
  }

  if (message.document) {
    return {
      ...base,
      messageType: 'document',
      mediaId: message.document.file_id || null,
      text: message.caption || null,
    };
  }

  if (message.voice || message.audio) {
    const media = message.voice || message.audio;
    return {
      ...base,
      messageType: 'voice',
      mediaId: media.file_id || null,
      text: null,
    };
  }

  if (typeof message.text === 'string') {
    return { ...base, messageType: 'text', text: message.text };
  }

  return { ...base, messageType: 'unsupported' };
};

const releaseClaim = async (messageId, status) => {
  await prisma.processedMessage.updateMany({
    where: { messageId, status: 'claiming' },
    data: { status, lastError: null },
  });
};

const claimUpdate = async (messageId) => {
  try {
    await prisma.processedMessage.create({ data: { messageId, status: 'claiming' } });
    return { claimed: true };
  } catch (err) {
    if (err.code !== 'P2002') throw err;
    const existing = await prisma.processedMessage.findUnique({ where: { messageId } });
    if (existing?.status === 'failed') {
      const reclaimed = await prisma.processedMessage.updateMany({
        where: { messageId, status: 'failed' },
        data: { status: 'claiming', lastError: null },
      });
      if (reclaimed.count === 1) return { claimed: true };
    }
    if (['claiming', 'failed'].includes(existing?.status)) return { claimed: false, conflict: true };
    return { claimed: false, conflict: false };
  }
};

const handleUpdate = async (req, res) => {
  increment('chatpay_telegram_webhook_total', { status: 'received' });

  try {
    const update = req.body;
    if (!update || typeof update !== 'object' || update.update_id == null) {
      logger.warn('telegram_webhook_invalid_update');
      return res.status(200).send('OK');
    }

    const normalized = normalizeTelegramUpdate(update);
    if (!normalized) {
      increment('chatpay_telegram_webhook_total', { status: 'unsupported' });
      return res.status(200).send('OK');
    }

    if (normalized.messageType === 'unsupported') {
      increment('chatpay_telegram_webhook_total', { status: 'unsupported' });
      return res.status(200).send('OK');
    }

    // Per-chat throttle. Excess updates are dropped quietly (with one warning)
    // rather than answered with an error, because Telegram would retry them.
    const { botMax, botWindowMs } = config.rateLimit;
    const { totalHits } = await consume(`tg:${normalized.chatId}`, botWindowMs);
    if (totalHits > botMax) {
      increment('chatpay_telegram_webhook_total', { status: 'throttled' });
      if (totalHits === botMax + 1) {
        const telegram = require('../telegram/telegram.client');
        telegram.sendTextMessage(normalized.chatId, replies.rateLimited()).catch(() => {});
      }
      return res.status(200).send('OK');
    }

    const claim = await claimUpdate(normalized.providerMessageId);
    if (!claim.claimed) {
      increment('chatpay_telegram_webhook_total', { status: claim.conflict ? 'claiming_conflict' : 'duplicate' });
      if (claim.conflict) return res.status(503).send('RETRY');
      return res.status(200).send('OK');
    }

    const options = withPriority('webhookIntake', { jobId: normalized.providerMessageId });
    try {
      await enqueue('telegram-inbound', 'update.received', normalized, options);
    } catch (queueError) {
      increment('chatpay_telegram_webhook_total', { status: 'failed' });
      logger.error('telegram_webhook_enqueue_error', {
        updateId: update.update_id,
        message: queueError.message,
      });
      captureException(queueError, { source: 'telegram_webhook', updateId: update.update_id });
      await prisma.processedMessage.updateMany({
        where: { messageId: normalized.providerMessageId, status: 'claiming' },
        data: { status: 'failed', lastError: String(queueError.message).slice(0, 500) },
      }).catch((error) => {
        logger.error('telegram_webhook_claim_release_failed', { message: error.message });
      });
      return res.status(503).send('QUEUE_UNAVAILABLE');
    }

    await prisma.processedMessage.updateMany({
      where: { messageId: normalized.providerMessageId, status: 'claiming' },
      data: { status: 'queued', lastError: null },
    });
    increment('chatpay_telegram_webhook_total', { status: 'enqueued' });
    return res.status(200).send('OK');
  } catch (error) {
    increment('chatpay_telegram_webhook_total', { status: 'failed' });
    logger.error('telegram_webhook_processing_error', error);
    captureException(error, { source: 'telegram_webhook' });
    if (!res.headersSent) return res.status(503).send('RETRY');
  }
};

module.exports = {
  handleUpdate,
  normalizeTelegramUpdate,
  OUTCOMES,
  releaseClaim,
  claimUpdate,
};
