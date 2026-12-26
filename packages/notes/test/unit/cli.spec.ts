import * as fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs');
vi.mock('@releasekit/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@releasekit/config')>()),
  loadConfig: vi.fn(),
  saveAuth: vi.fn(),
}));
vi.mock('../../src/core/pipeline.js');
vi.mock('../../src/input/version-output.js');
vi.mock('@releasekit/core');

import { loadConfig } from '@releasekit/config';
import { warn } from '@releasekit/core';
import { createNotesCommand } from '../../src/cli.js';
import { runPipeline } from '../../src/core/pipeline.js';
import { parseVersionOutput } from '../../src/input/version-output.js';

describe('createNotesCommand', () => {
  beforeEach(() => {
    vi.mocked(runPipeline).mockResolvedValue({ packageNotes: {}, files: [] });
    vi.mocked(loadConfig).mockReturnValue({} as never);
    vi.mocked(fs.readFileSync).mockImplementation(() => '{"packages": []}' as never);
    vi.mocked(parseVersionOutput).mockReturnValue({ source: 'version', packages: [] });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('generate command', () => {
    it('should pass empty config when no config file exists and no flags set', async () => {
      vi.mocked(loadConfig).mockReturnValue(undefined as never);

      await createNotesCommand().parse(['node', 'test', 'generate', '-i', 'input.json']);

      expect(runPipeline).toHaveBeenCalledWith(expect.anything(), {}, false);
    });

    it('should pass on which packages get their own GitHub release', async () => {
      const githubRelease = { enabled: true, perPackage: true, skipPackages: ['lib'] };
      vi.mocked(loadConfig).mockReturnValue({ publish: { githubRelease } } as never);

      await createNotesCommand().parse(['node', 'test', 'generate', '-i', 'input.json']);

      expect(runPipeline).toHaveBeenCalledWith(expect.anything(), { githubRelease }, false);
    });

    it('should disable changelog with --no-changelog', async () => {
      vi.mocked(loadConfig).mockReturnValue(undefined as never);

      await createNotesCommand().parse(['node', 'test', 'generate', '-i', 'input.json', '--no-changelog']);

      expect(runPipeline).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ changelog: false }), false);
    });

    it('should set changelog mode with --changelog-mode', async () => {
      vi.mocked(loadConfig).mockReturnValue(undefined as never);

      await createNotesCommand().parse(['node', 'test', 'generate', '-i', 'input.json', '--changelog-mode', 'root']);

      expect(runPipeline).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ changelog: expect.objectContaining({ mode: 'root' }) }),
        false,
      );
    });

    it('should set release notes file output with --release-notes-dir', async () => {
      vi.mocked(loadConfig).mockReturnValue(undefined as never);

      await createNotesCommand().parse([
        'node',
        'test',
        'generate',
        '-i',
        'input.json',
        '--release-notes-dir',
        'release-notes',
      ]);

      expect(runPipeline).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ releaseNotes: expect.objectContaining({ file: { dir: 'release-notes' } }) }),
        false,
      );
    });

    it('should keep changelog disabled when --no-changelog and --template are combined', async () => {
      vi.mocked(loadConfig).mockReturnValue(undefined as never);

      await createNotesCommand().parse([
        'node',
        'test',
        'generate',
        '-i',
        'input.json',
        '--no-changelog',
        '--template',
        'my-template',
      ]);

      expect(runPipeline).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ changelog: false }), false);
    });

    it('should keep changelog disabled when --no-changelog and --engine are combined', async () => {
      vi.mocked(loadConfig).mockReturnValue(undefined as never);

      await createNotesCommand().parse([
        'node',
        'test',
        'generate',
        '-i',
        'input.json',
        '--no-changelog',
        '--engine',
        'handlebars',
      ]);

      expect(runPipeline).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ changelog: false }), false);
    });

    it('should keep releaseNotes disabled when --no-release-notes and --llm-provider are combined', async () => {
      vi.mocked(loadConfig).mockReturnValue(undefined as never);

      await createNotesCommand().parse([
        'node',
        'test',
        'generate',
        '-i',
        'input.json',
        '--no-release-notes',
        '--llm-provider',
        'anthropic',
      ]);

      expect(runPipeline).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ releaseNotes: false }),
        false,
      );
    });

    it('should warn when --llm-* flags are ignored due to --no-release-notes', async () => {
      vi.mocked(loadConfig).mockReturnValue(undefined as never);

      await createNotesCommand().parse([
        'node',
        'test',
        'generate',
        '-i',
        'input.json',
        '--no-release-notes',
        '--llm-provider',
        'anthropic',
      ]);

      expect(vi.mocked(warn)).toHaveBeenCalledWith(expect.stringContaining('--llm-*'));
      expect(vi.mocked(warn)).toHaveBeenCalledWith(expect.stringContaining('--no-release-notes'));
    });

    it('should skip the LLM when the run writes no release notes', async () => {
      await createNotesCommand().parseAsync([
        'node',
        'test',
        'generate',
        '-i',
        'input.json',
        '--llm-provider',
        'openai',
        '--llm-model',
        'm',
        '--llm-tasks',
        'enhance',
      ]);

      expect(vi.mocked(warn)).toHaveBeenCalledWith(expect.stringContaining('--release-notes-dir'));
      expect(vi.mocked(runPipeline).mock.calls[0]?.[1].releaseNotes).toMatchObject({ llm: undefined });
    });

    it('should keep the LLM when the run writes release notes', async () => {
      await createNotesCommand().parseAsync([
        'node',
        'test',
        'generate',
        '-i',
        'input.json',
        '--llm-provider',
        'openai',
        '--llm-model',
        'm',
        '--llm-tasks',
        'enhance',
        '--release-notes-dir',
        'notes',
      ]);

      expect(vi.mocked(runPipeline).mock.calls[0]?.[1].releaseNotes).toMatchObject({ llm: { model: 'm' } });
    });

    it('should warn when --template is ignored due to --no-changelog', async () => {
      vi.mocked(loadConfig).mockReturnValue(undefined as never);

      await createNotesCommand().parse([
        'node',
        'test',
        'generate',
        '-i',
        'input.json',
        '--no-changelog',
        '--template',
        'my-template',
      ]);

      expect(vi.mocked(warn)).toHaveBeenCalledWith(expect.stringContaining('--template'));
      expect(vi.mocked(warn)).toHaveBeenCalledWith(expect.stringContaining('--no-changelog'));
    });

    it('should warn when --engine is ignored due to --no-changelog', async () => {
      vi.mocked(loadConfig).mockReturnValue(undefined as never);

      await createNotesCommand().parse([
        'node',
        'test',
        'generate',
        '-i',
        'input.json',
        '--no-changelog',
        '--engine',
        'handlebars',
      ]);

      expect(vi.mocked(warn)).toHaveBeenCalledWith(expect.stringContaining('--engine'));
      expect(vi.mocked(warn)).toHaveBeenCalledWith(expect.stringContaining('--no-changelog'));
    });

    it('should not warn when --template is used without --no-changelog', async () => {
      vi.mocked(loadConfig).mockReturnValue(undefined as never);

      await createNotesCommand().parse(['node', 'test', 'generate', '-i', 'input.json', '--template', 'my-template']);

      expect(vi.mocked(warn)).not.toHaveBeenCalledWith(expect.stringContaining('--template'));
    });

    it('should default changelog mode to root when only --changelog-file is set', async () => {
      vi.mocked(loadConfig).mockReturnValue(undefined as never);

      await createNotesCommand().parse([
        'node',
        'test',
        'generate',
        '-i',
        'input.json',
        '--changelog-file',
        'CHANGES.md',
      ]);

      expect(runPipeline).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ changelog: expect.objectContaining({ mode: 'root', file: 'CHANGES.md' }) }),
        false,
      );
    });

    it('should preserve --changelog-mode when combined with --changelog-file', async () => {
      vi.mocked(loadConfig).mockReturnValue(undefined as never);

      await createNotesCommand().parse([
        'node',
        'test',
        'generate',
        '-i',
        'input.json',
        '--changelog-mode',
        'packages',
        '--changelog-file',
        'CHANGES.md',
      ]);

      expect(runPipeline).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ changelog: expect.objectContaining({ mode: 'packages', file: 'CHANGES.md' }) }),
        false,
      );
    });

    it('should wire --monorepo mode through to changelog mode', async () => {
      vi.mocked(loadConfig).mockReturnValue(undefined as never);

      await createNotesCommand().parse(['node', 'test', 'generate', '-i', 'input.json', '--monorepo', 'packages']);

      expect(runPipeline).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ changelog: expect.objectContaining({ mode: 'packages' }) }),
        false,
      );
    });

    it('should let --changelog-mode override --monorepo when both are set', async () => {
      vi.mocked(loadConfig).mockReturnValue(undefined as never);

      await createNotesCommand().parse([
        'node',
        'test',
        'generate',
        '-i',
        'input.json',
        '--monorepo',
        'packages',
        '--changelog-mode',
        'root',
      ]);

      expect(runPipeline).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ changelog: expect.objectContaining({ mode: 'root' }) }),
        false,
      );
    });

    it('should not enable releaseNotes when --monorepo is set but releaseNotes is not configured', async () => {
      vi.mocked(loadConfig).mockReturnValue(undefined as never);

      await createNotesCommand().parse(['node', 'test', 'generate', '-i', 'input.json', '--monorepo', 'packages']);

      expect(runPipeline).toHaveBeenCalledWith(
        expect.anything(),
        expect.not.objectContaining({ releaseNotes: expect.objectContaining({ mode: expect.anything() }) }),
        false,
      );
    });

    it('should pass --dry-run flag to pipeline', async () => {
      vi.mocked(loadConfig).mockReturnValue(undefined as never);

      await createNotesCommand().parse(['node', 'test', 'generate', '-i', 'input.json', '--dry-run']);

      expect(runPipeline).toHaveBeenCalledWith(expect.anything(), expect.anything(), true);
    });
  });
});
