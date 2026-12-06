'use strict';

// Minimal Telegram Bot API transport for ChatPay.
//
// This mirrors the contract of `services/whatsapp.service.js#sendTextMessage`
// (same result shape, same optional Notification bookkeeping) so the rest of
// the product can treat Telegram as just another channel. Telegram has no
// 24-hour customer-care window, so free-form messages are always allowed.
//
// Docs: https://core.telegram.org/bots/api

const axios = require('axios');
const { randomUUID } = require('node:crypto');
const config = require('../config/env');
const logger = require('../utils/logger');
const { increment } = require('../observability/metrics');
const { outboundHeaders } = require('../observability/context');

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

const getPrisma = () => require('../common/prisma');

const apiUrl = (method) => `${config.telegram.apiBaseUrl}/bot${config.telegram.token}/${method}`;

const isRetryableTelegramFailure = (error) => {
  const status = Number(error?.response?.status || error?.status || 0);
  if (RETRYABLE_STATUS.has(status)) return true;
  const haystack = `${error?.message || ''} ${JSON.stringify(error?.response?.data || {})}`.toLowerCase();
  return /(timeout|temporar|rate limit|too many|throttl|network|unavailable|busy|econn|etimedout)/i.test(haystack);
};

const errorDetails = (error, kind = 'http') => ({
  kind,
  status: error.response?.status || null,
  code: error.code || null,
  message: String(error.response?.data?.description || error.message || kind).slice(0, 500),
});

const classifySynchronousFailure = (error) => {
  const status = error.response?.status;
  if (status === 429 || status >= 500) {
    return { outcome: 'transient_failure', retryable: true, error: errorDetails(error) };
  }
  if (status >= 400 && status < 500) {
    return { outcome: 'permanent_failure', retryable: false, error: errorDetails(error) };
  }
  if (['ECONNABORTED', 'ETIMEDOUT'].includes(error.code)) {
    return { outcome: 'unknown', retryable: true, error: errorDetails(error, 'timeout') };
  }
  if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'ECONNRESET'].includes(error.code)) {
    return { outcome: 'transient_failure', retryable: true, error: errorDetails(error, 'network') };
  }
  return { outcome: 'unknown', retryable: false, error: errorDetails(error, 'network') };
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Telegram rejects messages over 4096 characters and clients render them badly
 * anyway. Split on newlines/spaces where possible so numbers and URLs survive.
 */
const chunkMessage = (body, limit = config.telegram.maxMessageLength) => {
  const text = String(body ?? '');
  if (text.length <= limit) return [text];
  const chunks = [];
  let remaining = text;
  while (remaining.length > limit) {
    let split = remaining.lastIndexOf('\n', limit);
    if (split < Math.floor(limit / 2)) split = remaining.lastIndexOf(' ', limit);
    if (split < Math.floor(limit / 2)) split = limit;
    chunks.push(remaining.slice(0, split));
    remaining = remaining.slice(split).replace(/^\n/, '');
  }
  if (remaining) chunks.push(remaining);
  return chunks;
};

/**
 * Call one Bot API method. Throws on transport failure or `{ ok: false }`.
 * `axiosImpl`, `sleepImpl` and `timeoutMs` are injectable for tests.
 */
const callApi = async (method, payload = {}, options = {}) => {
  const {
    axiosImpl = axios,
    timeoutMs = config.telegram.timeoutMs,
    signal = null,
  } = options;

  if (!config.telegram.token) {
    throw new Error('TELEGRAM_BOT_TOKEN is not configured.');
  }

  const response = await axiosImpl.post(apiUrl(method), payload, {
    headers: {
      'Content-Type': 'application/json',
      ...outboundHeaders(),
    },
    timeout: timeoutMs,
    ...(signal ? { signal } : {}),
  });

  if (response?.data && response.data.ok === false) {
    const error = new Error(response.data.description || `Telegram ${method} failed`);
    error.response = { status: response.status, data: response.data };
    throw error;
  }

  return response?.data?.result;
};

const recordNotification = async (db, notification, { to, body, providerMessageId, status, error = null }) => {
  if (!db?.notification?.create) return null;
  try {
    return await db.notification.create({
      data: {
        userId: notification.userId || null,
        channel: 'telegram',
        type: notification.type || 'generic',
        recipient: String(to),
        body,
        status,
        providerMessageId: providerMessageId || null,
        error: error ? String(error).slice(0, 500) : null,
        referenceType: notification.referenceType || null,
        referenceId: notification.referenceId || null,
        sentAt: status === 'sent' ? new Date() : null,
        failedAt: status === 'failed' ? new Date() : null,
        lastStatusAt: new Date(),
      },
    });
  } catch (dbError) {
    logger.error('telegram_notification_create_failed', { message: dbError.message });
    return null;
  }
};

