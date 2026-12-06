const express = require('express');
const router = express.Router();
const verifyWebhook = require('../middlewares/verifyWebhook');
const verifyWhatsappSignature = require('../middlewares/verifyWhatsappSignature');
const webhookController = require('../controllers/webhook.controller');
const { createSep24WebhookHandler } = require('../jobs/sep24Poll.job');
const { validateExternalPayload } = require('../common/validation');
const { increment } = require('../observability/metrics');
const config = require('../config/env');
const logger = require('../utils/logger');

// A Telegram-only deployment sets WHATSAPP_ENABLED=false. Keep the WhatsApp
// webhook closed rather than silently continuing to serve Meta traffic.
const requireWhatsAppEnabled = (req, res, next) => {
  if (config.whatsapp?.enabled === false) {
    logger.warn('whatsapp_webhook_rejected', { reason: 'channel_disabled' });
    return res.sendStatus(403);
  }
  return next();
};

// Parse JSON bodies with a size limit, preserving the raw request body for signature verification.
router.use(
  express.json({
    limit: '1mb',
    verify: (req, res, buf) => {
      req.rawBody = buf.toString();
    },
  })
);

// Middleware to enforce an execution timeout for requests.
function requestTimeout(milliseconds) {
  return (req, res, next) => {
    const timer = setTimeout(() => {
      const err = new Error('Request timed out');
      err.status = 408;
      err.code = 'REQUEST_TIMEOUT';
      next(err);
    }, milliseconds);

    res.once('finish', () => clearTimeout(timer));
    next();
  };
}

// GET endpoint for webhook verification (WhatsApp).
router.get('/', requireWhatsAppEnabled, verifyWebhook, (req, res) => {
  res.status(200).send(req.query['hub.challenge']);
});

// POST endpoint for incoming messages.
// Enforce a 30-second timeout, verify the WhatsApp signature, then validate the
// wire-format schema before processing (#321).
router.post(
  '/',
  requestTimeout(30000),
  requireWhatsAppEnabled,
  verifyWhatsappSignature,
  validateExternalPayload('whatsapp.message'),
  webhookController.handleIncomingMessage,
);

// POST endpoint for anchor SEP-24 transaction status callbacks.
router.post(
  '/sep24',
  requestTimeout(30000),
  createSep24WebhookHandler(),
);

// Handle errors from body parsing and request timeouts gracefully.
router.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') {
    increment('chatpay_webhook_body_too_large_total');
    return res.status(413).json({ error: 'Request body too large' });
  }

  if (err.code === 'REQUEST_TIMEOUT') {
    increment('chatpay_webhook_timeout_total');
    return res.status(err.status).json({ error: 'Request timed out' });
  }

  next(err);
});

module.exports = router;
