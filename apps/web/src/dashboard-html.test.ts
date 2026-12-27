import { describe, expect, it } from 'vitest';
import { renderDashboardHtml } from './dashboard-html.js';
import { formatRuntimeTraceContext, formatRuntimeTraceRows, transitionBackendConnectionState } from './ui/client-script.js';

describe('Dashboard HTML Reactive SPA', () => {
  it('renders complete HTML shell with Obsidian styling', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('Unified-MPC-Server');
    expect(html).toContain('Obsidian Telemetry');
    expect(html).toContain('--canvas:           #090A0C;');
  });

  it('renders only the live artifact commit identity in the header', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('id="build-commit"');
    expect(html).toContain('identity.buildShortCommit');
    expect(html).not.toContain('v4.61.0');
    expect(html).not.toContain('identity.buildVersion || identity.version');
    expect(html).toContain('setInterval(loadStatus, 5000)');
  });

  it('contains client-side JavaScript for live reactivity', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('<script>');
    expect(html).toContain('</script>');
    expect(html).toContain("let backendConnectionState = 'unknown'");
    expect(html).toContain('if (statusRefreshInFlight) return');
    expect(html).toContain("logEvent('ERROR', 'Backend unavailable: '");
    expect(html).toContain("logEvent('SUCCESS', 'Backend connection restored')");
    expect(html).toContain('Connector Recovery');
    expect(html).toContain('connectorRegistration.recoveryState');
    expect(html).toContain('connectorRegistration.reason');
    expect(html).toContain('connectorRegistration.action');
    expect(html).toContain('Continuation Action');
    expect(html).toContain('continuation.diagnosis');
    expect(html).toContain('continuation.action');
    expect(html).toContain('if (isBackendTransportError(err)) noteBackendUnavailable(err)');
  });

  it('coalesces backend transport outages, emits one recovery, and leaves polling eligible to resume', () => {
    let state: 'unknown' | 'available' | 'unavailable' = 'unknown';
    const events: Array<string | null> = [];
    for (const next of ['unavailable', 'unavailable', 'available', 'available'] as const) {
      const transition = transitionBackendConnectionState(state, next);
      state = transition.state;
      events.push(transition.event);
    }
    expect(events).toEqual(['unavailable', null, 'recovered', null]);

    const html = renderDashboardHtml();
    expect(html).toContain('finally {');
    expect(html).toContain('statusRefreshInFlight = false');
    expect(html).toContain('setInterval(loadStatus, 5000)');
    expect(html).toContain("if (isBackendTransportError(err)) noteBackendUnavailable(err)");
    expect(html).toContain("logEvent('WARN', 'Status refresh failed: '");
  });

  it('wires telemetry and policy API endpoints in script', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('/api/status');
    expect(html).toContain('/api/runtime-diagnostics');
    expect(html).toContain('/api/workspaces');
    expect(html).toContain('/api/policies');
    expect(html).toContain('/api/policies/sync');
    expect(html).toContain('/api/chatgpt-gateway/status');
    expect(html).toContain('/api/chatgpt-web/connect');
  });

  it('renders project goals collapsed by default and lazy-loads them with Select Goal/Open actions', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('project-goals-toggle');
    expect(html).toContain('loadWorkspaceGoals');
    expect(html).toContain("'/goals'");
    expect(html).toContain("'/continue'");
    expect(html).toContain('goal-continue-btn');
    expect(html).toContain('Select Goal');
    expect(html).toContain('goal-open-btn');
    expect(html).toContain('No open goals');
  });

  it('keeps Web context separate from authoritative concurrent Goal runtime state', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('Projects — Context & Runtime');
    expect(html).toContain('<th>Scope</th>');
    expect(html).toContain('<th>Default</th>');
    expect(html).toContain('<th>Runtime</th>');
    expect(html).toContain("active ? 'In Scope' : 'Out of Scope'");
    expect(html).toContain("primary ? 'Default' : '—'");
    expect(html).toContain('Set Default');
    expect(html).toContain("active ? 'Remove from Scope' : 'Add to Scope'");
    expect(html).toContain("preferredGoalId === goal.goalId ? 'Preferred' : 'Select Goal'");
    expect(html).toContain('Preferred goal');
    expect(html).toContain("selected.textContent = 'Preferred goal'");
    expect(html).toContain("preferred.textContent = 'Preferred goal'");
    expect(html).toContain('Preferred goal updated; execution was not started');
    expect(html).toContain('Selection scope does not start, pause, or cancel project execution');
    expect(html).toContain('Unregister this project from Unified-MPC');
    expect(html).toContain('without deleting its source directory or changing runtime execution');
    expect(html).toContain('does not stop or cancel running work');
    expect(html).toContain('Project unregistered from Unified-MPC');
    expect(html).toContain("emptyRow(7, 'Failed to load projects: '");
    expect(html).not.toContain("emptyRow(6, 'Failed to load projects: '");
    expect(html).toContain("'/goal-runtime'");
    expect(html).toContain("new EventSource('/api/goal-runtime/events')");
    expect(html).not.toContain("'/api/workspaces/' + encodeURIComponent(workspace.id) + '/goal-runtime/events'");
    expect((html.match(/new EventSource\(/g) || []).length).toBe(1);
    expect(html).toContain('const workspaceRuntimeRefreshControllers = new Map()');
    expect(html).toContain("cachedWorkspaces.some((workspace) => workspace.id === workspaceId)");
    expect(html).toContain('fetchWithTimeout(endpoint, { signal: controller.signal })');
    expect(html).toContain('if (controller) controller.abort()');
    expect(html).toContain("stream.addEventListener('goal-runtime-snapshot'");
    expect(html).toContain("stream.addEventListener('goal-runtime-event', (event) => {");
    expect(html).toContain('noteWorkspaceRuntimeEvent(workspaceId, data)');
    expect(html).toContain('const WORKSPACE_RUNTIME_REFRESH_CONCURRENCY = 2');
    expect(html).toContain('workspaceRuntimeRefreshActive < WORKSPACE_RUNTIME_REFRESH_CONCURRENCY');
    expect(html).toContain("err?.code === 'request_timeout'");
    expect(html).toContain('Workspace selection reconciled after response timeout');
    expect(html).toContain('Workspace removal reconciled after response timeout');
    expect(html).toContain('Number(record.lastEventSequence) >= sequence');
    expect(html).toContain('Projection catching up');
    expect(html).toContain("'Integration: ' + runtimeProjection.integrationState");
    expect(html).toContain('Runtime blocker: ');
    expect(html).not.toContain("addCell(row, active ? 'Active' : 'Inactive')");
    expect(html).not.toContain("addCell(row, primary ? 'Primary' : '—')");
  });


  it('renders read-only Goal Workspace cleanup diagnostics without destructive controls', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('Goal Workspace Cleanup');
    expect(html).toContain('Read-only lifecycle evaluation');
    expect(html).toContain('id="cleanup-evaluations-refresh-btn"');
    expect(html).toContain('id="cleanup-evaluations-body"');
    expect(html).toContain('/api/workspaces/cleanup-evaluations');
    expect(html).toContain('Durable refs');
    expect(html).toContain('Retention pending');
    expect(html).toContain('Unknown (fail-closed)');
    expect(html).not.toContain('id="cleanup-workspace-delete-btn"');
    expect(html).not.toContain('id="cleanup-workspace-run-btn"');
  });

  it('renders a user-editable P1-Pn policy editor with reorder and save controls', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('policy-add-btn');
    expect(html).toContain('policy-save-btn');
    expect(html).toContain('policy-priority-input');
    expect(html).toContain('savePolicies');
    expect(html).toContain("fetchWithTimeout('/api/policies'");
  });

  it('keeps extension inventory and pruning in WebUI but removes all install surfaces', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('/api/servers');
    expect(html).toContain('/api/skills');
    expect(html).toContain('/api/servers/prune');
    expect(html).toContain('/api/skills/prune');
    expect(html).toContain('LLM-managed');
    for (const forbidden of [
      '/api/skills/install',
      '/api/servers/install',
      'install-skill-modal',
      'install-server-modal',
      'workbench-skill-form',
      'workbench-server-form',
      'servers-view-install-btn',
      'skills-view-install-btn',
      'id="view-install"',
      'id="nav-install"',
    ]) expect(html).not.toContain(forbidden);
  });

  it('renders canonical installed-state diagnostics for Skills and MCP servers', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('/api/extensions/canonical');
    expect(html).toContain('id="canonical-server-diagnostics"');
    expect(html).toContain('id="canonical-server-diagnostics-body"');
    expect(html).toContain('id="canonical-skill-diagnostics"');
    expect(html).toContain('id="canonical-skill-diagnostics-body"');
    expect(html).toContain('Canonical Installed State');
    expect(html).toContain('Registry generation');
    expect(html).toContain('Active generation');
    expect(html).toContain('Compatibility');
    expect(html).toContain('Provenance');
  });

  it('contains live inventory and opaque-ID prune workflows', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('/api/servers');
    expect(html).toContain('/api/skills');
    expect(html).toContain('/api/servers/prune');
    expect(html).toContain('/api/skills/prune');
    expect(html).toContain('serverId');
    expect(html).toContain('prune-server-btn');
    expect(html).not.toContain('pid:');
  });

  it('enforces gated connect button logic matching BRIDGE_HEALTHY in client script', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('BRIDGE_HEALTHY');
    expect(html).toContain('connect-btn');
  });

  it('shows persisted gateway configuration state separately from write-only credentials', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('id="settings-persistence-status"');
    expect(html).toContain('Loading persisted configuration');
    expect(html).toContain('Never configured');
    expect(html).toContain('Loaded from persisted storage');
    expect(html).toContain('Partial persisted configuration');
    expect(html).toContain('Persisted configuration load failed');
    expect(html).toContain('data.persistence');
    expect(html).toContain('settings-api-token');
    expect(html).toContain('(write-only)');
  });

  it('shows top-level API errors and reloads after stale capability expiry', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('const error = data?.error ?? data?.message;');
    expect(html).toContain('Capability expired; reloading dashboard');
  });

  it('routes every remaining dashboard mutation through shared capability-expiry recovery', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('async function mutationJson(');
    expect(html).toContain('Capability expired; reloading dashboard');
    expect(html).toContain('window.location.reload()');

    for (const endpoint of [
      '/api/cloudflare/reconcile',
      '/api/policies/sync',
      '/api/chatgpt-web/connect',
      '/api/chatgpt-gateway/start',
      '/api/chatgpt-gateway/stop',
      '/api/chatgpt-web/disconnect',
      '/api/skills/prune',
      '/api/servers/prune',
    ]) {
      expect(html).toContain(`mutationJson('${endpoint}'`);
    }
  });

  it('renders modular tab navigation views for management subsystems', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('id="view-dashboard"');
    expect(html).toContain('id="view-approvals"');
    expect(html).toContain('id="view-servers"');
    expect(html).toContain('id="view-skills"');
    expect(html).toContain('id="view-policies"');
    expect(html).toContain('id="view-chatgpt"');
    expect(html).toContain('id="view-logs"');
    expect(html).not.toContain('id="view-install"');
  });

  it('offers a read-only approval inbox that never decides in the browser', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('id="nav-approvals"');
    expect(html).toContain('id="approval-workspace-select"');
    expect(html).toContain('id="approvals-pending"');
    expect(html).toContain('id="approvals-history-body"');
    expect(html).toContain("fetchWithTimeout('/api/approvals?workspaceId=' + encodeURIComponent(workspaceId))");
    expect(html).toContain('This page never grants, revives or spends a request.');
    // A deep link to #approvals runs before the first workspace load, and a slow
    // response for a previous project must not overwrite the current inbox.
    expect(html).toContain('if (cachedWorkspaces.length === 0) {');
    expect(html).toContain('approvalsRequestSeq');
    // An unreadable project list is an error, not "no project registered".
    expect(html).toContain('Approval inbox unavailable: the project list could not be read.');
    expect(html).toContain('unified-mpc approvals decide');
    // A past-deadline row is not actionable: the derived expiry has to say so
    // instead of inviting a decision the gate will refuse.
    expect(html).toContain('Deadline passed. A decision is refused');
    // No approve/deny control exists here: the decision stays in the operator CLI.
    expect(html).not.toContain("mutationJson('/api/approvals");
  });

  it('presents the overview architecture as static architecture and reachability, not subsystem runtime health', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('topology-canvas-container');
    expect(html).toContain('canvas-svg');
    expect(html).toContain('Control Plane Architecture');
    expect(html).toContain('MCP Clients');
    expect(html).toContain('Web / CLI / IDEs');
    expect(html).toContain('Host Adapters');
    expect(html).toContain('Control Plane & Gateway Status');
    expect(html).toContain('Control Plane Reachability');
    expect(html).toContain('UNIFIED CONTROL');
    expect(html).not.toContain('Obsidian Control Plane Topology');
    expect(html).not.toContain('Subsystem Status & Downstream Servers');
  });

  it('formats recent trace rows newest-first with bounded attributes and explicit unavailable state', () => {
    expect(formatRuntimeTraceRows(null)).toBeNull();
    expect(formatRuntimeTraceRows('not-an-array')).toBeNull();
    expect(formatRuntimeTraceRows([])).toEqual([]);

    const traces = Array.from({ length: 25 }, (_, index) => ({
      context: {
        traceId: 'trace-' + String(index + 1),
        spanId: 'span-' + String(index + 1),
      },
      timestampMs: 1_000 + index,
      attributes: {
        'tool.name': 'read_file',
        'tool.sequence': index + 1,
        'tool.long': index === 24 ? 'x'.repeat(400) : 'x',
      },
    }));
    const rows = formatRuntimeTraceRows(traces);
    expect(rows).toHaveLength(20);
    expect(rows?.[0]?.traceId).toBe('trace-25');
    expect(rows?.[19]?.traceId).toBe('trace-6');
    expect(rows?.[0]?.time).not.toBe('—');
    expect(rows?.[0]?.attributes).toContain('tool.name=read_file');
    expect(rows?.[0]?.attributes).toContain('tool.sequence=25');
    expect(rows?.[0]?.attributes.endsWith('…')).toBe(true);
    expect(rows?.[0]?.attributes.length).toBe(301);
    expect(rows?.[0]?.context).toBe('—');

    const html = renderDashboardHtml();
    expect(html).toContain('const formatRuntimeTraceContext =');
    expect(html).toContain('const formatRuntimeTraceRows =');
    expect(html).toContain('formatRuntimeTraceRows(traces)');
    expect(html).toContain('<th>Context</th>');
  });

  it('formats bounded trace context references without raw payloads', () => {
    expect(formatRuntimeTraceContext(null)).toBe('—');
    expect(formatRuntimeTraceContext({})).toBe('—');
    expect(formatRuntimeTraceContext({
      traceId: 'a'.repeat(32),
      parentSpanId: 'b'.repeat(16),
      workspaceId: 'ws-1',
      goalId: 'goal-1',
      executionGeneration: 3,
      capabilityId: 'cap-1',
      workerId: 'worker-1',
      rawPrompt: 'SHOULD_NOT_APPEAR',
    })).toBe('parentSpanId=' + 'b'.repeat(16) + ' · workspaceId=ws-1 · goalId=goal-1 · capabilityId=cap-1 · workerId=worker-1 · executionGeneration=3');

    const long = formatRuntimeTraceContext({
      projectId: 'p'.repeat(300),
      workspaceId: 'w'.repeat(300),
    });
    expect(long.length).toBe(301);
    expect(long.endsWith('…')).toBe(true);
  });

  it('renders authoritative MCP process memory and retention diagnostics without project-health inference', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('Logs / Diagnostics');
    expect(html).toContain('id="stat-runtime-rss"');
    expect(html).toContain('id="runtime-diagnostics-panel"');
    expect(html).toContain('id="runtime-rss"');
    expect(html).toContain('id="runtime-heap-used"');
    expect(html).toContain('id="runtime-retention-body"');
    expect(html).toContain('id="runtime-traces-body"');
    expect(html).toContain('Recent local trace projection');
    expect(html).toContain('renderRuntimeTraces');
    expect(html).toContain('Local MCP process');
    expect(html).toContain('/api/runtime-diagnostics');
    expect(html).toContain('activityCompletedEntryLimit');
    expect(html).toContain('traceEntries');
    expect(html).toContain('traceDroppedEntries');
    expect(html).toContain('traceExpiredEntries');
    expect(html).toContain('Trace buffer entries');
    expect(html).toContain('no process-authoritative owner is exposed');
    expect(html).toContain("typeof value === 'number'");
    expect(html).not.toContain('Project memory pressure');
  });


  it('implements the responsive design contract for tablet and mobile viewports', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('@media (max-width: 1024px)');
    expect(html).toContain('@media (max-width: 640px)');
    expect(html).toContain('@media (max-width: 420px)');
    expect(html).toContain('.dashboard-grid > *');
    expect(html).toContain('.table-responsive th:first-child');
    expect(html).toContain('min-height: 44px');
    expect(html).toContain('#gateway-stepper');
    expect(html).toContain('max-height: calc(100vh - 32px)');
    expect(html).toContain('#server-search-input');
    expect(html).toContain('#logs-filter-text');
  });

  it('wires real-time telemetry log terminal and /api/logs', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('terminal-box');
    expect(html).toContain('terminal-log-body');
    expect(html).toContain('/api/logs');
  });
});