/**
 * Send text to a Telegram chat.
 *
 * @param {string|number} chatId
 * @param {string} body
 * @param {object} [options]
 * @param {string} [options.channel]          always 'telegram' when routed
 * @param {object} [options.replyMarkup]      Telegram reply_markup payload
 * @param {string} [options.parseMode]        'HTML' | 'MarkdownV2' | undefined
 * @param {object} [options.notification]     optional Notification bookkeeping
 * @param {object} [options.prisma]           injectable prisma for tests
 * @param {object} [options.axiosImpl]        injectable axios for tests
 */
const sendTextMessage = async (chatId, body, options = {}) => {
  const {
    messageTransport = config.messageTransport,
    prisma: prismaClient = null,
    axiosImpl = axios,
    notification = null,
    replyMarkup = null,
    parseMode = null,
    disableWebPagePreview = true,
    signal = null,
    correlationId: providedCorrelationId = null,
    sleepImpl = sleep,
  } = options;

  const { getContext } = require('../observability/context');
  const outbox = require('../services/notificationOutbox.service');
  const correlationId = providedCorrelationId
    || getContext().correlationId
    || (notification?.referenceType && notification?.referenceId
      ? `${notification.referenceType}:${notification.referenceId}`
      : randomUUID());

  const to = String(chatId ?? '').trim();
  if (!to) {
    return {
      outcome: 'permanent_failure', retryable: false, correlationId, attempts: 0,
      error: { kind: 'validation', status: null, code: null, message: 'A Telegram chat id is required' },
    };
  }

  const db = notification ? (prismaClient || getPrisma()) : null;
  const durableNotification = notification ? { ...notification, channel: 'telegram' } : null;

  // Durable intent is written before the provider call for financial and
  // compliance notifications, exactly like the WhatsApp path.
  let reserved = null;
  if (db && durableNotification && outbox.requiresDurableRecord(durableNotification)) {
    reserved = await outbox.reserveOutboundNotification(db, { notification: durableNotification, to, body });
    if (reserved) {
      if (reserved.status === outbox.STATUS.SENT) return null;
      const claimed = await outbox.claimForSend(db, reserved.id);
      if (!claimed) {
        logger.warn('telegram_send_not_claimed', { notificationId: reserved.id, status: reserved.status });
        return null;
      }
    }
  }

  if (messageTransport === 'sim') {
    try {
      const simDb = prismaClient || getPrisma();
      const result = await simDb.simMessage.create({
        data: { phoneNumber: to, direction: 'out', text: body },
      });
      if (reserved) {
        await outbox.attachProviderResult(db, reserved.id, { providerMessageId: null, status: 'sent' });
      } else if (db && durableNotification) {
        await recordNotification(db, durableNotification, { to, body, providerMessageId: null, status: 'sent' });
      }
      return { outcome: 'accepted', providerMessageId: null, correlationId, attempts: 1, data: result };
    } catch (error) {
      return { outcome: 'permanent_failure', retryable: false, correlationId, attempts: 1, error: errorDetails(error, 'storage') };
    }
  }

  const chunks = chunkMessage(body);
  const maxAttempts = Math.max(1, Number(config.telegram.maxRetries || 0) + 1);
  const basePayload = {
    chat_id: to,
    disable_notification: false,
    ...(parseMode ? { parse_mode: parseMode } : {}),
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    ...(disableWebPagePreview ? { link_preview_options: { is_disabled: true } } : {}),
  };

  let finalResult;
  let firstMessageId = null;
  let lastData = null;

  try {
    for (let index = 0; index < chunks.length; index += 1) {
      const payload = { ...basePayload, text: chunks[index] };
      let chunkResult = null;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          const result = await callApi('sendMessage', payload, { axiosImpl, signal });
          chunkResult = {
            outcome: 'accepted',
            providerMessageId: result?.message_id != null ? String(result.message_id) : null,
            attempts: attempt,
            data: result,
          };
          break;
        } catch (error) {
          const classified = classifySynchronousFailure(error);
          chunkResult = { ...classified, attempts: attempt };
          const retryAfter = Number(error.response?.data?.parameters?.retry_after);
          const delay = Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : config.telegram.retryBaseDelayMs * (2 ** (attempt - 1));
          if (!classified.retryable || attempt === maxAttempts) break;
          await sleepImpl(delay);
        }
      }

      if (chunkResult.outcome !== 'accepted') {
        finalResult = { ...chunkResult, correlationId, attempts: chunkResult.attempts, chunksSent: index };
        break;
      }

      if (firstMessageId == null) firstMessageId = chunkResult.providerMessageId;
      lastData = chunkResult.data;
      finalResult = {
        outcome: 'accepted',
        providerMessageId: firstMessageId,
        correlationId,
        attempts: chunkResult.attempts,
        data: lastData,
      };
    }
  } catch (error) {
    finalResult = { ...classifySynchronousFailure(error), correlationId, attempts: 1 };
  }

  const providerMessageId = finalResult?.providerMessageId || null;
  if (reserved) {
    if (finalResult?.outcome === 'accepted') {
      await outbox.attachProviderResult(db, reserved.id, {
        providerMessageId,
        status: providerMessageId ? 'sent' : 'queued',
      });
    } else {
      const reason = String(finalResult?.error?.message || 'send failed').slice(0, 500);
      if (finalResult?.outcome === 'permanent_failure') {
        await outbox.markSendFailed(db, reserved.id, reason);
      } else {
        await outbox.markUnresolved(db, reserved.id, `no provider response: ${reason}`);
      }
    }
  } else if (db && durableNotification) {
    const status = finalResult?.outcome === 'accepted'
      ? 'sent'
      : (finalResult?.outcome === 'unknown' ? 'unknown' : 'failed');
    await recordNotification(db, durableNotification, {
      to,
      body,
      providerMessageId,
      status,
      error: finalResult?.error?.message || null,
    });
  }

  if (finalResult?.outcome !== 'accepted') {
    logger.error('telegram_send_failed', {
      correlationId,
      ...finalResult?.error,
      attempts: finalResult?.attempts,
    });
    increment('chatpay_telegram_send_total', { outcome: finalResult?.outcome || 'unknown' });
  } else {
    increment('chatpay_telegram_send_total', { outcome: 'accepted' });
  }

  return finalResult;
};

