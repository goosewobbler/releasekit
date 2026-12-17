import * as fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs');
vi.mock('@releasekit/config', () => ({
  findConfigFile: vi.fn(),
  loadConfig: vi.fn(),
}));
vi.mock('@releasekit/core');
vi.mock('@releasekit/notes', () => ({
  detectMonorepo: vi.fn(),
}));
vi.mock('@releasekit/version', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@releasekit/version')>()),
  initVersionRecord: vi
    .fn()
    .mockResolvedValue({ written: [], skipped: [], settings: [], differences: [], lockstep: false }),
}));
vi.mock('../../src/commands/labels-command.js', () => ({
  runLabelsSync: vi.fn(),
}));

import { findConfigFile } from '@releasekit/config';
import { EXIT_CODES, info } from '@releasekit/core';
import { detectMonorepo } from '@releasekit/notes';
import { initVersionRecord } from '@releasekit/version';
import { createInitCommand } from '../../src/commands/init-command.js';
import { runLabelsSync } from '../../src/commands/labels-command.js';

function parseInit(args: string[] = []) {
  return createInitCommand().parseAsync(['node', 'init', ...args]);
}

describe('createInitCommand', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('monorepo detection', () => {
    it('should write mode: root for a single-package repo', async () => {
      vi.mocked(findConfigFile).mockReturnValue(undefined);
      vi.mocked(fs.readFileSync).mockReturnValue('{"name":"my-pkg"}' as never);
      vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);
      vi.mocked(detectMonorepo).mockReturnValue({ isMonorepo: false, packagesPath: '' });

      await parseInit();

      const written = vi.mocked(fs.writeFileSync).mock.calls[0]?.[1] as string;
      expect(JSON.parse(written)).toMatchObject({ notes: { changelog: { mode: 'root' } } });
    });

    it('should write mode: packages for a monorepo', async () => {
      vi.mocked(findConfigFile).mockReturnValue(undefined);
      vi.mocked(fs.readFileSync).mockReturnValue('{"name":"my-pkg"}' as never);
      vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);
      vi.mocked(detectMonorepo).mockReturnValue({ isMonorepo: true, packagesPath: 'packages' });

      await parseInit();

      const written = vi.mocked(fs.writeFileSync).mock.calls[0]?.[1] as string;
      expect(JSON.parse(written)).toMatchObject({ notes: { changelog: { mode: 'packages' } } });
    });

    it('should write mode: root when detection throws', async () => {
      vi.mocked(findConfigFile).mockReturnValue(undefined);
      vi.mocked(fs.readFileSync).mockReturnValue('{"name":"my-pkg"}' as never);
      vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);
      vi.mocked(detectMonorepo).mockImplementation(() => {
        throw new Error('fs error');
      });

      await parseInit();

      const written = vi.mocked(fs.writeFileSync).mock.calls[0]?.[1] as string;
      expect(JSON.parse(written)).toMatchObject({ notes: { changelog: { mode: 'root' } } });
    });
  });

  describe('npm access', () => {
    it('should include access: public for a scoped package', async () => {
      vi.mocked(findConfigFile).mockReturnValue(undefined);
      vi.mocked(fs.readFileSync).mockReturnValue('{"name":"@scope/my-pkg"}' as never);
      vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);
      vi.mocked(detectMonorepo).mockReturnValue({ isMonorepo: false, packagesPath: '' });

      await parseInit();

      const written = vi.mocked(fs.writeFileSync).mock.calls[0]?.[1] as string;
      expect(JSON.parse(written)).toMatchObject({ publish: { npm: { access: 'public' } } });
    });

    it('should omit access for an unscoped package', async () => {
      vi.mocked(findConfigFile).mockReturnValue(undefined);
      vi.mocked(fs.readFileSync).mockReturnValue('{"name":"my-pkg"}' as never);
      vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);
      vi.mocked(detectMonorepo).mockReturnValue({ isMonorepo: false, packagesPath: '' });

      await parseInit();

      const written = vi.mocked(fs.writeFileSync).mock.calls[0]?.[1] as string;
      expect(JSON.parse(written).publish.npm).not.toHaveProperty('access');
    });

    it('should omit access when package.json is unreadable', async () => {
      vi.mocked(findConfigFile).mockReturnValue(undefined);
      vi.mocked(fs.readFileSync).mockImplementation(() => {
        throw new Error('ENOENT');
      });
      vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);
      vi.mocked(detectMonorepo).mockReturnValue({ isMonorepo: false, packagesPath: '' });

      await parseInit();

      const written = vi.mocked(fs.writeFileSync).mock.calls[0]?.[1] as string;
      expect(JSON.parse(written).publish.npm).not.toHaveProperty('access');
    });
  });

  describe('existing config', () => {
    it('should keep the config and still write the record when --force is not set', async () => {
      vi.mocked(findConfigFile).mockReturnValue('/repo/releasekit.config.json');

      await parseInit();

      expect(vi.mocked(fs.writeFileSync)).not.toHaveBeenCalled();
      expect(vi.mocked(initVersionRecord)).toHaveBeenCalled();
    });

    it('should exit with an error when the record cannot be written', async () => {
      vi.mocked(findConfigFile).mockReturnValue('/repo/releasekit.config.json');
      vi.mocked(initVersionRecord).mockRejectedValueOnce(new Error('ambiguous'));
      const mockExit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

      await parseInit();

      expect(mockExit).toHaveBeenCalledWith(EXIT_CODES.GENERAL_ERROR);
      mockExit.mockRestore();
    });

    it('should overwrite when --force is set', async () => {
      vi.mocked(findConfigFile).mockReturnValue('/repo/releasekit.config.json');
      vi.mocked(fs.readFileSync).mockReturnValue('{"name":"my-pkg"}' as never);
      vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);
      vi.mocked(detectMonorepo).mockReturnValue({ isMonorepo: false, packagesPath: '' });

      await parseInit(['--force']);

      expect(vi.mocked(fs.writeFileSync)).toHaveBeenCalled();
    });
  });

  describe('next steps', () => {
    it('should print a next-steps epilogue mentioning labels sync', async () => {
      vi.mocked(findConfigFile).mockReturnValue(undefined);
      vi.mocked(fs.readFileSync).mockReturnValue('{"name":"my-pkg"}' as never);
      vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);
      vi.mocked(detectMonorepo).mockReturnValue({ isMonorepo: false, packagesPath: '' });

      await parseInit();

      const printed = vi
        .mocked(info)
        .mock.calls.map((c) => String(c[0]))
        .join('\n');
      expect(printed).toMatch(/labels sync/);
      expect(printed).toMatch(/--dry-run/);
      expect(vi.mocked(runLabelsSync)).not.toHaveBeenCalled();
    });

    it('should run labels sync when --labels is passed', async () => {
      vi.mocked(findConfigFile).mockReturnValue(undefined);
      vi.mocked(fs.readFileSync).mockReturnValue('{"name":"my-pkg"}' as never);
      vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);
      vi.mocked(detectMonorepo).mockReturnValue({ isMonorepo: false, packagesPath: '' });
      vi.mocked(runLabelsSync).mockResolvedValue(undefined);

      await parseInit(['--labels']);

      expect(vi.mocked(runLabelsSync)).toHaveBeenCalled();
    });

    it('should fall back to the epilogue when --labels sync fails', async () => {
      vi.mocked(findConfigFile).mockReturnValue(undefined);
      vi.mocked(fs.readFileSync).mockReturnValue('{"name":"my-pkg"}' as never);
      vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);
      vi.mocked(detectMonorepo).mockReturnValue({ isMonorepo: false, packagesPath: '' });
      vi.mocked(runLabelsSync).mockRejectedValue(new Error('no token'));

      await parseInit(['--labels']);

      const printed = vi
        .mocked(info)
        .mock.calls.map((c) => String(c[0]))
        .join('\n');
      expect(printed).toMatch(/labels sync/);
    });
  });
});
