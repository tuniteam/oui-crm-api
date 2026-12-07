-- SPEC-23: the first name of a contact is optional. One representation of "no first name": NULL.
ALTER TABLE "contacts" ALTER COLUMN "first_name" DROP NOT NULL;

-- Contacts already stored without a first name (OUICRM import wrote '') become NULL.
UPDATE "contacts" SET "first_name" = NULL WHERE btrim("first_name") = '';
