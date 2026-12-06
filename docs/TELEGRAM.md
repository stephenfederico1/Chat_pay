# Telegram Channel

ChatPay runs WhatsApp and Telegram side by side over one phone-based wallet.
This document covers the Telegram setup, the linking flow, and the routing
rules an operator needs to know.

## What is supported

- Private text chats with the same intents as WhatsApp (`send`, `balance`,
  `receive`, `history`, `help`, ...).
- Voice notes: downloaded with `getFile`, then transcribed and speaker-verified
  by the same voice pipeline WhatsApp uses.
- Captioned photos/documents are treated as a text command; media itself is
  not parsed.
- Inline callback buttons (`callback_query`) map to the same command strings as
  WhatsApp interactive replies.
- Group chats, channel posts and edited messages are ignored.

Telegram has no 24-hour customer-care window, so free-form replies are always
allowed. WhatsApp template fallback logic never runs on the Telegram path.

## Configuration

```env
TELEGRAM_BOT_TOKEN=123456:ABC...
TELEGRAM_WEBHOOK_SECRET=<openssl rand -hex 32>
TELEGRAM_BOT_USERNAME=ChatPayBot
# Optional
TELEGRAM_API_BASE_URL=https://api.telegram.org
TELEGRAM_TIMEOUT_MS=10000
TELEGRAM_SEND_MAX_RETRIES=2
TELEGRAM_SEND_RETRY_BASE_DELAY_MS=300
TELEGRAM_MAX_MESSAGE_LENGTH=4000

# Channel selection
WHATSAPP_ENABLED=true
DEFAULT_CHANNEL=whatsapp   # or "telegram"
```

- A non-empty `TELEGRAM_BOT_TOKEN` enables the channel automatically. Set
  `TELEGRAM_ENABLED=true|false` to override detection.
- `TELEGRAM_WEBHOOK_SECRET` is required in production and must be at least 16
  characters. The API rejects every webhook POST when it is missing in
  production.
- `WHATSAPP_ENABLED=false` runs a Telegram-only deployment. Startup fails if
  both channels are disabled.
- `DEFAULT_CHANNEL` only decides where **background** notifications go when a
  customer has no linked chat. An explicit channel or a `ChannelIdentity`
  always wins.

## Create the bot

1. Open [@BotFather](https://t.me/BotFather), run `/newbot`, and copy the token.
2. Put the token in `TELEGRAM_BOT_TOKEN`.
3. Give the bot a public handle and set `TELEGRAM_BOT_USERNAME` (without `@`).

The API exposes a small probe to confirm the channel is mounted:

```bash
curl https://<api-host>/webhook/telegram/health
# { "status": "ok", "channel": "telegram", "botUsername": "ChatPayBot" }
```

It returns `status: "disabled"` when no token is configured, and never exposes
the token or webhook secret.

## Register the webhook

The webhook route is `POST /webhook/telegram`. Register it with Telegram using
the same secret the API expects:

```bash
curl -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
  -H 'Content-Type: application/json' \
  -d '{
    "url": "https://<api-host>/webhook/telegram",
    "secret_token": "'"${TELEGRAM_WEBHOOK_SECRET}"'",
    "allowed_updates": ["message", "callback_query"]
  }'
```

Telegram echoes the secret in the `X-Telegram-Bot-Api-Secret-Token` header on
every request. `verifyTelegramSecret` compares it in constant time and returns
`403` on a mismatch. In development an unset secret only logs a warning so a
local tunnel can be used without extra setup.

If you rotate the secret, call `setWebhook` again with the new value and restart
the API with the same `TELEGRAM_WEBHOOK_SECRET`.

## Phone linking

Every wallet is keyed to `User.phoneNumber`. Telegram does not expose a phone
number on its own, so the first conversation asks the customer to share it with
Telegram's contact button.

1. A new chat receives a prompt with a `request_contact` keyboard.
2. When the customer taps **Share my phone number**, Telegram sends a `contact`
   object. ChatPay accepts it only when `contact.user_id === message.from.id`,
   which proves the number belongs to the sending account. A forwarded or
   manually typed contact card is rejected.
3. The number is canonicalised to E.164 and matched to an existing user. If the
   customer already uses ChatPay on WhatsApp, the same wallet is linked; if not,
   a new phone-based user is created.
4. A `ChannelIdentity` row maps `(telegram, <chat id>)` to that user. Later
   messages skip the prompt.

Contact verification is intentionally strict: accepting a contact card that the
sender does not own would let anyone claim another person's wallet.

## Routing

- Replies from an inbound job are bound to the originating channel and chat id,
  so a Telegram conversation is always answered on Telegram — even if the same
  customer has a WhatsApp identity too.
- Messages sent by background code with only a phone number resolve through the
  user's most recently used `ChannelIdentity`.
- If no identity exists, the message goes to WhatsApp unless
  `DEFAULT_CHANNEL=telegram`.

## Delivery and idempotency

- Updates are deduplicated by `update_id` using the `ProcessedMessage` table
  (`telegram:<update_id>`), so Telegram redelivery cannot double-send.
- Accepted updates are queued on `telegram-inbound` with per-chat ordering.
- Sends are chunked at `TELEGRAM_MAX_MESSAGE_LENGTH` (Telegram's hard limit is
  4096 characters) and retried on `429`/`5xx` with exponential backoff.
- Financial and compliance notifications are written to the `Notification`
  outbox with `channel = "telegram"` before the provider call, matching the
  WhatsApp durability guarantees.

## Local development

Telegram needs a public HTTPS URL. Use a tunnel (for example
`ngrok http 3002` or `cloudflared tunnel`) and register the tunnel URL with
`setWebhook`. Without a tunnel the API still starts and the health probe
reports `ok`; only inbound updates will be missing.

Redis is optional for local development. Without it, jobs run in-process via
the queue inline fallback and a warning is logged. Production requires
`REDIS_URL`.

## Commands

`/start` and `/menu` open the assistant. Other commands are mapped to the same
intents as WhatsApp:

| Telegram | Intent |
| --- | --- |
| `/help` | help |
| `/balance` | balance |
| `/receive` | receive |
| `/history` | history |

Any other text (including `send 5 XLM to Ada`) is passed to the assistant
unchanged. Commands with a bot suffix, such as `/start@ChatPayBot`, are
normalised before processing.