/** Send a "typing…" indicator. Best-effort; never throws. */
const sendChatAction = async (chatId, action = 'typing', options = {}) => {
  try {
    return await callApi('sendChatAction', { chat_id: String(chatId), action }, options);
  } catch (error) {
    logger.warn('telegram_chat_action_failed', { message: error.message });
    return null;
  }
};

/** Answer a callback_query so Telegram stops showing the spinner. */
const answerCallbackQuery = async (callbackQueryId, text = null, options = {}) => {
  try {
    return await callApi('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      ...(text ? { text: String(text).slice(0, 200) } : {}),
    }, options);
  } catch (error) {
    logger.warn('telegram_answer_callback_failed', { message: error.message });
    return null;
  }
};

/** Resolve a Telegram file id to its download path. */
const getFile = async (fileId, options = {}) => {
  const result = await callApi('getFile', { file_id: fileId }, options);
  if (!result?.file_path) throw new Error('Telegram getFile returned no file_path');
  return result.file_path;
};

/** Download a Telegram file (voice note, document) into a Buffer. */
const downloadFile = async (fileId, options = {}) => {
  const { axiosImpl = axios, timeoutMs = 60000 } = options;
  if (!config.telegram.token) throw new Error('TELEGRAM_BOT_TOKEN is not configured.');
  const filePath = await getFile(fileId, options);
  const url = `${config.telegram.apiBaseUrl}/file/bot${config.telegram.token}/${filePath}`;
  const response = await axiosImpl.get(url, {
    responseType: 'arraybuffer',
    timeout: timeoutMs,
    headers: { ...outboundHeaders() },
  });
  return Buffer.from(response.data);
};

/** Register (or refresh) the webhook with Telegram. */
const setWebhook = async (url, options = {}) => callApi('setWebhook', {
  url,
  secret_token: config.telegram.webhookSecret || undefined,
  allowed_updates: ['message', 'callback_query'],
  drop_pending_updates: false,
}, options);

const deleteWebhook = async (options = {}) => callApi('deleteWebhook', { drop_pending_updates: false }, options);

const getMe = async (options = {}) => callApi('getMe', {}, options);

module.exports = {
  sendTextMessage,
  sendChatAction,
  answerCallbackQuery,
  getFile,
  downloadFile,
  setWebhook,
  deleteWebhook,
  getMe,
  chunkMessage,
  classifySynchronousFailure,
  isRetryableTelegramFailure,
  callApi,
};
