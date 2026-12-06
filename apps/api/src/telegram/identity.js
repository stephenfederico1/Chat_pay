'use strict';

// Telegram identity linking for ChatPay.
//
// Every wallet is keyed to a phone number (`User.phoneNumber`). Telegram users
// do not expose a phone number, so the first conversation asks them to share it
// with Telegram's contact button. Telegram only sets `contact.user_id` when the
// number belongs to the sending account, which is what makes this safe: a
// forwarded/arbitrary contact card is rejected rather than trusted.
//
// Once linked, `ChannelIdentity` maps the chat id to the existing phone-based
// user, so a WhatsApp customer who shares the same number lands on the same
// wallet from Telegram.

const logger = require('../utils/logger');
const { canonicalizePhoneNumber } = require('../utils/validators');

const CHANNEL = 'telegram';

const getPrisma = () => require('../common/prisma');

const PHONE_PROMPT =
  'Welcome to ChatPay 👋\n\n'
  + 'To open your wallet I need to confirm your phone number. Tap the button below to share it — '
  + 'Telegram will only share the number attached to your own account.\n\n'
  + 'If you already use ChatPay on WhatsApp, use that same number and you will keep the same wallet.';

const phoneKeyboard = {
  keyboard: [[{ text: '📱 Share my phone number', request_contact: true }]],
  resize_keyboard: true,
  one_time_keyboard: true,
};

const removeKeyboard = { remove_keyboard: true };

/**
 * Look up the Telegram identity for a chat.
 * Returns null when the chat has not linked a phone number yet.
 */
const getIdentity = async (chatId, { db = getPrisma() } = {}) => {
  if (!db?.channelIdentity?.findUnique) return null;
  return db.channelIdentity.findUnique({
    where: { channel_externalId: { channel: CHANNEL, externalId: String(chatId) } },
    include: { user: true },
  });
};

/** Refresh the last-seen timestamp without failing the message flow. */
const touchIdentity = async (chatId, { db = getPrisma(), displayName = null } = {}) => {
  if (!db?.channelIdentity?.updateMany) return;
  try {
    await db.channelIdentity.updateMany({
      where: { channel: CHANNEL, externalId: String(chatId) },
      data: {
        lastSeenAt: new Date(),
        ...(displayName ? { displayName } : {}),
      },
    });
  } catch (error) {
    logger.warn('telegram_identity_touch_failed', { message: error.message });
  }
};

/**
 * Link a chat to the phone-based user.
 *
 * @returns {{ok: true, user: object, identity: object, createdUser: boolean}
 *   | {ok: false, reason: 'missing_phone'|'not_self_shared'|'invalid_phone'}}
 */
const linkPhoneToChat = async ({
  chatId,
  fromUserId,
  contact,
  displayName = null,
  username = null,
  db = getPrisma(),
} = {}) => {
  const externalId = String(chatId ?? '').trim();
  if (!externalId) return { ok: false, reason: 'missing_chat' };

  const rawPhone = contact?.phone_number;
  if (!rawPhone) return { ok: false, reason: 'missing_phone' };

  // A contact card is only proof of ownership when Telegram says it belongs to
  // the sender. Without this check anyone could type a victim's number.
  if (contact.user_id == null || String(contact.user_id) !== String(fromUserId)) {
    return { ok: false, reason: 'not_self_shared' };
  }

  let phoneNumber;
  try {
    phoneNumber = canonicalizePhoneNumber(rawPhone);
  } catch (_error) {
    return { ok: false, reason: 'invalid_phone' };
  }

  let user = await db.user.findUnique({ where: { phoneNumber } });
  let createdUser = false;
  if (!user) {
    user = await db.user.create({
      data: { phoneNumber, whatsappName: displayName || null },
    });
    createdUser = true;
  }

  const metadata = {
    telegramUserId: String(fromUserId),
    ...(username ? { username } : {}),
  };

  const identity = await db.channelIdentity.upsert({
    where: { channel_externalId: { channel: CHANNEL, externalId } },
    update: {
      userId: user.id,
      displayName: displayName || null,
      metadata,
      lastSeenAt: new Date(),
    },
    create: {
      channel: CHANNEL,
      externalId,
      userId: user.id,
      displayName: displayName || null,
      metadata,
      lastSeenAt: new Date(),
    },
  });

  logger.info('telegram_identity_linked', { userId: user.id, createdUser });
  return { ok: true, user, identity, createdUser };
};

const sendPhonePrompt = async (chatId, telegram = require('./telegram.client')) => {
  return telegram.sendTextMessage(chatId, PHONE_PROMPT, { replyMarkup: phoneKeyboard });
};

const sendLinkedConfirmation = async (chatId, { createdUser = false } = {}, telegram = require('./telegram.client')) => {
  const text = createdUser
    ? 'Phone confirmed — your ChatPay wallet is ready. 🎉'
    : 'Phone confirmed — I found your existing ChatPay account. 👋';
  return telegram.sendTextMessage(chatId, text, { replyMarkup: removeKeyboard });
};

const rejectPhoneShare = async (chatId, reason, telegram = require('./telegram.client')) => {
  const text = reason === 'invalid_phone'
    ? 'That number does not look valid. Please try sharing it again from Telegram.'
    : 'Please use Telegram’s “Share my phone number” button so I can verify the number belongs to you.';
  return telegram.sendTextMessage(chatId, text, { replyMarkup: phoneKeyboard });
};

module.exports = {
  CHANNEL,
  PHONE_PROMPT,
  phoneKeyboard,
  removeKeyboard,
  getIdentity,
  touchIdentity,
  linkPhoneToChat,
  sendPhonePrompt,
  sendLinkedConfirmation,
  rejectPhoneShare,
};
