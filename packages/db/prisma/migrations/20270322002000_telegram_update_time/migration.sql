-- A week without updates can reset Telegram's sequence, even while the receiver is offline.
ALTER TABLE telegram_clients ADD COLUMN "offsetAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
