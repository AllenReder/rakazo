-- Unlinking a client ends its sessions, including when a bot is deleted.
ALTER TABLE "session" ADD COLUMN "telegramClientId" TEXT REFERENCES telegram_clients(id)
  ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX "session_telegramClientId_idx" ON "session" ("telegramClientId");

-- Session refresh is normally sliding. A Mini App launch has a fixed lifetime even when
-- another account signs into the same webview and replaces the session-only cookie setting.
CREATE FUNCTION keep_telegram_session_expiry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."expiresAt" := OLD."expiresAt";
  RETURN NEW;
END;
$$;
CREATE TRIGGER keep_telegram_session_expiry BEFORE UPDATE OF "expiresAt" ON "session"
  FOR EACH ROW WHEN (OLD."telegramClientId" IS NOT NULL AND NEW."expiresAt" > OLD."expiresAt")
  EXECUTE FUNCTION keep_telegram_session_expiry();
