import * as fs from 'node:fs';
import { EXIT_CODES, error, info, success, warn } from '@releasekit/core';
import { detectMonorepo } from '@releasekit/notes';
import { initVersionRecord, RELEASE_TOOLS, type ReleaseTool } from '@releasekit/version';
import { Command, Option } from 'commander';
import { runLabelsSync } from './labels-command.js';

const CI_GUIDE_URL = 'https://goosewobbler.github.io/releasekit/ci-setup';

const RECORD_FILE = 'releasekit.versions.json';

function printNextSteps(): void {
  info('');
  info('Next steps:');
  info(`  1. Review and commit the config and ${RECORD_FILE}`);
  info('  2. Create the labels ReleaseKit relies on:  releasekit labels sync');
  info('  3. Preview a release without publishing:     releasekit --dry-run');
  info(`  4. Wire up CI — see the setup guide:          ${CI_GUIDE_URL}`);
}

async function writeRecord(options: { from?: ReleaseTool; tagTemplate?: string }, hadConfig: boolean): Promise<void> {
  const result = await initVersionRecord({ ...options, hadReleaseKitConfig: hadConfig });
  if (result.written.length === 0 && result.skipped.length === 0) {
    info(`${RECORD_FILE} already has an entry for every package`);
    return;
  }
  success(`Wrote ${RECORD_FILE}${result.source ? ` from ${result.source} tags` : ''}`);
  for (const { name, version, tag } of result.written) {
    info(`  ${name}: ${version} (${tag})`);
  }
  for (const { name, reason } of result.skipped) {
    warn(`  ${name}: no entry, so it starts from its manifest: ${reason}`);
  }
}

export function createInitCommand(): Command {
  return new Command('init')
    .description(`Create a default releasekit.config.json, and ${RECORD_FILE} from the repo's release tags`)
    .option('-f, --force', 'Overwrite existing config')
    .addOption(
      new Option('--from <tool>', 'The release tool whose tags to read, where none or several are found').choices(
        RELEASE_TOOLS,
      ),
    )
    .option('--tag-template <template>', "The release tags' shape, in tagTemplate's syntax")
    .option('--labels', 'Also run `labels sync` to create the required GitHub labels (requires a GitHub token)', false)
    .action(async (options) => {
      const configPath = 'releasekit.config.json';
      const hadConfig = fs.existsSync(configPath);

      // Before the config step, so the record reads the tag settings of a config --force replaces.
      try {
        await writeRecord({ from: options.from, tagTemplate: options.tagTemplate }, hadConfig);
      } catch (err) {
        error(`Could not write ${RECORD_FILE}: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(EXIT_CODES.GENERAL_ERROR);
      }

      if (hadConfig && !options.force) {
        info(`Keeping the config at ${configPath}. Use --force to overwrite it.`);
      } else {
        let changelogMode: 'root' | 'packages' | 'both';
        try {
          const detected = detectMonorepo(process.cwd());
          changelogMode = detected.isMonorepo ? 'packages' : 'root';
          info(
            detected.isMonorepo
              ? 'Monorepo detected — using mode: packages'
              : 'Single-package repo detected — using mode: root',
          );
        } catch {
          changelogMode = 'root';
          info('Could not detect project type — using mode: root');
        }

        let packageName: string | undefined;
        try {
          const pkg = JSON.parse(fs.readFileSync('package.json', 'utf-8')) as { name?: string };
          packageName = pkg.name;
        } catch {
          // No package.json or unreadable: omit access.
        }
        const isScoped = packageName?.startsWith('@') ?? false;

        const defaultConfig = {
          $schema: 'https://goosewobbler.github.io/releasekit/schema.json',
          notes: {
            changelog: {
              mode: changelogMode,
            },
          },
          publish: {
            npm: {
              enabled: true,
              ...(isScoped ? { access: 'public' } : {}),
            },
          },
        };

        fs.writeFileSync(configPath, JSON.stringify(defaultConfig, null, 2), 'utf-8');
        success(`Created ${configPath}`);
      }

      // Opt-in so init stays a local generator unless the user asks for the remote label setup.
      if (options.labels) {
        try {
          await runLabelsSync({ config: undefined, projectDir: process.cwd() });
        } catch (err) {
          error(`Could not sync labels: ${err instanceof Error ? err.message : String(err)}`);
          info('Run `releasekit labels sync` once a GitHub token is available.');
        }
      }

      printNextSteps();
    });
}
