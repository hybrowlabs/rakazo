-- Additive internal-mail policy. Existing accounts stay disabled.
ALTER TABLE "user" ADD COLUMN "botEmailInternalOrgId" TEXT;
ALTER TABLE "user" ADD COLUMN "botEmailLocalOnly" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "bots" ADD COLUMN "internalMailName" TEXT;
CREATE UNIQUE INDEX "bots_internalMailName_key" ON "bots"("internalMailName");

ALTER TABLE "bot_email_messages" ADD COLUMN "internalPeerBotId" TEXT;
ALTER TABLE "bot_email_messages" ADD COLUMN "internalOwnerId" TEXT;
ALTER TABLE "bot_email_messages" ADD COLUMN "internalOrgId" TEXT;
ALTER TABLE "bot_email_messages" ADD COLUMN "internalParentId" TEXT;
ALTER TABLE "bot_email_messages" ADD COLUMN "internalRevoked" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX "bot_email_messages_internal_scope_idx"
  ON "bot_email_messages"("internalOwnerId", "internalOrgId", "internalRevoked");
CREATE INDEX "bot_email_messages_space_revoked_idx"
  ON "bot_email_messages"("spaceId", "internalRevoked");

ALTER TABLE "bot_email_sends" ADD COLUMN "requestKey" TEXT;
CREATE INDEX "bot_email_sends_botId_requestKey_idx" ON "bot_email_sends"("botId", "requestKey");

-- Drop the sealed approval payload atomically, including on denial, expiry and cancellation.
-- Plain objects and connector envelopes from older workers are not changed.
CREATE FUNCTION clear_mail_approval() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  NEW.request := '{}'::jsonb;
  RETURN NEW;
END;
$$;
CREATE TRIGGER clear_mail_approval BEFORE UPDATE OF status ON "external_effects"
FOR EACH ROW WHEN (
  NEW.kind IN ('send_email', 'read_email', 'delete_email', 'claim_email_address')
  AND NEW.status NOT IN ('intended', 'approved') AND jsonb_typeof(NEW.request) = 'string'
) EXECUTE FUNCTION clear_mail_approval();

CREATE TABLE "bot_mail_smoke" (
  "id" TEXT NOT NULL,
  "ownerId" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "charterHash" TEXT NOT NULL,
  "botIds" TEXT[] NOT NULL,
  "spaceIds" TEXT[] NOT NULL,
  "virtualNames" TEXT[] NOT NULL,
  "approvalRef" TEXT NOT NULL,
  "step" INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "bot_mail_smoke_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "bot_mail_smoke_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "bot_mail_smoke_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "bot_mail_smoke_ownerId_idx" ON "bot_mail_smoke"("ownerId");
CREATE INDEX "bot_mail_smoke_organizationId_idx" ON "bot_mail_smoke"("organizationId");
CREATE INDEX "bot_mail_smoke_expiresAt_idx" ON "bot_mail_smoke"("expiresAt");
ALTER TABLE "bot_mail_smoke" ENABLE ROW LEVEL SECURITY;
CREATE POLICY bot_mail_smoke_system ON "bot_mail_smoke"
  USING ((SELECT app_rls_bypass()))
  WITH CHECK ((SELECT app_rls_bypass()));

CREATE OR REPLACE FUNCTION bot_internal_mail_name()
RETURNS text
LANGUAGE sql
VOLATILE
SET search_path = pg_catalog
AS $$ SELECT 'bot-' || replace(gen_random_uuid()::text, '-', '') $$;

CREATE OR REPLACE FUNCTION bot_internal_mail_on_bot_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
    NEW."userId" IS DISTINCT FROM OLD."userId" OR
    NEW."spaceId" IS DISTINCT FROM OLD."spaceId"
  ) THEN
    UPDATE public.bot_email_messages
      SET "internalRevoked" = true
      WHERE "internalRevoked" = false AND "internalOwnerId" IS NOT NULL
        AND "botId" = OLD.id;
    NEW."internalMailName" := NULL;
  END IF;
  IF NEW."archivedAt" IS NULL AND NEW."internalMailName" IS NULL AND EXISTS (
    SELECT 1 FROM public."user" u
    JOIN public.spaces s ON s."organizationId" = u."botEmailInternalOrgId"
    JOIN public.space_members sm ON sm."spaceId" = s.id AND sm."userId" = u.id
    JOIN public.member m ON m."organizationId" = s."organizationId" AND m."userId" = u.id
    WHERE u.id = NEW."userId" AND s.id = NEW."spaceId" AND u."emailVerified"
      AND u."deactivatedAt" IS NULL AND u."botEmailLocalOnly"
      AND s."pausedAt" IS NULL AND s."deletingAt" IS NULL
      AND sm.role = 'owner' AND m.role = 'owner'
  ) THEN
    NEW."internalMailName" := public.bot_internal_mail_name();
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER bot_internal_mail_bot_change
BEFORE INSERT OR UPDATE OF "userId", "spaceId", "archivedAt" ON "bots"
FOR EACH ROW EXECUTE FUNCTION bot_internal_mail_on_bot_change();

CREATE OR REPLACE FUNCTION bot_internal_mail_on_space_org_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW."organizationId" IS DISTINCT FROM OLD."organizationId" THEN
    UPDATE public.bot_email_messages
      SET "internalRevoked" = true
      WHERE "spaceId" = OLD.id AND "internalRevoked" = false AND "internalOwnerId" IS NOT NULL;
    UPDATE public.bots SET "internalMailName" = NULL
      WHERE "spaceId" = OLD.id AND "internalMailName" IS NOT NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER bot_internal_mail_space_org_change
BEFORE UPDATE OF "organizationId" ON "spaces"
FOR EACH ROW EXECUTE FUNCTION bot_internal_mail_on_space_org_change();
