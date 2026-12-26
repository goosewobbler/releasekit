// Separate from the index, so importing core doesn't load zod.
import { z } from 'zod';

export const VersionChangelogEntrySchema = z.looseObject({
  id: z.string().optional(),
  type: z.string(),
  description: z.string(),
  issueIds: z.array(z.string()).optional(),
  prNumber: z.string().optional(),
  scope: z.string().optional(),
  packageScope: z.string().optional(),
  primaries: z.array(z.string()).optional(),
  originalType: z.string().optional(),
  breaking: z.boolean().optional(),
  sharedPackage: z.boolean().optional(),
});

export const VersionPackageChangelogSchema = z.looseObject({
  packageName: z.string(),
  version: z.string(),
  previousVersion: z.string().nullable(),
  revisionRange: z.string(),
  repoUrl: z.string().nullable(),
  entries: z.array(VersionChangelogEntrySchema),
  tag: z.string().optional(),
  sharedPackageEntries: z.array(VersionChangelogEntrySchema).optional(),
  bundled: z.array(z.looseObject({ packageName: z.string(), versions: z.array(z.string()) })).optional(),
});

const VersionPackageUpdateSchema = z.looseObject({
  packageName: z.string(),
  newVersion: z.string(),
  filePath: z.string(),
  files: z.array(z.string()).optional(),
  tag: z.string().optional(),
});

/** The `VersionOutput` fields publish relies on; others pass through unchecked. */
export const VersionOutputSchema = z.looseObject({
  dryRun: z.boolean(),
  updates: z.array(VersionPackageUpdateSchema),
  changelogs: z.array(VersionPackageChangelogSchema),
  sharedEntries: z.array(VersionChangelogEntrySchema).optional(),
  bundledReleases: z
    .array(
      z.looseObject({
        packageName: z.string(),
        version: z.string(),
        tag: z.string().optional(),
        entries: z.array(VersionChangelogEntrySchema),
      }),
    )
    .optional(),
  commitMessage: z.string().optional(),
  tags: z.array(z.string()),
  additionalFiles: z.array(z.string()).optional(),
});
