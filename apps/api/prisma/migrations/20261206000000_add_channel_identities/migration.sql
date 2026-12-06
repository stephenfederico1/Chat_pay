-- Multi-channel messaging identities. Maps a provider-side identifier
-- (WhatsApp wa_id or Telegram chat id) to the phone-based ChatPay user that
-- owns the wallet, so the same wallet can be driven from either channel.
CREATE TABLE "ChannelIdentity" (
    "id" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "displayName" TEXT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ChannelIdentity_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ChannelIdentity_channel_externalId_key"
    ON "ChannelIdentity"("channel", "externalId");

CREATE INDEX "ChannelIdentity_userId_channel_idx"
    ON "ChannelIdentity"("userId", "channel");

CREATE INDEX "ChannelIdentity_channel_lastSeenAt_idx"
    ON "ChannelIdentity"("channel", "lastSeenAt");

ALTER TABLE "ChannelIdentity"
    ADD CONSTRAINT "ChannelIdentity_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
