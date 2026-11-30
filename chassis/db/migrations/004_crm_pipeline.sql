-- 004_crm_pipeline.sql - organisations, pipeline lists and a suppression list.
--
-- A pipeline is a crm_lists row with stages. Each target on it is a
-- membership that points at an organisation, a contact, or both; the stage,
-- owner and next step live on the membership, like status does for an event.
-- Event lists (stages NULL) keep their status column and behave as before.
--
-- crm_suppressions is the one do-not-contact list every outreach tool checks
-- before it drafts anything. It has no foreign key, so a suppression outlives
-- the contact it came from.
--
-- Additive only, and safe to run twice: every statement is guarded.

CREATE TABLE IF NOT EXISTS crm_orgs (
    id          BIGSERIAL   PRIMARY KEY,
    name        TEXT        NOT NULL CHECK (btrim(name) <> ''),
    -- Lowercase, no www. NULL for an informal group with no domain of its own.
    domain      TEXT        CHECK (domain IS NULL OR (domain = lower(domain) AND btrim(domain) <> '')),
    website     TEXT,
    notes       TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_crm_orgs_domain ON crm_orgs (domain) WHERE domain IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_crm_orgs_name ON crm_orgs (lower(name));

ALTER TABLE crm_contacts
    ADD COLUMN IF NOT EXISTS org_id BIGINT REFERENCES crm_orgs (id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS ix_crm_contacts_org ON crm_contacts (org_id) WHERE org_id IS NOT NULL;

-- NULL: an event list. A list of names: a pipeline, in board order.
ALTER TABLE crm_lists
    ADD COLUMN IF NOT EXISTS stages TEXT[];

ALTER TABLE crm_memberships
    ALTER COLUMN contact_id DROP NOT NULL,
    ADD COLUMN IF NOT EXISTS org_id       BIGINT REFERENCES crm_orgs (id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS stage        TEXT,
    ADD COLUMN IF NOT EXISTS owner        TEXT,
    ADD COLUMN IF NOT EXISTS next_step    TEXT,
    ADD COLUMN IF NOT EXISTS next_step_on DATE;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_memberships_who') THEN
        ALTER TABLE crm_memberships
            ADD CONSTRAINT crm_memberships_who CHECK (contact_id IS NOT NULL OR org_id IS NOT NULL);
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS ux_crm_memberships_org
    ON crm_memberships (list_id, org_id) WHERE org_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_crm_memberships_next
    ON crm_memberships (next_step_on) WHERE next_step_on IS NOT NULL;

CREATE TABLE IF NOT EXISTS crm_suppressions (
    id          BIGSERIAL   PRIMARY KEY,
    address     TEXT        CHECK (address IS NULL OR address = lower(address)),
    domain      TEXT        CHECK (domain IS NULL OR domain = lower(domain)),
    reason      TEXT        NOT NULL CHECK (reason IN ('opt_out', 'bounce', 'complaint', 'manual')),
    note        TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (address IS NOT NULL OR domain IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_crm_supp_address ON crm_suppressions (address) WHERE address IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_crm_supp_domain  ON crm_suppressions (domain)  WHERE domain IS NOT NULL;
