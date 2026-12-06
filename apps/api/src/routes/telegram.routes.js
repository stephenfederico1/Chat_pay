'use strict';

const express = require('express');
const router = express.Router();
const verifyTelegramSecret = require('../middlewares/verifyTelegramSecret');
const telegramController = require('../controllers/telegramWebhook.controller');
const config = require('../config/env');
const { increment } = require('../observability/metrics');

router.use(express.json({ limit: '1mb' }));

// Registered with Telegram via setWebhook; the secret token header is checked
// before the update is parsed anywhere else.
router.post('/', verifyTelegramSecret, telegramController.handleUpdate);

// Small unauthenticated status probe so operators can confirm the route is
// mounted without exposing any bot credentials.
router.get('/health', (_req, res) => {
  res.status(200).json({
    status: config.telegram.enabled ? 'ok' : 'disabled',
    channel: 'telegram',
    botUsername: config.telegram.botUsername || null,
  });
});

router.use((err, _req, res, next) => {
  if (err.type === 'entity.too.large') {
    increment('chatpay_telegram_body_too_large_total');
    return res.status(413).json({ error: 'Request body too large' });
  }
  next(err);
});

module.exports = router;
