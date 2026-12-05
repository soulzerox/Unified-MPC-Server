# Unified MCP Tool Contract

Status: generated from the live `ToolRegistry` and checked during release verification.

This document is the canonical generated inventory of the MCP tool surface. The
runtime Zod schemas under `packages/mcp-server/src/tools/` remain the source of
truth; this file records the generated registry view used by documentation and
release checks.

Run `corepack pnpm@10.15.0 docs:tools` after an intentional registry change.
Use `corepack pnpm@10.15.0 docs:tools:check` to verify that the generated block
matches the current registry without modifying this file.

<!-- BEGIN GENERATED TOOL REGISTRY -->
## Generated live ToolRegistry index

This complete inventory is generated from `ToolRegistry.listAll()`: **282 total tool definitions**. The runtime advertises **275 tools by default** and **282 tools when Codex delegation plus Agent Swarm is enabled** through `tools/list`.
Run `pnpm docs:tools` after intentionally changing the registry; CI runs `pnpm docs:tools:check` and fails on drift.

| # | Tool | Permission | Advertised | Delivery | Runtime evidence | Read-only | Destructive |
| ---: | --- | --- | --- | --- | --- | :---: | :---: |
| 1 | `workspace_list` | READ | default | operational | service_dispatch | yes | no |
| 2 | `workspace_active_list` | READ | default | operational | service_dispatch | yes | no |
| 3 | `workspace_activate` | WRITE | default | operational | service_dispatch | no | no |
| 4 | `workspace_deactivate` | WRITE | default | operational | service_dispatch | no | no |
| 5 | `workspace_set_primary` | WRITE | default | operational | service_dispatch | no | no |
| 6 | `workspace_register` | WRITE | default | operational | service_dispatch | no | no |
| 7 | `workspace_info` | READ | default | operational | service_dispatch | yes | no |
| 8 | `workspace_bootstrap` | READ | default | operational | service_dispatch | yes | no |
| 9 | `prepare_code_change` | READ | default | operational | service_dispatch | yes | no |
| 10 | `workspace_tree` | READ | default | operational | service_dispatch | yes | no |
| 11 | `project_snapshot` | READ | default | operational | service_dispatch | yes | no |
| 12 | `working_memory_search` | READ | default | operational | service_dispatch | yes | no |
| 13 | `working_memory_record` | WRITE | default | operational | service_dispatch | no | no |
| 14 | `read_file` | READ | default | operational | service_dispatch | yes | no |
| 15 | `read_files` | READ | default | operational | service_dispatch | yes | no |
| 16 | `search_files` | READ | default | operational | service_dispatch | yes | no |
| 17 | `search_text` | READ | default | operational | service_dispatch | yes | no |
| 18 | `git_status` | READ | default | operational | service_dispatch | yes | no |
| 19 | `git_diff` | READ | default | operational | service_dispatch | yes | no |
| 20 | `git_log` | READ | default | operational | service_dispatch | yes | no |
| 21 | `git` | EXECUTE | default | operational | service_dispatch | no | yes |
| 22 | `git_publish_preflight` | READ | default | operational | service_dispatch | yes | no |
| 23 | `publish_approve` | EXECUTE | default | operational | service_dispatch | no | no |
| 24 | `git_publish` | EXECUTE | default | operational | service_dispatch | no | yes |
| 25 | `write_file` | WRITE | default | operational | service_dispatch | no | no |
| 26 | `apply_patch` | WRITE | default | operational | service_dispatch | no | no |
| 27 | `edit_file` | WRITE | default | operational | service_dispatch | no | no |
| 28 | `move_file` | WRITE | default | operational | service_dispatch | no | no |
| 29 | `copy_file` | WRITE | default | operational | service_dispatch | no | no |
| 30 | `delete_file` | DANGEROUS | default | operational | service_dispatch | no | yes |
| 31 | `list_recovery_items` | READ | default | operational | service_dispatch | yes | no |
| 32 | `restore_deleted_file` | WRITE | default | operational | service_dispatch | no | no |
| 33 | `list_checkpoints` | READ | default | operational | service_dispatch | yes | no |
| 34 | `restore_checkpoint` | WRITE | default | operational | service_dispatch | no | yes |
| 35 | `process_start` | EXECUTE | default | operational | service_dispatch | no | no |
| 36 | `process_list` | READ | default | operational | service_dispatch | yes | no |
| 37 | `process_status` | READ | default | operational | service_dispatch | yes | no |
| 38 | `process_logs` | READ | default | operational | service_dispatch | yes | no |
| 39 | `process_stop` | EXECUTE | default | operational | service_dispatch | no | no |
| 40 | `project_dev` | EXECUTE | default | operational | service_dispatch | no | no |
| 41 | `project_test` | EXECUTE | default | operational | service_dispatch | no | no |
| 42 | `project_lint` | EXECUTE | default | operational | service_dispatch | no | no |
| 43 | `project_typecheck` | EXECUTE | default | operational | service_dispatch | no | no |
| 44 | `project_build` | EXECUTE | default | operational | service_dispatch | no | no |
| 45 | `codex_status` | READ | Codex opt-in | operational | service_dispatch | yes | no |
| 46 | `codex_run` | EXECUTE | Codex opt-in | operational | service_dispatch | no | no |
| 47 | `codex_task_list` | READ | Codex opt-in | operational | service_dispatch | yes | no |
| 48 | `codex_task_status` | READ | Codex opt-in | operational | service_dispatch | yes | no |
| 49 | `codex_task_logs` | READ | Codex opt-in | operational | service_dispatch | yes | no |
| 50 | `codex_stop` | EXECUTE | Codex opt-in | operational | service_dispatch | no | no |
| 51 | `agent_swarm_run` | EXECUTE | Codex opt-in | dependency_gated | service_dispatch | no | no |
| 52 | `shell` | EXECUTE | default | operational | service_dispatch | no | yes |
| 53 | `dom_cdp` | READ | default | operational | service_dispatch | no | yes |
| 54 | `computer_use` | EXECUTE | default | operational | service_dispatch | no | yes |
| 55 | `accessibility` | READ | default | operational | service_dispatch | no | yes |
| 56 | `input_event` | EXECUTE | default | operational | service_dispatch | no | yes |
| 57 | `vision` | READ | default | operational | service_dispatch | yes | no |
| 58 | `vision_annotated_capture` | READ | default | operational | service_dispatch | yes | no |
| 59 | `ui_target_action` | EXECUTE | default | operational | service_dispatch | no | yes |
| 60 | `window` | EXECUTE | default | operational | service_dispatch | no | yes |
| 61 | `health` | READ | default | operational | service_dispatch | yes | no |
| 62 | `system_info` | READ | default | operational | service_dispatch | yes | no |
| 63 | `notification` | EXECUTE | default | operational | service_dispatch | no | no |
| 64 | `file_dialog` | EXECUTE | default | operational | service_dispatch | yes | no |
| 65 | `clipboard` | EXECUTE | default | operational | service_dispatch | no | no |
| 66 | `web_fetch` | READ | default | operational | service_dispatch | no | yes |
| 67 | `audio` | EXECUTE | default | operational | service_dispatch | no | yes |
| 68 | `screen_record` | EXECUTE | default | operational | service_dispatch | no | yes |
| 69 | `office` | WRITE | default | operational | service_dispatch | no | no |
| 70 | `scheduler` | EXECUTE | default | operational | service_dispatch | no | yes |
| 71 | `wsl_exec` | EXECUTE | default | operational | service_dispatch | no | yes |
| 72 | `wsl_fs` | READ | default | operational | service_dispatch | yes | no |
| 73 | `skills_list` | READ | default | operational | service_dispatch | yes | no |
| 74 | `skills_read` | READ | default | operational | service_dispatch | yes | no |
| 75 | `skills_install` | WRITE | default | operational | service_dispatch | no | no |
| 76 | `ponytail_session` | WRITE | default | operational | service_dispatch | no | no |
| 77 | `task_bootstrap` | READ | default | operational | service_dispatch | yes | no |
| 78 | `policy_snapshot` | READ | default | operational | service_dispatch | yes | no |
| 79 | `mcp_list` | READ | default | operational | service_dispatch | yes | no |
| 80 | `mcp_describe` | READ | default | operational | service_dispatch | yes | no |
| 81 | `mcp_install` | WRITE | default | operational | service_dispatch | no | no |
| 82 | `mcp_call` | DANGEROUS | default | operational | service_dispatch | no | yes |
| 83 | `merge_policy_get` | READ | default | operational | service_dispatch | yes | no |
| 84 | `merge_verification_run` | EXECUTE | default | operational | service_dispatch | no | no |
| 85 | `merge_verification_status` | READ | default | operational | service_dispatch | yes | no |
| 86 | `guarded_pr_merge` | DANGEROUS | default | operational | service_dispatch | no | yes |
| 87 | `merge_reconcile` | WRITE | default | operational | service_dispatch | no | no |
| 88 | `heavy_job_queue_status` | READ | default | operational | service_dispatch | yes | no |
| 89 | `canonical_index_status` | READ | default | operational | service_dispatch | yes | no |
| 90 | `canonical_gc_status` | READ | default | operational | service_dispatch | yes | no |
| 91 | `canonical_revision_list` | READ | default | operational | service_dispatch | yes | no |
| 92 | `code_query` | READ | default | operational | service_dispatch | yes | no |
| 93 | `code_impact` | READ | default | operational | service_dispatch | yes | no |
| 94 | `code_index` | WRITE | default | operational | service_dispatch | no | no |
| 95 | `code_review_evidence` | READ | default | operational | service_dispatch | yes | no |
| 96 | `rag_recall` | READ | default | operational | service_dispatch | yes | no |
| 97 | `rag_remember` | WRITE | default | operational | service_dispatch | no | no |
| 98 | `workspace_memory_record` | WRITE | default | operational | service_dispatch | no | no |
| 99 | `rag_forget` | DANGEROUS | default | operational | service_dispatch | no | yes |
| 100 | `rag_pre_edit_context` | READ | default | operational | service_dispatch | yes | no |
| 101 | `rag_code_search` | READ | default | operational | service_dispatch | yes | no |
| 102 | `rag_code_context` | READ | default | operational | service_dispatch | yes | no |
| 103 | `rag_code_blast_radius` | READ | default | operational | service_dispatch | yes | no |
| 104 | `rag_adopt_legacy_index` | WRITE | default | operational | service_dispatch | no | no |
| 105 | `rag_code_index` | WRITE | default | operational | service_dispatch | no | no |
| 106 | `rag_index_status` | READ | default | operational | service_dispatch | yes | no |
| 107 | `rag_index_job_list` | READ | default | operational | service_dispatch | yes | no |
| 108 | `rag_cancel_index` | WRITE | default | operational | service_dispatch | no | no |
| 109 | `rag_resolve_constraint` | WRITE | default | operational | service_dispatch | no | no |
| 110 | `rag_get_event` | READ | default | operational | service_dispatch | yes | no |
| 111 | `rag_memory_reconcile` | WRITE | default | operational | service_dispatch | no | no |
| 112 | `rag_code_reconcile` | WRITE | default | operational | service_dispatch | no | no |
| 113 | `workspace_context` | READ | default | operational | service_dispatch | yes | no |
| 114 | `workspace_context_continue` | READ | default | operational | service_dispatch | yes | no |
| 115 | `workspace_full_scan` | READ | default | operational | service_dispatch | yes | no |
| 116 | `workspace_full_scan_continue` | READ | default | operational | deterministic_operation | yes | no |
| 117 | `workspace_snapshot` | READ | default | operational | service_dispatch | yes | no |
| 118 | `search_all` | READ | default | operational | service_dispatch | yes | no |
| 119 | `read_many_files` | READ | default | operational | service_dispatch | yes | no |
| 120 | `read_file_page` | READ | default | operational | service_dispatch | yes | no |
| 121 | `read_file_page_continue` | READ | default | operational | service_dispatch | yes | no |
| 122 | `workspace_index` | READ | default | operational | service_dispatch | no | no |
| 123 | `workspace_index_status` | READ | default | operational | service_dispatch | yes | no |
| 124 | `workspace_index_watch` | READ | default | operational | service_dispatch | no | no |
| 125 | `workspace_index_stop` | READ | default | operational | service_dispatch | no | no |
| 126 | `session_handoff` | READ | default | operational | service_dispatch | yes | no |
| 127 | `verify_incremental` | EXECUTE | default | operational | service_dispatch | no | no |
| 128 | `workspace_resume` | READ | default | operational | service_dispatch | yes | no |
| 129 | `run_goal` | WRITE | default | operational | service_dispatch | no | no |
| 130 | `retry_goal_workspace_admission` | WRITE | default | operational | service_dispatch | no | no |
| 131 | `rebase_goal_workspace` | WRITE | default | operational | service_dispatch | no | yes |
| 132 | `get_goal` | READ | default | operational | service_dispatch | yes | no |
| 133 | `checkpoint_goal` | WRITE | default | operational | service_dispatch | no | no |
| 134 | `finish_goal` | WRITE | default | operational | service_dispatch | no | no |
| 135 | `cancel_goal` | WRITE | default | operational | service_dispatch | no | yes |
| 136 | `reconcile_goals` | WRITE | default | operational | service_dispatch | no | no |
| 137 | `reconcile_goal_worktrees` | READ | default | operational | service_dispatch | yes | no |
| 138 | `list_goals` | READ | default | operational | service_dispatch | yes | no |
| 139 | `prepare_scheduled_continuation` | WRITE | default | operational | service_dispatch | no | no |
| 140 | `record_scheduled_continuation_receipt` | WRITE | default | operational | service_dispatch | no | no |
| 141 | `claim_scheduled_continuation` | WRITE | default | operational | service_dispatch | no | no |
| 142 | `get_scheduled_continuation` | READ | default | operational | service_dispatch | yes | no |
| 143 | `expedite_scheduled_continuation` | WRITE | default | operational | service_dispatch | no | no |
| 144 | `cancel_scheduled_continuation` | WRITE | default | operational | service_dispatch | no | yes |
| 145 | `symbol_search` | READ | default | operational | service_dispatch | yes | no |
| 146 | `find_definition` | READ | default | operational | service_dispatch | yes | no |
| 147 | `find_references` | READ | default | operational | service_dispatch | yes | no |
| 148 | `find_implementations` | READ | default | operational | service_dispatch | yes | no |
| 149 | `call_hierarchy` | READ | default | operational | service_dispatch | yes | no |
| 150 | `import_graph` | READ | default | operational | service_dispatch | yes | no |
| 151 | `dependency_graph` | READ | default | operational | service_dispatch | yes | no |
| 152 | `module_graph` | READ | default | operational | service_dispatch | yes | no |
| 153 | `type_search` | READ | default | operational | service_dispatch | yes | no |
| 154 | `trace_symbol` | READ | default | operational | service_dispatch | yes | no |
| 155 | `context_ranking` | READ | default | operational | deterministic_operation | yes | no |
| 156 | `debug_context` | READ | default | operational | service_dispatch | yes | no |
| 157 | `review_context` | READ | default | operational | service_dispatch | yes | no |
| 158 | `change_context` | READ | default | operational | service_dispatch | yes | no |
| 159 | `symbol_context` | READ | default | operational | service_dispatch | yes | no |
| 160 | `test_context` | READ | default | operational | service_dispatch | yes | no |
| 161 | `dependency_context` | READ | default | operational | service_dispatch | yes | no |
| 162 | `git_context` | READ | default | operational | service_dispatch | yes | no |
| 163 | `frontend_context` | READ | default | operational | service_dispatch | yes | no |
| 164 | `backend_context` | READ | default | operational | service_dispatch | yes | no |
| 165 | `route_intent` | READ | default | operational | deterministic_operation | yes | no |
| 166 | `recipe_list` | READ | default | operational | deterministic_operation | yes | no |
| 167 | `recipe_describe` | READ | default | operational | deterministic_operation | yes | no |
| 168 | `recipe_run` | EXECUTE | default | operational | deterministic_operation | no | no |
| 169 | `dry_run` | READ | default | operational | deterministic_operation | yes | no |
| 170 | `review_changes` | READ | default | operational | service_dispatch | yes | no |
| 171 | `changed_symbols` | READ | default | operational | service_dispatch | yes | no |
| 172 | `affected_modules` | READ | default | operational | service_dispatch | yes | no |
| 173 | `git_history_context` | READ | default | operational | service_dispatch | yes | no |
| 174 | `git_blame_context` | READ | default | operational | service_dispatch | yes | no |
| 175 | `discover_tests` | READ | default | operational | service_dispatch | yes | no |
| 176 | `run_affected_tests` | EXECUTE | default | operational | service_dispatch | no | no |
| 177 | `test_failures` | READ | default | operational | service_dispatch | yes | no |
| 178 | `coverage_context` | READ | default | operational | service_dispatch | yes | no |
| 179 | `test_history` | READ | default | operational | service_dispatch | yes | no |
| 180 | `cache_stats` | READ | default | operational | deterministic_operation | yes | no |
| 181 | `cache_clear` | WRITE | default | operational | deterministic_operation | no | no |
| 182 | `cache_invalidate` | WRITE | default | operational | deterministic_operation | no | no |
| 183 | `hook_list` | READ | default | operational | deterministic_operation | yes | no |
| 184 | `hook_register` | WRITE | default | operational | deterministic_operation | no | no |
| 185 | `hook_remove` | WRITE | default | operational | deterministic_operation | no | no |
| 186 | `skill_match` | READ | default | operational | service_dispatch | yes | no |
| 187 | `skill_load` | READ | default | operational | service_dispatch | yes | no |
| 188 | `plugin_install` | WRITE | default | operational | truthful_unavailable | no | no |
| 189 | `plugin_list` | READ | default | operational | deterministic_operation | yes | no |
| 190 | `plugin_enable` | WRITE | default | operational | truthful_unavailable | no | no |
| 191 | `plugin_disable` | WRITE | default | operational | truthful_unavailable | no | no |
| 192 | `plugin_remove` | DANGEROUS | default | operational | truthful_unavailable | no | yes |
| 193 | `session_context` | READ | default | operational | deterministic_operation | yes | no |
| 194 | `session_checkpoint` | WRITE | default | operational | deterministic_operation | no | no |
| 195 | `session_resume` | READ | default | operational | deterministic_operation | yes | no |
| 196 | `session_history` | READ | default | operational | deterministic_operation | yes | no |
| 197 | `response_mode` | READ | default | operational | deterministic_operation | yes | no |
| 198 | `inspect_web_app` | READ | default | operational | service_dispatch | yes | no |
| 199 | `debug_ui` | READ | default | operational | service_dispatch | yes | no |
| 200 | `capture_ui_state` | READ | default | operational | service_dispatch | yes | no |
| 201 | `form_context` | READ | default | operational | service_dispatch | yes | no |
| 202 | `network_context` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 203 | `console_context` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 204 | `browser_debug_context` | READ | default | operational | service_dispatch | yes | no |
| 205 | `windows_environment` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 206 | `service_context` | READ | default | operational | deterministic_operation | yes | no |
| 207 | `process_context` | READ | default | operational | deterministic_operation | yes | no |
| 208 | `port_context` | READ | default | operational | deterministic_operation | yes | no |
| 209 | `registry_context` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 210 | `event_log_context` | READ | default | operational | deterministic_operation | yes | no |
| 211 | `installed_runtime_context` | READ | default | operational | deterministic_operation | yes | no |
| 212 | `path_context` | READ | default | operational | deterministic_operation | yes | no |
| 213 | `startup_context` | READ | default | operational | deterministic_operation | yes | no |
| 214 | `mcp_discover` | READ | default | operational | service_dispatch | yes | no |
| 215 | `mcp_health` | READ | default | operational | service_dispatch | yes | no |
| 216 | `mcp_resources` | READ | default | dependency_gated | service_dispatch | yes | no |
| 217 | `task_create` | EXECUTE | default | operational | service_dispatch | no | no |
| 218 | `task_status` | READ | default | operational | service_dispatch | yes | no |
| 219 | `task_cancel` | EXECUTE | default | operational | service_dispatch | no | no |
| 220 | `task_result` | READ | default | operational | service_dispatch | yes | no |
| 221 | `task_list` | READ | default | operational | service_dispatch | yes | no |
| 222 | `delegate` | EXECUTE | default | dependency_gated | service_dispatch | no | no |
| 223 | `delegate_status` | READ | default | dependency_gated | service_dispatch | yes | no |
| 224 | `delegate_cancel` | EXECUTE | default | dependency_gated | service_dispatch | no | no |
| 225 | `delegate_result` | READ | default | dependency_gated | service_dispatch | yes | no |
| 226 | `parallel_delegate` | EXECUTE | default | dependency_gated | service_dispatch | no | no |
| 227 | `permission_check` | READ | default | operational | deterministic_operation | yes | no |
| 228 | `permission_profile` | READ | default | operational | deterministic_operation | yes | no |
| 229 | `live_logs_query` | READ | default | operational | truthful_unavailable | yes | no |
| 230 | `live_logs_status` | READ | default | operational | truthful_unavailable | yes | no |
| 231 | `telemetry_dashboard` | READ | default | operational | deterministic_operation | yes | no |
| 232 | `context_economy_stats` | READ | default | operational | deterministic_operation | yes | no |
| 233 | `execution_plan` | READ | default | operational | deterministic_operation | yes | no |
| 234 | `repo_map` | READ | default | operational | service_dispatch | yes | no |
| 235 | `context_expand` | READ | default | operational | service_dispatch | yes | no |
| 236 | `recovery_status` | READ | default | operational | deterministic_operation | yes | no |
| 237 | `tool_schema_list` | READ | default | operational | deterministic_operation | yes | no |
| 238 | `tool_schema_register` | WRITE | default | operational | deterministic_operation | no | no |
| 239 | `capabilities` | READ | default | operational | deterministic_operation | yes | no |
| 240 | `tool_search` | READ | default | operational | deterministic_operation | yes | no |
| 241 | `tool_dynamic_filter` | READ | default | operational | deterministic_operation | yes | no |
| 242 | `tool_describe` | READ | default | operational | deterministic_operation | yes | no |
| 243 | `tool_categories` | READ | default | operational | deterministic_operation | yes | no |
| 244 | `tool_function_find` | READ | default | operational | deterministic_operation | yes | no |
| 245 | `tool_aliases` | READ | default | operational | deterministic_operation | yes | no |
| 246 | `mcp_hub` | READ | default | dependency_gated | service_dispatch | yes | no |
| 247 | `dev_context` | READ | default | operational | service_dispatch | yes | no |
| 248 | `recipe_catalog` | READ | default | operational | deterministic_operation | yes | no |
| 249 | `capture_screenshot` | READ | default | operational | service_dispatch | yes | no |
| 250 | `compare_screenshot` | READ | default | operational | deterministic_operation | yes | no |
| 251 | `dom_snapshot` | READ | default | operational | service_dispatch | yes | no |
| 252 | `layout_metadata` | READ | default | operational | service_dispatch | yes | no |
| 253 | `visual_context` | READ | default | operational | service_dispatch | yes | no |
| 254 | `inspect_workbook` | READ | default | operational | service_dispatch | yes | no |
| 255 | `compare_workbook_layout` | READ | default | dependency_gated | service_dispatch | yes | no |
| 256 | `render_excel_preview` | READ | default | dependency_gated | service_dispatch | yes | no |
| 257 | `inspect_pdf` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 258 | `compare_pdf_pages` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 259 | `project_profile_get` | READ | default | operational | service_dispatch | yes | no |
| 260 | `project_profile_set` | WRITE | default | operational | deterministic_operation | no | no |
| 261 | `handoff_context` | READ | default | operational | service_dispatch | yes | no |
| 262 | `benchmark_run` | EXECUTE | default | dependency_gated | service_dispatch | no | no |
| 263 | `regression_report` | READ | default | operational | deterministic_operation | yes | no |
| 264 | `sandbox_exec` | EXECUTE | default | dependency_gated | truthful_unavailable | no | no |
| 265 | `event_watch` | EXECUTE | default | dependency_gated | deterministic_operation | no | no |
| 266 | `crash_trace` | READ | default | dependency_gated | deterministic_operation | yes | no |
| 267 | `lsp_diagnostics` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 268 | `lsp_rename` | WRITE | default | dependency_gated | truthful_unavailable | no | no |
| 269 | `debug_attach` | EXECUTE | default | dependency_gated | truthful_unavailable | no | no |
| 270 | `debug_step` | EXECUTE | default | dependency_gated | truthful_unavailable | no | no |
| 271 | `git_worktree_spawn` | EXECUTE | default | dependency_gated | deterministic_operation | no | no |
| 272 | `git_worktree_remove` | DANGEROUS | default | dependency_gated | service_dispatch | no | yes |
| 273 | `db_inspect` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 274 | `db_query` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 275 | `office_ppt` | WRITE | default | dependency_gated | service_dispatch | no | no |
| 276 | `office_outlook` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 277 | `pdf_extract_tables` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 278 | `docx_merge` | WRITE | default | dependency_gated | service_dispatch | no | no |
| 279 | `self_heal_plan` | READ | default | operational | service_dispatch | yes | no |
| 280 | `self_heal_apply` | DANGEROUS | default | dependency_gated | service_dispatch | no | yes |
| 281 | `skills_import` | WRITE | default | operational | service_dispatch | no | no |
| 282 | `tool_batch` | EXECUTE | default | operational | service_dispatch | no | yes |
<!-- END GENERATED TOOL REGISTRY -->

## Protocol and result rules

- Tool names, permissions, annotations, and advertised state come from the live registry.
- Input validation is performed by the registered Zod schema before dispatch.
- Release verification fails when the generated inventory drifts from the runtime registry.
