'use strict';

const crypto = require('crypto');
const config = require('../config/env');
const logger = require('../utils/logger');

const tokensMatch = (received, expected) => {
  if (!received || !expected) return false;
  const a = Buffer.from(String(received));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/**
 * Verify Telegram's webhook secret token.
 *
 * Telegram echoes the `secret_token` passed to setWebhook in the
 * `X-Telegram-Bot-Api-Secret-Token` header. Rejecting mismatches is what stops
 * anyone who knows the URL from forging updates and driving a user's wallet.
 *
 * Fail-closed in production. In development an unset secret only logs a warning
 * so local testing without a public webhook still works.
 */
const verifyTelegramSecret = (req, res, next) => {
  if (!config.telegram.enabled) {
    logger.warn('telegram_webhook_rejected', { reason: 'channel_disabled' });
    return res.sendStatus(403);
  }

  if (!config.telegram.webhookSecret) {
    if (config.isProduction) {
      logger.error('TELEGRAM_WEBHOOK_SECRET is not set in production — rejecting webhook POST.');
      return res.sendStatus(403);
    }
    logger.warn('TELEGRAM_WEBHOOK_SECRET is not set; skipping verification (development only).');
    return next();
  }

  const received = req.get('X-Telegram-Bot-Api-Secret-Token');
  if (!tokensMatch(received, config.telegram.webhookSecret)) {
    logger.warn('telegram_webhook_rejected', { reason: 'invalid_secret_token' });
    return res.sendStatus(403);
  }

  return next();
};

module.exports = verifyTelegramSecret;
module.exports.tokensMatch = tokensMatch;
