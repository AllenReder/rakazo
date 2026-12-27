-- Independent, opt-in clients. The previous release does not read these tables.
CREATE TABLE telegram_clients (
  id TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "botId" TEXT NOT NULL UNIQUE REFERENCES bots(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "telegramBotId" TEXT NOT NULL UNIQUE,
  username TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  "ownerId" TEXT,
  "ownerName" TEXT,
  "pairDigest" TEXT UNIQUE,
  "pairExpiresAt" TIMESTAMP(3),
  "candidateId" TEXT,
  "candidateName" TEXT,
  "offset" INTEGER NOT NULL DEFAULT 0,
  "lastError" TEXT,
  muted BOOLEAN NOT NULL DEFAULT false,
  detailed BOOLEAN NOT NULL DEFAULT true,
  voice TEXT NOT NULL DEFAULT 'off',
  language TEXT NOT NULL DEFAULT 'zh',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "telegram_clients_userId_idx" ON telegram_clients ("userId");
CREATE TABLE telegram_routes (
  id TEXT PRIMARY KEY,
  "clientId" TEXT NOT NULL REFERENCES telegram_clients(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "threadId" TEXT NOT NULL UNIQUE REFERENCES threads(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "chatId" TEXT NOT NULL,
  "groupId" TEXT UNIQUE,
  "clientIds" TEXT[] NOT NULL,
  cursor INTEGER NOT NULL,
  paused BOOLEAN NOT NULL DEFAULT false,
  UNIQUE ("clientId", "chatId")
);
CREATE INDEX "telegram_routes_chatId_idx" ON telegram_routes ("chatId");
CREATE TABLE telegram_receipts (
  "routeId" TEXT NOT NULL REFERENCES telegram_routes(id) ON DELETE CASCADE ON UPDATE CASCADE,
  key TEXT NOT NULL,
  "messageId" TEXT,
  "telegramId" INTEGER,
  digest TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("routeId", key)
);
CREATE INDEX "telegram_receipts_routeId_telegramId_idx" ON telegram_receipts ("routeId", "telegramId");
CREATE INDEX "telegram_receipts_routeId_messageId_idx" ON telegram_receipts ("routeId", "messageId");
CREATE TABLE telegram_actions (
  id TEXT PRIMARY KEY,
  "clientId" TEXT NOT NULL REFERENCES telegram_clients(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "chatId" TEXT NOT NULL,
  payload JSONB NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "telegram_actions_clientId_expiresAt_idx" ON telegram_actions ("clientId", "expiresAt");
ALTER TABLE telegram_clients ENABLE ROW LEVEL SECURITY;
CREATE POLICY telegram_clients_system ON telegram_clients USING ((SELECT app_rls_bypass()));
ALTER TABLE telegram_routes ENABLE ROW LEVEL SECURITY;
CREATE POLICY telegram_routes_system ON telegram_routes USING ((SELECT app_rls_bypass()));
ALTER TABLE telegram_receipts ENABLE ROW LEVEL SECURITY;
CREATE POLICY telegram_receipts_system ON telegram_receipts USING ((SELECT app_rls_bypass()));
ALTER TABLE telegram_actions ENABLE ROW LEVEL SECURITY;
CREATE POLICY telegram_actions_system ON telegram_actions USING ((SELECT app_rls_bypass()));
