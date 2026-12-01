-- 005_crm_deal_contacts.sql - several contacts on one deal, each with a role.
--
-- A deal is a membership on a pipeline list. Its organisation has many
-- contacts, and closing it can take several of them: the gatekeeper, the
-- department head, IT, the accountant. crm_deal_contacts links contacts to a
-- membership with the role that person plays in that deal. The role sits on
-- the link, not the contact, because one person can play different roles in
-- different deals.
--
-- crm_memberships.contact_id stays as the deal's primary contact so older
-- readers keep working. Triggers keep the two in step whoever writes:
--   - setting crm_memberships.contact_id makes that contact the one primary
--     link row (adding the link, role 'other', when there is none);
--   - deleting a contact who is a deal's primary hands the deal to its next
--     linked contact (or leaves it with none when it has an organisation)
--     instead of letting the contact_id cascade delete the whole deal.
-- To change the primary, update crm_memberships.contact_id; the trigger moves
-- the flag. Event lists get link rows too, so a list later given stages
-- already has them.
--
-- Additive only, and safe to run twice.

CREATE TABLE IF NOT EXISTS crm_deal_contacts (
    membership_id  BIGINT      NOT NULL REFERENCES crm_memberships (id) ON DELETE CASCADE,
    contact_id     BIGINT      NOT NULL REFERENCES crm_contacts (id) ON DELETE CASCADE,
    role           TEXT        NOT NULL DEFAULT 'other'
                               CHECK (role IN ('champion', 'decision_maker', 'budget_owner', 'technical',
                                               'gatekeeper', 'finance', 'legal', 'user', 'other')),
    is_primary     BOOLEAN     NOT NULL DEFAULT FALSE,
    notes          TEXT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (membership_id, contact_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_crm_deal_contacts_primary
    ON crm_deal_contacts (membership_id) WHERE is_primary;
CREATE INDEX IF NOT EXISTS ix_crm_deal_contacts_contact ON crm_deal_contacts (contact_id);

CREATE OR REPLACE FUNCTION crm_deal_primary_sync() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.contact_id IS NOT DISTINCT FROM OLD.contact_id THEN
        RETURN NULL;
    END IF;
    UPDATE crm_deal_contacts SET is_primary = FALSE
     WHERE membership_id = NEW.id AND is_primary AND contact_id IS DISTINCT FROM NEW.contact_id;
    IF NEW.contact_id IS NOT NULL THEN
        INSERT INTO crm_deal_contacts (membership_id, contact_id, is_primary)
        VALUES (NEW.id, NEW.contact_id, TRUE)
        ON CONFLICT (membership_id, contact_id) DO UPDATE SET is_primary = TRUE
         WHERE NOT crm_deal_contacts.is_primary;
    END IF;
    RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS crm_memberships_primary_sync ON crm_memberships;
CREATE TRIGGER crm_memberships_primary_sync
    AFTER INSERT OR UPDATE OF contact_id ON crm_memberships
    FOR EACH ROW EXECUTE FUNCTION crm_deal_primary_sync();

-- The next primary is the earliest linked contact who is not already some
-- other membership's contact on the same list (UNIQUE (list_id, contact_id)).
-- With none, a deal with an organisation keeps going with no primary; one
-- without is left to the cascade, as before.
CREATE OR REPLACE FUNCTION crm_contact_handover() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    r    RECORD;
    nxt  BIGINT;
BEGIN
    FOR r IN SELECT id, list_id, org_id FROM crm_memberships WHERE contact_id = OLD.id LOOP
        SELECT d.contact_id INTO nxt FROM crm_deal_contacts d
         WHERE d.membership_id = r.id AND d.contact_id <> OLD.id
           AND NOT EXISTS (SELECT 1 FROM crm_memberships x WHERE x.list_id = r.list_id AND x.contact_id = d.contact_id)
         ORDER BY d.created_at, d.contact_id LIMIT 1;
        IF nxt IS NOT NULL OR r.org_id IS NOT NULL THEN
            UPDATE crm_memberships SET contact_id = nxt, updated_at = NOW() WHERE id = r.id;
        END IF;
    END LOOP;
    RETURN OLD;
END $$;

DROP TRIGGER IF EXISTS crm_contacts_handover ON crm_contacts;
CREATE TRIGGER crm_contacts_handover
    BEFORE DELETE ON crm_contacts
    FOR EACH ROW EXECUTE FUNCTION crm_contact_handover();

INSERT INTO crm_deal_contacts (membership_id, contact_id, role, is_primary)
SELECT id, contact_id, 'other', TRUE FROM crm_memberships WHERE contact_id IS NOT NULL
ON CONFLICT (membership_id, contact_id) DO NOTHING;
