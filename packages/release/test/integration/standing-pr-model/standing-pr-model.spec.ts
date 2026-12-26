import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { commandArbitraries } from './commands.js';
import type { StatefulForge } from './forge.js';
import { initialModel, refresh } from './model.js';
import { isolateJobEnv, World } from './world.js';

const current = vi.hoisted(() => ({ forge: undefined as StatefulForge | undefined }));
vi.mock('../../../src/github.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/github.js')>()),
  forgeFor: () => current.forge,
}));

const RUNS = Number(process.env.RELEASEKIT_MODEL_RUNS ?? 5);
const SEED = process.env.RELEASEKIT_MODEL_SEED;
const PATH = process.env.RELEASEKIT_MODEL_PATH;
const REPLAY = process.env.RELEASEKIT_MODEL_REPLAY;
/** Comma-separated `knownBug` values from `COMMANDS` to run anyway. */
const KNOWN_BUGS = new Set((process.env.RELEASEKIT_MODEL_KNOWN_BUGS ?? '').split(',').filter(Boolean));
const BUDGET_MS = Math.max(RUNS, 5) * 60_000;

isolateJobEnv();

describe('standing-PR lifecycle model', () => {
  it(
    'should keep the release invariants through any sequence of standing-PR events',
    async () => {
      const property = fc.property(
        fc.record({ sync: fc.boolean(), enforceMergeAuthor: fc.boolean() }),
        fc.commands(commandArbitraries(KNOWN_BUGS), { maxCommands: 30, size: 'max', replayPath: REPLAY }),
        async (config, commands) => {
          const world = World.create(config);
          current.forge = world.forge;
          try {
            await fc.asyncModelRun(() => {
              const model = initialModel(world);
              refresh(model, world);
              return { model, real: world };
            }, commands);
          } catch (err) {
            const log = world.log.length > 0 ? `\nFailed jobs:\n  ${world.log.join('\n  ')}` : '';
            throw new Error(`${err instanceof Error ? err.message : String(err)}${log}`, { cause: err });
          } finally {
            world.dispose();
          }
        },
      );
      let failure: { seed: number; counterexamplePath: string | null; counterexample: unknown } | undefined;
      let report: string | undefined;
      try {
        await fc.assert(property, {
          numRuns: RUNS,
          seed: SEED === undefined ? undefined : Number(SEED),
          path: PATH,
          noDefaultPlugins: true,
          plugins: [
            fc.interruptAfterTimeLimit(BUDGET_MS),
            fc.defaultReporter({ includeErrorInReport: true }),
            () => ({
              onAllRunsComplete: (details) => {
                failure = details.failed ? details : undefined;
              },
            }),
          ],
        });
      } catch (err) {
        report = err instanceof Error ? err.message : String(err);
        if (failure) {
          const replay = /replayPath="([^"]*)"/.exec(fc.stringify(failure.counterexample))?.[1];
          report +=
            `\n\nReplay with ` +
            `RELEASEKIT_MODEL_RUNS=${RUNS} RELEASEKIT_MODEL_SEED=${failure.seed} ` +
            `RELEASEKIT_MODEL_PATH=${failure.counterexamplePath} RELEASEKIT_MODEL_REPLAY='${replay}' ` +
            `RELEASEKIT_MODEL_KNOWN_BUGS='${[...KNOWN_BUGS].join(',')}' pnpm --filter @releasekit/release test:integration\n`;
        }
      }
      expect(report).toBeUndefined();
    },
    BUDGET_MS + 60_000,
  );
});
