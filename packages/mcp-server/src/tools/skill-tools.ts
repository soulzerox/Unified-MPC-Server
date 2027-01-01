import { ok } from '@unified-mpc/domain';
import { skillQueryIsRanked } from '@unified-mpc/extensions';
import { z } from 'zod';
import { defineTool, missingService, traceIdForContext, type McpToolContext, type McpToolDefinition } from './tool-types.js';
import { skillsListSchema, skillsReadSchema } from './schemas.js';
import { summarizeSkillCatalog } from './skill-summary.js';

const ponytailSessionSchema = z.object({
  workspaceId: z.string().min(1).max(128),
  goalId: z.string().min(1).max(128).optional(),
  suppressed: z.boolean(),
}).strict();

const skillInstallSchema = z.object({
  name: z.string().min(1),
  source: z.string().min(1),
}).strict();

const skillRemoveSchema = z.object({
  name: z.string().trim().min(1).max(256),
}).strict();

const readOnlyInspection = {
  permission: 'READ' as const,
  annotations: { readOnlyHint: true, destructiveHint: false },
};

export function skillTools(context: McpToolContext): McpToolDefinition[] {
  return [
    defineTool({
      name: 'skills_list',
      description: 'List skills from the current Unified runtime authority. When a canonical data directory is configured, the verified staged generation or direct canonical managed store is authoritative and client/global/workspace roots are not merged as runtime peers. Standalone callers without canonical data-directory ownership retain legacy multi-source discovery. Filter with query or source. Returns one summary row per skill by default (id, name, source, trust tier and a 200-character description preview); filesystem paths are omitted because the unprojected catalog costs ~112 KB on a ~136-skill host, a third of it description text and a quarter of it three path variants per skill. duplicateNames names every logical Skill name that more than one active id declares, because two rows advertising one name look correct row by row. Pass detail=full when you need paths or complete descriptions.',
      ...readOnlyInspection,
      inputSchema: skillsListSchema,
      handler: async (input) => {
        const extensions = context.services.extensions;
        if (extensions === undefined) return missingService();
        const listed = await extensions.listSkills({
          ...(input.query === undefined ? {} : { query: input.query }),
          ...(input.source === undefined ? {} : { source: input.source }),
        });
        if (!listed.ok || input.detail === 'full') return listed;
        return ok(summarizeSkillCatalog(listed.value.skills, {
          ranked: skillQueryIsRanked(input.query),
        }));
      },
    }),
    defineTool({
      name: 'skills_read',
      description: 'Read a local skill SKILL.md (or a relative file inside the skill folder). Prefer the source-qualified id returned by skills_list; an unambiguous bare name or $name is also accepted. Follow the skill instructions with unified-mpc tools and mcp_call.',
      ...readOnlyInspection,
      inputSchema: skillsReadSchema,
      handler: async (input) => context.services.extensions === undefined
        ? missingService()
        : context.services.extensions.readSkill({
          skillId: input.skillId,
          ...(input.relativePath === undefined ? {} : { relativePath: input.relativePath }),
        }),
    }),
    defineTool({
      name: 'skills_install',
      description: 'Install a validated local or HTTPS Git SKILL.md source into the canonical Unified MCP skill store. The install name must equal the name declared in SKILL.md frontmatter: a mismatch is rejected with CONFLICT (reason skill-name-conflict) so one logical Skill cannot be advertised under two IDs. This does not write Cursor, Cline, Claude, Codex, Antigravity, or OpenCode skill catalogs. Remote repositories are materialized without running install scripts and are rejected when unsafe symlinks are present.',
      permission: 'WRITE',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: skillInstallSchema,
      handler: async (input, _signal, _authorization, _budget, executionContext) => {
        if (context.services.installer === undefined) return missingService();
        const traceId = traceIdForContext(executionContext);
        return context.services.installer.installSkill({
          name: input.name,
          source: input.source,
          targets: ['unified-mpc'],
          scope: 'global',
          ...(traceId === undefined ? {} : { traceId }),
        });
      },
    }),
    defineTool({
      name: 'skills_remove',
      description: 'Remove one installed Skill from the canonical Unified MCP skill store and its canonical registry entry. This is a destructive, approval-guarded lifecycle operation: it never deletes legacy cursor/cline/claude/codex/opencode/antigravity/agents/omp/github copies, upstream source repositories, or user-owned files; leftover legacy copies are reported in legacyDuplicates.',
      permission: 'DANGEROUS',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: skillRemoveSchema,
      handler: async (input, _signal, _authorization, _budget, executionContext) => {
        if (context.services.extensions === undefined) return missingService();
        const traceId = traceIdForContext(executionContext);
        return context.services.extensions.removeSkill({
          name: input.name,
          ...(traceId === undefined ? {} : { traceId }),
        });
      },
    }),
    defineTool({
      name: 'ponytail_session',
      description: 'Temporarily suppress or resume the effective Ponytail coding policy for this MCP session and workspace/goal only. This does not change persisted global, workspace, or durable-goal settings. Use suppressed=true when the user explicitly asks to stop Ponytail or return to normal mode; use false to resume the effective policy.',
      permission: 'WRITE',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      inputSchema: ponytailSessionSchema,
      handler: async (input) => {
        if (context.setPonytailSessionSuppressed === undefined) return missingService();
        const applied = await context.setPonytailSessionSuppressed(input.workspaceId, input.goalId, input.suppressed);
        return ok({
          applied,
          workspaceId: input.workspaceId,
          ...(input.goalId === undefined ? {} : { goalId: input.goalId }),
          suppressed: input.suppressed,
          persistence: 'session_only',
        });
      },
    }),
  ];
}
