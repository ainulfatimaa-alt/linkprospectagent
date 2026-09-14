import { z } from 'zod';
import { normalizeLinkedInProfileUrl } from '../utils/linkedin-url';

const shortText = z.string().trim().max(200).default('');
const notesText = z.string().trim().max(5000).default('');

/** Prospect lifecycle. Send state lives on the message row; this is the coarse pipeline position. */
export const ProspectStatusSchema = z.enum(['new', 'queued', 'messaged', 'replied', 'qualified', 'disqualified', 'archived']);
export type ProspectStatus = z.infer<typeof ProspectStatusSchema>;

export const ProspectSourceSchema = z.enum(['manual', 'csv', 'intelligence', 'connection']);
export type ProspectSource = z.infer<typeof ProspectSourceSchema>;

/** Validates and normalises a LinkedIn profile URL as part of the schema. */
export const LinkedInProfileUrlSchema = z
  .string()
  .trim()
  .min(1, 'LinkedIn profile URL is required.')
  .max(500)
  .transform((value, ctx) => {
    const result = normalizeLinkedInProfileUrl(value);
    if (!result.ok) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: result.message });
      return z.NEVER;
    }
    return result.value.url;
  });

/** Input accepted from the UI / CSV importer to create a prospect. */
export const ProspectCreateSchema = z
  .object({
    linkedinProfileUrl: LinkedInProfileUrlSchema,
    firstName: shortText,
    lastName: shortText,
    fullName: shortText,
    companyName: shortText,
    jobTitle: shortText,
    industry: shortText,
    location: shortText,
    notes: notesText,
    source: ProspectSourceSchema.default('manual')
  })
  .strict();
export type ProspectCreateInput = z.input<typeof ProspectCreateSchema>;
export type ProspectCreate = z.output<typeof ProspectCreateSchema>;

/** Editable fields after creation. The profile URL is immutable (it is the identity). */
export const ProspectUpdateSchema = z
  .object({
    firstName: shortText.optional(),
    lastName: shortText.optional(),
    fullName: shortText.optional(),
    companyName: shortText.optional(),
    jobTitle: shortText.optional(),
    industry: shortText.optional(),
    location: shortText.optional(),
    notes: notesText.optional(),
    status: z.enum(['archived', 'disqualified', 'new']).optional()
  })
  .strict();
export type ProspectUpdate = z.infer<typeof ProspectUpdateSchema>;

export const ProspectIdSchema = z.object({ prospectId: z.number().int().positive() }).strict();

export const ProspectListQuerySchema = z
  .object({
    limit: z.number().int().min(1).max(500).default(200),
    offset: z.number().int().min(0).default(0),
    status: ProspectStatusSchema.optional(),
    search: z.string().trim().max(200).optional()
  })
  .strict();
export type ProspectListQuery = z.infer<typeof ProspectListQuerySchema>;

/** CSV text is read in the renderer with the File API and sent as a string; no filesystem access crosses IPC. */
export const CsvImportSchema = z
  .object({
    csvText: z.string().min(1, 'The CSV file is empty.').max(5_000_000, 'CSV files over 5 MB are not supported.'),
    fileName: z.string().trim().max(260).optional()
  })
  .strict();
export type CsvImportInput = z.infer<typeof CsvImportSchema>;
