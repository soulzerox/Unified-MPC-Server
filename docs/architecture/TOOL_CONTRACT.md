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

This complete inventory is generated from `ToolRegistry.listAll()`: **295 total tool definitions**. The runtime advertises **288 tools by default** and **295 tools when Codex delegation plus Agent Swarm is enabled** through `tools/list`.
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
| 76 | `skills_remove` | DANGEROUS | default | operational | service_dispatch | no | yes |
| 77 | `ponytail_session` | WRITE | default | operational | service_dispatch | no | no |
| 78 | `task_bootstrap` | READ | default | operational | service_dispatch | yes | no |
| 79 | `policy_snapshot` | READ | default | operational | service_dispatch | yes | no |
| 80 | `mcp_list` | READ | default | operational | service_dispatch | yes | no |
| 81 | `mcp_describe` | READ | default | operational | service_dispatch | yes | no |
| 82 | `mcp_install` | WRITE | default | operational | service_dispatch | no | no |
| 83 | `mcp_remove` | DANGEROUS | default | operational | service_dispatch | no | yes |
| 84 | `mcp_call` | DANGEROUS | default | operational | service_dispatch | no | yes |
| 85 | `merge_policy_get` | READ | default | operational | service_dispatch | yes | no |
| 86 | `merge_verification_run` | EXECUTE | default | operational | service_dispatch | no | no |
| 87 | `merge_verification_status` | READ | default | operational | service_dispatch | yes | no |
| 88 | `guarded_pr_merge` | DANGEROUS | default | operational | service_dispatch | no | yes |
| 89 | `merge_reconcile` | WRITE | default | operational | service_dispatch | no | no |
| 90 | `heavy_job_queue_status` | READ | default | operational | service_dispatch | yes | no |
| 91 | `canonical_index_status` | READ | default | operational | service_dispatch | yes | no |
| 92 | `canonical_gc_status` | READ | default | operational | service_dispatch | yes | no |
| 93 | `canonical_revision_list` | READ | default | operational | service_dispatch | yes | no |
| 94 | `code_query` | READ | default | operational | service_dispatch | yes | no |
| 95 | `code_impact` | READ | default | operational | service_dispatch | yes | no |
| 96 | `code_index` | WRITE | default | operational | service_dispatch | no | no |
| 97 | `code_review_evidence` | READ | default | operational | service_dispatch | yes | no |
| 98 | `rag_recall` | READ | default | operational | service_dispatch | yes | no |
| 99 | `rag_remember` | WRITE | default | operational | service_dispatch | no | no |
| 100 | `workspace_memory_record` | WRITE | default | operational | service_dispatch | no | no |
| 101 | `rag_forget` | DANGEROUS | default | operational | service_dispatch | no | yes |
| 102 | `rag_pre_edit_context` | READ | default | operational | service_dispatch | yes | no |
| 103 | `rag_code_search` | READ | default | operational | service_dispatch | yes | no |
| 104 | `rag_code_context` | READ | default | operational | service_dispatch | yes | no |
| 105 | `rag_code_blast_radius` | READ | default | operational | service_dispatch | yes | no |
| 106 | `rag_adopt_legacy_index` | WRITE | default | operational | service_dispatch | no | no |
| 107 | `rag_code_index` | WRITE | default | operational | service_dispatch | no | no |
| 108 | `rag_index_status` | READ | default | operational | service_dispatch | yes | no |
| 109 | `rag_index_job_list` | READ | default | operational | service_dispatch | yes | no |
| 110 | `rag_cancel_index` | WRITE | default | operational | service_dispatch | no | no |
| 111 | `rag_resolve_constraint` | WRITE | default | operational | service_dispatch | no | no |
| 112 | `rag_get_event` | READ | default | operational | service_dispatch | yes | no |
| 113 | `rag_memory_reconcile` | WRITE | default | operational | service_dispatch | no | no |
| 114 | `rag_code_reconcile` | WRITE | default | operational | service_dispatch | no | no |
| 115 | `workspace_context` | READ | default | operational | service_dispatch | yes | no |
| 116 | `workspace_context_continue` | READ | default | operational | service_dispatch | yes | no |
| 117 | `workspace_full_scan` | READ | default | operational | service_dispatch | yes | no |
| 118 | `workspace_full_scan_continue` | READ | default | operational | deterministic_operation | yes | no |
| 119 | `workspace_snapshot` | READ | default | operational | service_dispatch | yes | no |
| 120 | `context_broker_snapshot` | READ | default | operational | service_dispatch | yes | no |
| 121 | `context_broker_select_evidence` | READ | default | operational | service_dispatch | yes | no |
| 122 | `context_broker_fresh_evidence` | READ | default | operational | service_dispatch | yes | no |
| 123 | `context_broker_put_capsule` | WRITE | default | operational | service_dispatch | no | no |
| 124 | `context_broker_delegate` | WRITE | default | operational | service_dispatch | no | no |
| 125 | `context_broker_complete_delegation` | WRITE | default | operational | service_dispatch | no | no |
| 126 | `context_broker_acquire_lease` | WRITE | default | operational | service_dispatch | no | no |
| 127 | `context_broker_renew_lease` | WRITE | default | operational | service_dispatch | no | no |
| 128 | `context_broker_release_lease` | WRITE | default | operational | service_dispatch | no | no |
| 129 | `context_broker_release_leases_by_owner` | WRITE | default | operational | service_dispatch | no | no |
| 130 | `context_broker_reclaim` | WRITE | default | operational | service_dispatch | no | yes |
| 131 | `search_all` | READ | default | operational | service_dispatch | yes | no |
| 132 | `read_many_files` | READ | default | operational | service_dispatch | yes | no |
| 133 | `read_file_page` | READ | default | operational | service_dispatch | yes | no |
| 134 | `read_file_page_continue` | READ | default | operational | service_dispatch | yes | no |
| 135 | `workspace_index` | READ | default | operational | service_dispatch | no | no |
| 136 | `workspace_index_status` | READ | default | operational | service_dispatch | yes | no |
| 137 | `workspace_index_watch` | READ | default | operational | service_dispatch | no | no |
| 138 | `workspace_index_stop` | READ | default | operational | service_dispatch | no | no |
| 139 | `session_handoff` | READ | default | operational | service_dispatch | yes | no |
| 140 | `verify_incremental` | EXECUTE | default | operational | service_dispatch | no | no |
| 141 | `workspace_resume` | READ | default | operational | service_dispatch | yes | no |
| 142 | `run_goal` | WRITE | default | operational | service_dispatch | no | no |
| 143 | `retry_goal_workspace_admission` | WRITE | default | operational | service_dispatch | no | no |
| 144 | `rebase_goal_workspace` | WRITE | default | operational | service_dispatch | no | yes |
| 145 | `get_goal` | READ | default | operational | service_dispatch | yes | no |
| 146 | `checkpoint_goal` | WRITE | default | operational | service_dispatch | no | no |
| 147 | `finish_goal` | WRITE | default | operational | service_dispatch | no | no |
| 148 | `cancel_goal` | WRITE | default | operational | service_dispatch | no | yes |
| 149 | `reconcile_goals` | WRITE | default | operational | service_dispatch | no | no |
| 150 | `reconcile_goal_worktrees` | READ | default | operational | service_dispatch | yes | no |
| 151 | `list_goals` | READ | default | operational | service_dispatch | yes | no |
| 152 | `prepare_scheduled_continuation` | WRITE | default | operational | service_dispatch | no | no |
| 153 | `record_scheduled_continuation_receipt` | WRITE | default | operational | service_dispatch | no | no |
| 154 | `claim_scheduled_continuation` | WRITE | default | operational | service_dispatch | no | no |
| 155 | `get_scheduled_continuation` | READ | default | operational | service_dispatch | yes | no |
| 156 | `expedite_scheduled_continuation` | WRITE | default | operational | service_dispatch | no | no |
| 157 | `cancel_scheduled_continuation` | WRITE | default | operational | service_dispatch | no | yes |
| 158 | `symbol_search` | READ | default | operational | service_dispatch | yes | no |
| 159 | `find_definition` | READ | default | operational | service_dispatch | yes | no |
| 160 | `find_references` | READ | default | operational | service_dispatch | yes | no |
| 161 | `find_implementations` | READ | default | operational | service_dispatch | yes | no |
| 162 | `call_hierarchy` | READ | default | operational | service_dispatch | yes | no |
| 163 | `import_graph` | READ | default | operational | service_dispatch | yes | no |
| 164 | `dependency_graph` | READ | default | operational | service_dispatch | yes | no |
| 165 | `module_graph` | READ | default | operational | service_dispatch | yes | no |
| 166 | `type_search` | READ | default | operational | service_dispatch | yes | no |
| 167 | `trace_symbol` | READ | default | operational | service_dispatch | yes | no |
| 168 | `context_ranking` | READ | default | operational | deterministic_operation | yes | no |
| 169 | `debug_context` | READ | default | operational | service_dispatch | yes | no |
| 170 | `review_context` | READ | default | operational | service_dispatch | yes | no |
| 171 | `change_context` | READ | default | operational | service_dispatch | yes | no |
| 172 | `symbol_context` | READ | default | operational | service_dispatch | yes | no |
| 173 | `test_context` | READ | default | operational | service_dispatch | yes | no |
| 174 | `dependency_context` | READ | default | operational | service_dispatch | yes | no |
| 175 | `git_context` | READ | default | operational | service_dispatch | yes | no |
| 176 | `frontend_context` | READ | default | operational | service_dispatch | yes | no |
| 177 | `backend_context` | READ | default | operational | service_dispatch | yes | no |
| 178 | `route_intent` | READ | default | operational | deterministic_operation | yes | no |
| 179 | `recipe_list` | READ | default | operational | deterministic_operation | yes | no |
| 180 | `recipe_describe` | READ | default | operational | deterministic_operation | yes | no |
| 181 | `recipe_run` | EXECUTE | default | operational | deterministic_operation | no | no |
| 182 | `dry_run` | READ | default | operational | deterministic_operation | yes | no |
| 183 | `review_changes` | READ | default | operational | service_dispatch | yes | no |
| 184 | `changed_symbols` | READ | default | operational | service_dispatch | yes | no |
| 185 | `affected_modules` | READ | default | operational | service_dispatch | yes | no |
| 186 | `git_history_context` | READ | default | operational | service_dispatch | yes | no |
| 187 | `git_blame_context` | READ | default | operational | service_dispatch | yes | no |
| 188 | `discover_tests` | READ | default | operational | service_dispatch | yes | no |
| 189 | `run_affected_tests` | EXECUTE | default | operational | service_dispatch | no | no |
| 190 | `test_failures` | READ | default | operational | service_dispatch | yes | no |
| 191 | `coverage_context` | READ | default | operational | service_dispatch | yes | no |
| 192 | `test_history` | READ | default | operational | service_dispatch | yes | no |
| 193 | `cache_stats` | READ | default | operational | deterministic_operation | yes | no |
| 194 | `cache_clear` | WRITE | default | operational | deterministic_operation | no | no |
| 195 | `cache_invalidate` | WRITE | default | operational | deterministic_operation | no | no |
| 196 | `hook_list` | READ | default | operational | deterministic_operation | yes | no |
| 197 | `hook_register` | WRITE | default | operational | deterministic_operation | no | no |
| 198 | `hook_remove` | WRITE | default | operational | deterministic_operation | no | no |
| 199 | `skill_match` | READ | default | operational | service_dispatch | yes | no |
| 200 | `skill_load` | READ | default | operational | service_dispatch | yes | no |
| 201 | `plugin_install` | WRITE | default | operational | truthful_unavailable | no | no |
| 202 | `plugin_list` | READ | default | operational | deterministic_operation | yes | no |
| 203 | `plugin_enable` | WRITE | default | operational | truthful_unavailable | no | no |
| 204 | `plugin_disable` | WRITE | default | operational | truthful_unavailable | no | no |
| 205 | `plugin_remove` | DANGEROUS | default | operational | truthful_unavailable | no | yes |
| 206 | `session_context` | READ | default | operational | deterministic_operation | yes | no |
| 207 | `session_checkpoint` | WRITE | default | operational | deterministic_operation | no | no |
| 208 | `session_resume` | READ | default | operational | deterministic_operation | yes | no |
| 209 | `session_history` | READ | default | operational | deterministic_operation | yes | no |
| 210 | `response_mode` | READ | default | operational | deterministic_operation | yes | no |
| 211 | `inspect_web_app` | READ | default | operational | service_dispatch | yes | no |
| 212 | `debug_ui` | READ | default | operational | service_dispatch | yes | no |
| 213 | `capture_ui_state` | READ | default | operational | service_dispatch | yes | no |
| 214 | `form_context` | READ | default | operational | service_dispatch | yes | no |
| 215 | `network_context` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 216 | `console_context` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 217 | `browser_debug_context` | READ | default | operational | service_dispatch | yes | no |
| 218 | `windows_environment` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 219 | `service_context` | READ | default | operational | deterministic_operation | yes | no |
| 220 | `process_context` | READ | default | operational | deterministic_operation | yes | no |
| 221 | `port_context` | READ | default | operational | deterministic_operation | yes | no |
| 222 | `registry_context` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 223 | `event_log_context` | READ | default | operational | deterministic_operation | yes | no |
| 224 | `installed_runtime_context` | READ | default | operational | deterministic_operation | yes | no |
| 225 | `path_context` | READ | default | operational | deterministic_operation | yes | no |
| 226 | `startup_context` | READ | default | operational | deterministic_operation | yes | no |
| 227 | `mcp_discover` | READ | default | operational | service_dispatch | yes | no |
| 228 | `mcp_health` | READ | default | operational | service_dispatch | yes | no |
| 229 | `mcp_resources` | READ | default | dependency_gated | service_dispatch | yes | no |
| 230 | `task_create` | EXECUTE | default | operational | service_dispatch | no | no |
| 231 | `task_status` | READ | default | operational | service_dispatch | yes | no |
| 232 | `task_cancel` | EXECUTE | default | operational | service_dispatch | no | no |
| 233 | `task_result` | READ | default | operational | service_dispatch | yes | no |
| 234 | `task_list` | READ | default | operational | service_dispatch | yes | no |
| 235 | `delegate` | EXECUTE | default | dependency_gated | service_dispatch | no | no |
| 236 | `delegate_status` | READ | default | dependency_gated | service_dispatch | yes | no |
| 237 | `delegate_cancel` | EXECUTE | default | dependency_gated | service_dispatch | no | no |
| 238 | `delegate_result` | READ | default | dependency_gated | service_dispatch | yes | no |
| 239 | `parallel_delegate` | EXECUTE | default | dependency_gated | service_dispatch | no | no |
| 240 | `permission_check` | READ | default | operational | deterministic_operation | yes | no |
| 241 | `permission_profile` | READ | default | operational | deterministic_operation | yes | no |
| 242 | `live_logs_query` | READ | default | operational | truthful_unavailable | yes | no |
| 243 | `live_logs_status` | READ | default | operational | truthful_unavailable | yes | no |
| 244 | `telemetry_dashboard` | READ | default | operational | deterministic_operation | yes | no |
| 245 | `context_economy_stats` | READ | default | operational | deterministic_operation | yes | no |
| 246 | `execution_plan` | READ | default | operational | deterministic_operation | yes | no |
| 247 | `repo_map` | READ | default | operational | service_dispatch | yes | no |
| 248 | `context_expand` | READ | default | operational | service_dispatch | yes | no |
| 249 | `recovery_status` | READ | default | operational | deterministic_operation | yes | no |
| 250 | `tool_schema_list` | READ | default | operational | deterministic_operation | yes | no |
| 251 | `tool_schema_register` | WRITE | default | operational | deterministic_operation | no | no |
| 252 | `capabilities` | READ | default | operational | deterministic_operation | yes | no |
| 253 | `tool_search` | READ | default | operational | deterministic_operation | yes | no |
| 254 | `tool_dynamic_filter` | READ | default | operational | deterministic_operation | yes | no |
| 255 | `tool_describe` | READ | default | operational | deterministic_operation | yes | no |
| 256 | `tool_categories` | READ | default | operational | deterministic_operation | yes | no |
| 257 | `tool_function_find` | READ | default | operational | deterministic_operation | yes | no |
| 258 | `tool_aliases` | READ | default | operational | deterministic_operation | yes | no |
| 259 | `mcp_hub` | READ | default | dependency_gated | service_dispatch | yes | no |
| 260 | `dev_context` | READ | default | operational | service_dispatch | yes | no |
| 261 | `recipe_catalog` | READ | default | operational | deterministic_operation | yes | no |
| 262 | `capture_screenshot` | READ | default | operational | service_dispatch | yes | no |
| 263 | `compare_screenshot` | READ | default | operational | deterministic_operation | yes | no |
| 264 | `dom_snapshot` | READ | default | operational | service_dispatch | yes | no |
| 265 | `layout_metadata` | READ | default | operational | service_dispatch | yes | no |
| 266 | `visual_context` | READ | default | operational | service_dispatch | yes | no |
| 267 | `inspect_workbook` | READ | default | operational | service_dispatch | yes | no |
| 268 | `compare_workbook_layout` | READ | default | dependency_gated | service_dispatch | yes | no |
| 269 | `render_excel_preview` | READ | default | dependency_gated | service_dispatch | yes | no |
| 270 | `inspect_pdf` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 271 | `compare_pdf_pages` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 272 | `project_profile_get` | READ | default | operational | service_dispatch | yes | no |
| 273 | `project_profile_set` | WRITE | default | operational | deterministic_operation | no | no |
| 274 | `handoff_context` | READ | default | operational | service_dispatch | yes | no |
| 275 | `benchmark_run` | EXECUTE | default | dependency_gated | service_dispatch | no | no |
| 276 | `regression_report` | READ | default | operational | deterministic_operation | yes | no |
| 277 | `sandbox_exec` | EXECUTE | default | dependency_gated | truthful_unavailable | no | no |
| 278 | `event_watch` | EXECUTE | default | dependency_gated | deterministic_operation | no | no |
| 279 | `crash_trace` | READ | default | dependency_gated | deterministic_operation | yes | no |
| 280 | `lsp_diagnostics` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 281 | `lsp_rename` | WRITE | default | dependency_gated | truthful_unavailable | no | no |
| 282 | `debug_attach` | EXECUTE | default | dependency_gated | truthful_unavailable | no | no |
| 283 | `debug_step` | EXECUTE | default | dependency_gated | truthful_unavailable | no | no |
| 284 | `git_worktree_spawn` | EXECUTE | default | dependency_gated | deterministic_operation | no | no |
| 285 | `git_worktree_remove` | DANGEROUS | default | dependency_gated | service_dispatch | no | yes |
| 286 | `db_inspect` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 287 | `db_query` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 288 | `office_ppt` | WRITE | default | dependency_gated | service_dispatch | no | no |
| 289 | `office_outlook` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 290 | `pdf_extract_tables` | READ | default | dependency_gated | truthful_unavailable | yes | no |
| 291 | `docx_merge` | WRITE | default | dependency_gated | service_dispatch | no | no |
| 292 | `self_heal_plan` | READ | default | operational | service_dispatch | yes | no |
| 293 | `self_heal_apply` | DANGEROUS | default | dependency_gated | service_dispatch | no | yes |
| 294 | `skills_import` | WRITE | default | operational | service_dispatch | no | no |
| 295 | `tool_batch` | EXECUTE | default | operational | service_dispatch | no | yes |
<!-- END GENERATED TOOL REGISTRY -->

## Protocol and result rules

- Tool names, permissions, annotations, and advertised state come from the live registry.
- Input validation is performed by the registered Zod schema before dispatch.
- Release verification fails when the generated inventory drifts from the runtime registry.
