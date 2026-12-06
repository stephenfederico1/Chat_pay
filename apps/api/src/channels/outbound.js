'use strict';

// Channel routing for outbound messages.
//
// ChatPay keeps a single phone-based identity per customer (User.phoneNumber)
// and lets that identity be reached over more than one messaging provider.
// ChannelIdentity records which provider-side address (a WhatsApp number or a
// Telegram chat id) belongs to that user. Everything in the product can keep
// calling `sendTextMessage(phoneNumber, body)` and this module decides which
// transport should carry the message.
//
// Explicit routes always win: a webhook-driven reply is bound to the channel it
// arrived on, so a Telegram conversation can never accidentally be answered on
// WhatsApp (or vice versa).

const config = require('../config/env');
const logger = require('../utils/logger');

const CHANNELS = Object.freeze({
  WHATSAPP: 'whatsapp',
  TELEGRAM: 'telegram',
});

const isTelegramChatId = (value) => /^-?\d{1,20}$/.test(String(value ?? '').trim());

const normalizeChannel = (value, fallback = config.defaultChannel || CHANNELS.WHATSAPP) => {
  const normalized = String(value || '').trim().toLowerCase();
  if (normalized === CHANNELS.TELEGRAM || normalized === CHANNELS.WHATSAPP) return normalized;
  return fallback;
};

const defaultChannel = () => normalizeChannel(config.defaultChannel);

/**
 * True when a notifier is known to speak WhatsApp. Replaces the old strict
 * identity comparison (`notify === sendTextMessage`) so channel-aware bound
 * notifiers keep WhatsApp-only affordances (interactive pickers, voice
 * receipts) without breaking Telegram.
 */
const isWhatsAppNotifier = (notify) => {
  if (!notify) return false;
  if (notify.channel === CHANNELS.WHATSAPP) return true;
  if (notify.channel === CHANNELS.TELEGRAM) return false;
  // An unbound notifier is the channel-aware router. WhatsApp is the only
  // channel with interactive pickers and voice receipts, so treat it as
  // WhatsApp when Telegram is not the deployment's preferred channel.
  return defaultChannel() !== CHANNELS.TELEGRAM;
};

const isTelegramNotifier = (notify) => Boolean(notify && notify.channel === CHANNELS.TELEGRAM);

const looksLikePhoneNumber = (value) => {
  const raw = String(value ?? '').trim();
  if (!raw) return false;
  if (raw.startsWith('+')) return true;
  // A bare digit string long enough to be an international number. Telegram
  // chat ids are normally shorter, and explicit Telegram sends always carry a
  // channel, so this heuristic only matters for background notifications.
  return /^\d{10,15}$/.test(raw);
};

const findPreferredIdentity = async (db, phoneNumber) => {
  if (!db?.user?.findUnique) return null;
  try {
    const user = await db.user.findUnique({
      where: { phoneNumber },
      select: {
        id: true,
        channelIdentities: {
          orderBy: { lastSeenAt: 'desc' },
          take: 1,
          select: { channel: true, externalId: true },
        },
      },
    });
    return user?.channelIdentities?.[0] || null;
  } catch (error) {
    logger.warn('channel_identity_lookup_failed', { message: error.message });
    return null;
  }
};

/**
 * Decide where a message should go.
 *
 * `recipient` may be:
 *   - a phone number ("+234...") or a Telegram chat id ("123456789")
 *   - an object: { channel, address } / { channel, chatId } / { to }
 *
 * Options:
 *   - channel: force a channel
 *   - prisma: database client to use for identity lookup
 */
const resolveOutboundRoute = async (recipient, { channel, prisma } = {}) => {
  const explicitChannel = channel ? normalizeChannel(channel) : null;
  const isObject = recipient && typeof recipient === 'object';
  const address = isObject
    ? (recipient.address ?? recipient.chatId ?? recipient.externalId ?? recipient.to ?? recipient.id)
    : recipient;

  if (explicitChannel) {
    return {
      channel: explicitChannel,
      address: String(address ?? '').trim(),
    };
  }

  if (isObject && recipient.channel) {
    return {
      channel: normalizeChannel(recipient.channel),
      address: String(address ?? '').trim(),
    };
  }

  const value = String(address ?? '').trim();
  if (!value) {
    throw new Error('A non-empty outbound recipient is required');
  }

  const telegramEnabled = Boolean(config.telegram?.enabled);

  // Numeric ids that are not E.164-shaped are Telegram chat ids.
  if (telegramEnabled && isTelegramChatId(value) && !looksLikePhoneNumber(value)) {
    return { channel: CHANNELS.TELEGRAM, address: value };
  }

  if (telegramEnabled) {
    const identity = await findPreferredIdentity(prisma || require('../common/prisma'), value);
    if (identity) {
      return {
        channel: normalizeChannel(identity.channel),
        address: identity.externalId,
      };
    }
  }

  // A phone number cannot be delivered to Telegram without a linked chat id.
  if (defaultChannel() === CHANNELS.TELEGRAM && telegramEnabled && !looksLikePhoneNumber(value)) {
    return { channel: CHANNELS.TELEGRAM, address: value };
  }

  return { channel: CHANNELS.WHATSAPP, address: value };
};

const dispatchText = async ({ channel, address, body, options = {} }) => {
  if (channel === CHANNELS.TELEGRAM) {
    const telegram = require('../telegram/telegram.client');
    return telegram.sendTextMessage(address, body, options);
  }

  const whatsapp = require('../services/whatsapp.service');
  // Test doubles (and older injections) may only expose `sendTextMessage`.
  // Prefer the raw WhatsApp transport when it exists to avoid routing loops.
  const send = whatsapp.sendWhatsAppTextMessage || whatsapp.sendTextMessage;
  return send(address, body, options);
};

/**
 * Build a notifier bound to one channel + address. The returned function keeps
 * the usual `(to, body, options)` signature so the assistant and background
 * jobs can use it interchangeably, but it always answers on the originating
 * channel regardless of the `to` argument (which is the phone identity).
 */
const createNotifier = ({ channel, address, phoneNumber, userId, prisma } = {}) => {
  const resolvedChannel = normalizeChannel(channel);
  const notify = async (to, body, options = {}) => {
    const target = resolvedChannel === CHANNELS.TELEGRAM
      ? (address || to)
      : (phoneNumber || address || to);
    const mergedOptions = {
      ...options,
      channel: resolvedChannel,
      ...(prisma ? { prisma } : {}),
      notification: options.notification
        ? { ...options.notification, channel: resolvedChannel, ...(userId && !options.notification.userId ? { userId } : {}) }
        : options.notification,
    };
    return dispatchText({
      channel: resolvedChannel,
      address: target,
      body,
      options: mergedOptions,
    });
  };

  notify.channel = resolvedChannel;
  notify.address = address;
  notify.phoneNumber = phoneNumber;
  notify.userId = userId;
  return notify;
};

/**
 * Send a text message to a recipient, resolving the channel when one was not
 * supplied. This is what `services/whatsapp.service.js#sendTextMessage` calls
 * after preserving WhatsApp-specific behaviour.
 */
const sendToRecipient = async (recipient, body, options = {}) => {
  const route = await resolveOutboundRoute(recipient, {
    channel: options.channel,
    prisma: options.prisma,
  });
  return dispatchText({ channel: route.channel, address: route.address, body, options });
};

module.exports = {
  CHANNELS,
  normalizeChannel,
  defaultChannel,
  isTelegramChatId,
  isWhatsAppNotifier,
  isTelegramNotifier,
  resolveOutboundRoute,
  createNotifier,
  dispatchText,
  sendToRecipient,
};
