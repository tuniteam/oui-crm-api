import { Contact, Organization } from '@prisma/client';
import { Db } from '@/prisma/prisma.types';
import { apiError } from '@/common/api-error';
import { ContactDto } from './dto/response-contact.dto';

/**
 * A contact may have a last name only (SPEC-23): an absent, empty or blank first name is stored
 * as null — one representation of "no first name", never an empty string.
 */
export function blankFirstNameToNull(value: unknown): unknown {
  return typeof value === 'string' && value.trim() === '' ? null : value;
}

/**
 * 404 CONTACT_NOT_FOUND for an unknown, deleted or other-project contact (no leak). The
 * organization comes along: the caller needs it for the geographic-access check.
 */
export async function getContactOrThrow(
  db: Db,
  contactId: string,
  projectId: string,
): Promise<Contact & { organization: Organization }> {
  const contact = await db.contact.findFirst({
    where: { id: contactId, projectId },
    include: { organization: true },
  });
  if (!contact) throw apiError.notFound('CONTACT_NOT_FOUND', contactId);
  return contact;
}

export function mapToContact(contact: Contact): ContactDto {
  return {
    id: contact.id,
    civility: contact.civility,
    firstName: contact.firstName,
    lastName: contact.lastName,
    role: contact.role,
    email: contact.email,
    phone: contact.phone,
    mobile: contact.mobile,
    isPrimary: contact.isPrimary,
    optOut: contact.optOut,
    notes: contact.notes,
    extractedFromNote: contact.extractedFromNote,
    updatedAt: contact.updatedAt,
  };
}
