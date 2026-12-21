import { describe, expect, it } from 'vitest';
import { ok, type Result } from '@unified-mpc/domain';
import type { PruneSkillInput, PruneServerInput, PruneSkillResult, PruneServerResult } from '@unified-mpc/extensions';
import { runPruneSkill, runPruneServer, parsePruneSkillArgs, parsePruneServerArgs } from './prune.js';

describe('prune CLI commands', () => {
  describe('parsePruneSkillArgs', () => {
    it('parses valid prune skill arguments with default targets', () => {
      const parsed = parsePruneSkillArgs(['my-skill']);
      expect(parsed).toEqual({
        ok: true,
        value: {
          kind: 'prune-skill',
          name: 'my-skill',
          targets: ['unified-mpc'],
        },
      });
    });

    it('parses specific targets', () => {
      const parsed = parsePruneSkillArgs(['my-skill', '--targets', 'cursor,claude']);
      expect(parsed).toEqual({
        ok: true,
        value: {
          kind: 'prune-skill',
          name: 'my-skill',
          targets: ['cursor', 'claude'],
        },
      });
    });

    it('parses the explicit client-local escape hatch flags', () => {
      const parsed = parsePruneSkillArgs([
        'my-skill',
        '--targets',
        'cursor',
        '--extension-scope',
        'client-local',
        '--user-confirmed',
      ]);
      expect(parsed).toEqual({
        ok: true,
        value: {
          kind: 'prune-skill',
          name: 'my-skill',
          targets: ['cursor'],
          extensionScope: 'client-local',
          userConfirmed: true,
        },
      });
    });

    it('rejects an unsupported extension scope', () => {
      const parsed = parsePruneSkillArgs(['my-skill', '--extension-scope', 'local-only']);
      expect(parsed.ok).toBe(false);
      if (parsed.ok) return;
      expect(parsed.error.message).toContain('Unsupported extension scope');
    });

    it('returns error when skill name is missing', () => {
      const parsed = parsePruneSkillArgs([]);
      expect(parsed.ok).toBe(false);
    });

    it('rejects an option-like name instead of treating it as the skill name', () => {
      const parsed = parsePruneSkillArgs(['--name', 'my-skill']);
      expect(parsed.ok).toBe(false);
      if (parsed.ok) return;
      expect(parsed.error.message).toContain('must not start with');
    });
  });

  describe('parsePruneServerArgs', () => {
    it('parses valid prune server arguments with default targets', () => {
      const parsed = parsePruneServerArgs(['sqlite']);
      expect(parsed).toEqual({
        ok: true,
        value: {
          kind: 'prune-server',
          name: 'sqlite',
          targets: ['unified-mpc'],
          killProcess: true,
        },
      });
    });

    it('parses specific targets', () => {
      const parsed = parsePruneServerArgs(['sqlite', '--targets', 'cline']);
      expect(parsed).toEqual({
        ok: true,
        value: {
          kind: 'prune-server',
          name: 'sqlite',
          targets: ['cline'],
          killProcess: true,
        },
      });
    });

    it('parses the explicit client-local escape hatch flags', () => {
      const parsed = parsePruneServerArgs([
        'sqlite',
        '--targets',
        'cline',
        '--extension-scope',
        'client-local',
        '--user-confirmed',
      ]);
      expect(parsed).toEqual({
        ok: true,
        value: {
          kind: 'prune-server',
          name: 'sqlite',
          targets: ['cline'],
          killProcess: true,
          extensionScope: 'client-local',
          userConfirmed: true,
        },
      });
    });

    it('rejects an unsupported extension scope', () => {
      const parsed = parsePruneServerArgs(['sqlite', '--extension-scope', 'local-only']);
      expect(parsed.ok).toBe(false);
      if (parsed.ok) return;
      expect(parsed.error.message).toContain('Unsupported extension scope');
    });

    it('returns error when server name is missing', () => {
      const parsed = parsePruneServerArgs([]);
      expect(parsed.ok).toBe(false);
    });

    it('rejects an option-like name instead of treating it as the server name', () => {
      const parsed = parsePruneServerArgs(['--name', 'sqlite']);
      expect(parsed.ok).toBe(false);
      if (parsed.ok) return;
      expect(parsed.error.message).toContain('must not start with');
    });
  });

  describe('runPruneSkill', () => {
    it('invokes prunerService.pruneSkill', async () => {
      let capturedInput: PruneSkillInput | undefined;
      const fakeResult: PruneSkillResult = {
        name: 'my-skill',
        removedPaths: ['/home/user/.gemini/antigravity/skills/my-skill'],
        legacyDuplicates: [],
      };
      const service = {
        pruneSkill: async (input: PruneSkillInput): Promise<Result<PruneSkillResult, unknown>> => {
          capturedInput = input;
          return ok(fakeResult);
        },
      };

      const result = await runPruneSkill(service, {
        name: 'my-skill',
        targets: ['antigravity'],
      });

      expect(result.ok).toBe(true);
      expect(capturedInput?.name).toBe('my-skill');
      expect(capturedInput?.targets).toEqual(['antigravity']);
    });
  });

  describe('runPruneServer', () => {
    it('invokes prunerService.pruneServer', async () => {
      let capturedInput: PruneServerInput | undefined;
      const fakeResult: PruneServerResult = {
        name: 'sqlite',
        updatedConfigFiles: ['/home/user/.cline/cline_mcp_settings.json'],
        processTerminated: true,
        removedPaths: [],
        recoveryStatus: 'completed',
        recoveryIds: [],
        legacyDuplicates: [],
      };
      const service = {
        pruneServer: async (input: PruneServerInput): Promise<Result<PruneServerResult, unknown>> => {
          capturedInput = input;
          return ok(fakeResult);
        },
      };

      const result = await runPruneServer(service, {
        name: 'sqlite',
        targets: ['cline'],
      });

      expect(result.ok).toBe(true);
      expect(capturedInput?.name).toBe('sqlite');
      expect(capturedInput?.targets).toEqual(['cline']);
    });
  });
});
