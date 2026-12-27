export type BackendConnectionState = 'unknown' | 'available' | 'unavailable';
export type BackendConnectionEvent = 'unavailable' | 'recovered' | null;

/**
 * The newest-generation skip suffix the Structural Generations card prints.
 *
 * Absent coverage stays silent: a generation written before discovery recorded skips says
 * nothing, which is not the same claim as a recorded "nothing was skipped". Reasons are
 * printed in a stable order so the card does not reshuffle between polls.
 */
export function formatStructuralSkippedSuffix(latest: unknown): string {
  if (!latest || typeof latest !== 'object') return '';
  const record = latest as Record<string, unknown>;
  if (typeof record.skippedCount !== 'number') return '';
  const parts: string[] = [];
  const reasons = record.skippedReasons;
  if (reasons && typeof reasons === 'object' && !Array.isArray(reasons)) {
    for (const key of Object.keys(reasons).sort()) {
      parts.push(key + '=' + String((reasons as Record<string, unknown>)[key]));
    }
  }
  return ' skipped ' + String(record.skippedCount)
    + (record.skippedTruncated === true ? ' (truncated)' : '')
    + (parts.length > 0 ? ' [' + parts.join(', ') + ']' : '');
}

export function transitionBackendConnectionState(
  current: BackendConnectionState,
  next: 'available' | 'unavailable',
): { readonly state: BackendConnectionState; readonly event: BackendConnectionEvent } {
  if (next === 'unavailable') {
    return current === 'unavailable'
      ? { state: 'unavailable', event: null }
      : { state: 'unavailable', event: 'unavailable' };
  }
  return current === 'unavailable'
    ? { state: 'available', event: 'recovered' }
    : { state: 'available', event: null };
}

export interface RuntimeTraceRow {
  readonly time: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly context: string;
  readonly attributes: string;
}

export function formatRuntimeTraceContext(context: unknown): string {
  if (!context || typeof context !== 'object' || Array.isArray(context)) return '—';
  const record = context as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of [
    'parentSpanId',
    'projectId',
    'workspaceId',
    'goalId',
    'executionId',
    'taskId',
    'toolCallId',
    'capabilityId',
    'workerId',
    'sourceSnapshotId',
    'evidenceId',
  ]) {
    const value = record[key];
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed.length === 0) continue;
    parts.push(key + '=' + trimmed.slice(0, 256));
  }
  const generation = record.executionGeneration;
  if (typeof generation === 'number' && Number.isSafeInteger(generation) && generation >= 0) {
    parts.push('executionGeneration=' + String(generation));
  }
  const summary = parts.join(' · ');
  return summary.length > 300 ? summary.slice(0, 300) + '…' : (summary || '—');
}

export function formatRuntimeTraceRows(traces: unknown): readonly RuntimeTraceRow[] | null {
  if (!Array.isArray(traces)) return null;
  const rows: RuntimeTraceRow[] = [];
  for (const entry of traces.slice(-20).reverse()) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const rawContext = record.context;
    const context = rawContext !== null && typeof rawContext === 'object' && !Array.isArray(rawContext)
      ? rawContext as Record<string, unknown>
      : {};
    const rawAttributes = record.attributes;
    const attributes = rawAttributes !== null && typeof rawAttributes === 'object' && !Array.isArray(rawAttributes)
      ? rawAttributes as Record<string, unknown>
      : {};
    const timestamp = typeof record.timestampMs === 'number' && Number.isFinite(record.timestampMs)
      ? new Date(record.timestampMs).toLocaleTimeString()
      : '—';
    const attributeSummary = Object.entries(attributes).map(([key, value]) => key + '=' + String(value)).join(' · ');
    rows.push({
      time: timestamp,
      traceId: typeof context.traceId === 'string' ? context.traceId : '—',
      spanId: typeof context.spanId === 'string' ? context.spanId : '—',
      context: formatRuntimeTraceContext(context),
      attributes: attributeSummary.length > 300 ? attributeSummary.slice(0, 300) + '…' : (attributeSummary || '—'),
    });
  }
  return rows;
}

export function getClientScriptJs(): string {
  return `
    const transitionBackendConnectionState = ${transitionBackendConnectionState.toString()};
    const formatStructuralSkippedSuffix = ${formatStructuralSkippedSuffix.toString()};
    const formatRuntimeTraceContext = ${formatRuntimeTraceContext.toString()};
    const formatRuntimeTraceRows = ${formatRuntimeTraceRows.toString()};
    (function () {
      let activeTab = 'dashboard';
      let currentLogs = [];
      let cachedServers = [];
      let cachedSkills = [];
      let cachedCanonicalExtensions = null;
      let cachedPolicies = [];
      let cachedWorkspaces = [];
      let workspaceSelection = null;
      let approvalsWorkspaceId = '';
      let approvalsRequestSeq = 0;
      let approvalsWorkspaceReadFailed = false;
      const workspaceRuntime = new Map();
      let workspaceRuntimeStream = null;
      let workspaceRuntimeStreamWorkspaceKey = '';
      let workspaceRuntimeFallbackTimer = null;
      let workspaceRuntimeFallbackIndex = 0;
      const workspaceRuntimeRefreshes = new Map();
      const workspaceRuntimeRefreshPending = new Set();
      const workspaceRuntimeRefreshControllers = new Map();
      const workspaceRuntimeTargets = new Map();
      const workspaceRuntimeCatchupTimers = new Map();
      const workspaceRuntimeCatchupAttempts = new Map();
      const WORKSPACE_RUNTIME_REFRESH_CONCURRENCY = 2;
      const workspaceRuntimeRefreshQueue = [];
      let workspaceRuntimeRefreshActive = 0;
      const workspaceGoals = new Map();
      const expandedWorkspaceGoals = new Set();
      const loadingWorkspaceGoals = new Set();
      const openGoalDetails = new Set();

      function showToast(message, isError = false) {
        const toast = document.getElementById('toast');
        if (!toast) return;
        toast.textContent = message;
        toast.style.borderColor = isError ? 'var(--status-offline)' : 'var(--action-primary)';
        toast.style.display = 'block';
        setTimeout(() => { toast.style.display = 'none'; }, 4000);
      }

      function errorMessage(data, fallback) {
        const error = data?.error ?? data?.message;
        if (typeof error === 'string') return error;
        if (error && typeof error.message === 'string') return error.message;
        return fallback;
      }

      function formatBytes(value) {
        const bytes = Number(value);
        if (!Number.isFinite(bytes) || bytes < 0) return '—';
        if (bytes < 1024) return Math.round(bytes) + ' B';
        const units = ['KiB', 'MiB', 'GiB', 'TiB'];
        let amount = bytes;
        let unit = -1;
        do {
          amount /= 1024;
          unit += 1;
        } while (amount >= 1024 && unit < units.length - 1);
        return (amount >= 100 ? amount.toFixed(0) : amount >= 10 ? amount.toFixed(1) : amount.toFixed(2)) + ' ' + units[unit];
      }

      function setText(id, value) {
        const element = document.getElementById(id);
        if (element) element.textContent = value;
      }

      function renderRuntimeRetention(retention) {
        const body = document.getElementById('runtime-retention-body');
        if (!body) return;
        body.replaceChildren();
        const rows = [
          ['Tasks', 'tasks'],
          ['Checkpoints', 'checkpoints'],
          ['Hooks', 'hooks'],
          ['Plugins', 'plugins'],
          ['Session entries', 'sessionEntries'],
          ['Worktrees', 'worktrees'],
          ['Activity in-flight', 'activityInflight'],
          ['Activity completed', 'activityCompletedEntries', 'activityCompletedEntryLimit'],
          ['Incremental verification', 'incrementalVerificationEntries'],
          ['Context ledger', 'contextLedgerEntries'],
          ['Tool availability subscriptions', 'toolAvailabilitySubscriptions'],
          ['Trace buffer entries', 'traceEntries'],
          ['Trace dropped entries', 'traceDroppedEntries'],
          ['Trace expired entries', 'traceExpiredEntries'],
        ];
        const formatCounter = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? String(value) : '—';
        for (const [label, key, limitKey] of rows) {
          const row = document.createElement('tr');
          addCell(row, label);
          addCell(row, formatCounter(retention?.[key]), 'mono');
          addCell(row, limitKey ? formatCounter(retention?.[limitKey]) : '—', 'mono');
          body.appendChild(row);
        }
      }

      function renderRuntimeTraces(traces) {
        const body = document.getElementById('runtime-traces-body');
        if (!body) return;
        const rows = formatRuntimeTraceRows(traces);
        if (rows === null) {
          body.replaceChildren(emptyRow(5, 'Local trace projection unavailable'));
          return;
        }
        if (rows.length === 0) {
          body.replaceChildren(emptyRow(5, 'No trace entries buffered'));
          return;
        }
        const fragment = document.createDocumentFragment();
        for (const item of rows) {
          const row = document.createElement('tr');
          addCell(row, item.time, 'mono');
          addCell(row, item.traceId, 'mono');
          addCell(row, item.spanId, 'mono');
          addCell(row, item.context, 'mono');
          addCell(row, item.attributes, 'mono');
          fragment.appendChild(row);
        }
        body.replaceChildren(fragment);
      }

      const REQUEST_TIMEOUT_MS = 8000;

      function isRequestTimeout(err) {
        return err?.code === 'request_timeout';
      }

      /**
       * fetchWithTimeout clears its own timer once headers arrive, so a stalled body
       * would otherwise outlive the poll. Keep the request's controller reachable from
       * the response so the body deadline can abort the request and release the socket.
       */
      const fetchControllers = new WeakMap();

      async function fetchWithTimeout(url, init = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
        const controller = new AbortController();
        const upstreamSignal = init?.signal;
        let timedOut = false;
        const forwardAbort = () => controller.abort(upstreamSignal?.reason);
        if (upstreamSignal) {
          if (upstreamSignal.aborted) forwardAbort();
          else upstreamSignal.addEventListener('abort', forwardAbort, { once: true });
        }
        const timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
        try {
          const response = await fetch(url, { ...init, signal: controller.signal });
          fetchControllers.set(response, controller);
          return response;
        } catch (err) {
          if (timedOut) {
            const timeoutError = new Error('Request timed out after ' + timeoutMs + 'ms');
            timeoutError.code = 'request_timeout';
            throw timeoutError;
          }
          throw err;
        } finally {
          clearTimeout(timer);
          upstreamSignal?.removeEventListener?.('abort', forwardAbort);
        }
      }

      /**
       * fetchWithTimeout stops timing once response headers arrive, so a body that
       * stalls mid-stream would leave the res.json() await pending forever and pin
       * every in-flight poll guard closed. Race the body read against the same budget
       * and abort the request, since a locked body stream cannot be cancelled directly.
       */
      async function readJsonWithTimeout(res, timeoutMs = REQUEST_TIMEOUT_MS) {
        let timer;
        const deadline = new Promise((_resolve, reject) => {
          timer = setTimeout(() => {
            const timeoutError = new Error('Response body timed out after ' + timeoutMs + 'ms');
            timeoutError.code = 'request_timeout';
            reject(timeoutError);
            // A locked body stream cannot be cancelled, so abort the request itself.
            fetchControllers.get(res)?.abort();
            fetchControllers.delete(res);
          }, timeoutMs);
        });
        try {
          const body = res.json();
          body.catch(() => {});
          return await Promise.race([body, deadline]);
        } finally {
          clearTimeout(timer);
          fetchControllers.delete(res);
        }
      }

      /**
       * Reads the mutation body here rather than at the call site, so every mutation is
       * bounded: fetchWithTimeout stops timing once headers arrive, and a body that stalls
       * would otherwise leave the action pending with no toast and no log.
       */
      async function mutationJson(url, init) {
        const res = await fetchWithTimeout(url, init);
        if (res.status === 401) {
          showToast('Dashboard session expired; reloading...', true);
          logEvent('WARN', 'Capability expired; reloading dashboard');
          window.location.reload();
        }
        const data = await readJsonWithTimeout(res);
        return { res, data };
      }

      function logEvent(level, msg) {
        const now = new Date();
        const timeStr = now.toTimeString().split(' ')[0];
        currentLogs.push({ time: timeStr, level, msg });
        renderLogs();
      }

      // Tab Routing
      function setTab(tabId) {
        activeTab = tabId;
        const tabs = ['dashboard', 'projects', 'approvals', 'servers', 'skills', 'policies', 'chatgpt', 'logs'];
        for (const t of tabs) {
          const navEl = document.getElementById('nav-' + t);
          const panelEl = document.getElementById('view-' + t);
          if (navEl) {
            if (t === tabId) navEl.classList.add('active');
            else navEl.classList.remove('active');
          }
          if (panelEl) {
            if (t === tabId) panelEl.classList.add('active');
            else panelEl.classList.remove('active');
          }
        }
        if (window.location.hash !== '#' + tabId) {
          history.replaceState(null, '', '#' + tabId);
        }
        if (tabId === 'approvals') loadApprovals();
      }

      const tabs = ['dashboard', 'projects', 'approvals', 'servers', 'skills', 'policies', 'chatgpt', 'logs'];
      for (const t of tabs) {
        const navEl = document.getElementById('nav-' + t);
        if (navEl) {
          navEl.addEventListener('click', (e) => {
            e.preventDefault();
            setTab(t);
          });
        }
      }

      // Read initial hash if present
      const initialHash = window.location.hash.replace('#', '');
      if (tabs.includes(initialHash)) {
        setTab(initialHash);
      }

      let backendConnectionState = 'unknown';
      const endpointConnectionStates = new Map();
      let statusRefreshInFlight = false;

      function isBackendTransportError(err) {
        return err instanceof TypeError || err?.message === 'Failed to fetch' || isRequestTimeout(err);
      }

      /**
       * Only the 5 s /api/status poll is the backend probe, so its ERROR/SUCCESS pair
       * describes a whole-backend outage. Every other poller reports its own endpoint
       * through the helpers below: they share this state, so a single stalled endpoint
       * used to log an ERROR/SUCCESS pair on every status cycle.
       */
      function noteBackendUnavailable(err) {
        const transition = transitionBackendConnectionState(backendConnectionState, 'unavailable');
        backendConnectionState = transition.state;
        if (transition.event === 'unavailable') {
          logEvent('ERROR', 'Backend unavailable: ' + (err?.message || String(err)));
        }
      }

      function noteBackendAvailable() {
        const transition = transitionBackendConnectionState(backendConnectionState, 'available');
        backendConnectionState = transition.state;
        if (transition.event === 'recovered') {
          logEvent('SUCCESS', 'Backend connection restored');
        }
      }

      /**
       * Per-endpoint transitions. The key defaults to the label but exists because one
       * label can cover several independent endpoints: the goal-runtime poller runs
       * once per registered project, so its transitions are keyed per workspace and a
       * healthy project cannot report a recovery that another project has not reached.
       */
      function noteEndpointUnavailable(endpoint, err, key = endpoint) {
        // The probe already reported a whole-backend outage; an endpoint failing
        // because of it must not add a second line on every cycle.
        if (backendConnectionState === 'unavailable') return;
        const transition = transitionBackendConnectionState(endpointConnectionStates.get(key) || 'unknown', 'unavailable');
        endpointConnectionStates.set(key, transition.state);
        if (transition.event === 'unavailable') {
          logEvent('ERROR', endpoint + ' unavailable: ' + (err?.message || String(err)));
        }
      }

      function noteEndpointAvailable(endpoint, key = endpoint) {
        const transition = transitionBackendConnectionState(endpointConnectionStates.get(key) || 'unknown', 'available');
        endpointConnectionStates.set(key, transition.state);
        if (transition.event === 'recovered') {
          logEvent('SUCCESS', endpoint + ' restored');
        }
      }

      /**
       * The goal-runtime keys share the lifecycle of the other per-workspace state: a
       * workspace that is no longer registered must not keep a transition. Unregister
       * only archives the row and relinking restores the same id, so a remembered
       * "unavailable" would swallow the first real failure after the relink and then
       * log a recovery nobody saw.
       */
      function pruneWorkspaceEndpointStates(registeredIds) {
        const prefix = 'goal-runtime:';
        for (const key of [...endpointConnectionStates.keys()]) {
          if (key.startsWith(prefix) && !registeredIds.has(key.slice(prefix.length))) {
            endpointConnectionStates.delete(key);
          }
        }
      }

      async function loadStatus() {
        if (statusRefreshInFlight) return;
        statusRefreshInFlight = true;
        try {
          const res = await fetchWithTimeout('/api/status');
          if (!res.ok) throw new Error('Status request failed');
          const data = await readJsonWithTimeout(res);
          noteBackendAvailable();
          const identity = data.mcpIdentity;
          const buildCommit = document.getElementById('build-commit');
          if (buildCommit && identity) {
            const visibleCommit = identity.buildShortCommit
              || (identity.buildCommit ? identity.buildCommit.slice(0, 12) : 'unknown');
            buildCommit.textContent = visibleCommit;
            const details = [
              identity.buildCommit ? 'commit ' + identity.buildCommit : '',
              identity.buildTime ? 'built ' + identity.buildTime : '',
              identity.buildDirty === true ? 'dirty build' : identity.buildDirty === false ? 'clean build' : '',
            ].filter(Boolean);
            buildCommit.title = details.join(' · ') || 'MCP runtime build identity';
          }
          const led = document.getElementById('status-led');
          if (led) led.className = 'led';
          const tel = document.getElementById('servers-telemetry');
          if (tel) {
            const connectorRegistration = data.gateway?.connectorRegistration || {};
            const continuation = data.gateway?.continuation || {};
            tel.innerHTML =
              '<div style="line-height: 1.8;">' +
              '<div>Control Plane Reachability: <span style="color: var(--status-healthy);">' + data.status + '</span></div>' +
              '<div>Gateway State: ' + (data.gateway?.state || 'STOPPED') + '</div>' +
              '<div>Connector Registration: ' + (connectorRegistration.state || 'unverified') + '</div>' +
              '<div>Connector Recovery: ' + (connectorRegistration.recoveryState || 'none') + '</div>' +
              '<div>Connector Reason: ' + (connectorRegistration.reason || 'none') + '</div>' +
              '<div>Connector Action: ' + (connectorRegistration.action || 'none') + '</div>' +
              '<div>Continuation: ' + (continuation.diagnosis || 'unknown') + '</div>' +
              '<div>Continuation Action: ' + (continuation.action || 'none') + '</div>' +
              '<div>End-to-End: ' + (data.gateway?.endToEndState || 'unverified') + '</div>' +
              '<div>Local Loopback Port: ' + (data.gateway?.localPort || 18765) + '</div>' +
              '</div>';
          }
          const portEl = document.getElementById('stat-loopback-port');
          if (portEl) portEl.textContent = String(data.gateway?.localPort || 18765);
        } catch (err) {
          const led = document.getElementById('status-led');
          if (led) led.className = 'led offline';
          const tel = document.getElementById('servers-telemetry');
          if (tel) tel.textContent = 'Unable to reach backend: ' + err.message;
          if (isBackendTransportError(err)) noteBackendUnavailable(err);
          else logEvent('WARN', 'Status refresh failed: ' + err.message);
        } finally {
          statusRefreshInFlight = false;
        }
      }

      let ragProgressInFlight = false;
      async function loadRagIndexJobs() {
        if (ragProgressInFlight) return;
        const container = document.getElementById('rag-index-jobs');
        if (!container) return;
        ragProgressInFlight = true;
        try {
          const response = await fetchWithTimeout('/api/rag-index-jobs');
          if (!response.ok) throw new Error('Index status unavailable');
          const payload = await readJsonWithTimeout(response);
          container.replaceChildren();
          if (!payload.available) {
            container.textContent = 'Native index status not available';
            return;
          }
          const jobs = Array.isArray(payload.jobs) ? payload.jobs : [];
          const legacy = Number.isSafeInteger(payload.legacyRowCount) && payload.legacyRowCount > 0
            ? payload.legacyRowCount
            : 0;
          if (jobs.length === 0 && legacy === 0) {
            container.textContent = 'No native index jobs';
            return;
          }
          for (const job of jobs) {
            const item = document.createElement('div');
            item.style.cssText = 'padding: 12px 0; border-bottom: 1px solid var(--border-subtle);';
            const heading = document.createElement('div');
            heading.className = 'mono';
            heading.textContent = 'Workspace ' + String(job.workspaceId || '').slice(0, 8)
              + ' · ' + String(job.status || 'unknown')
              + ' · jobId=' + String(job.jobId || 'unknown')
              + ' · force=' + (typeof job.force === 'boolean' ? String(job.force) : 'unknown');
            item.appendChild(heading);
            const description = document.createElement('div');
            description.style.cssText = 'color: var(--text-secondary); margin: 6px 0;';
            const completed = Number.isSafeInteger(job.indexedFiles) && Number.isSafeInteger(job.skippedFiles)
              ? job.indexedFiles + job.skippedFiles : null;
            const total = Number.isSafeInteger(job.totalFiles) ? job.totalFiles : null;
            const active = job.status === 'running' || job.status === 'cancelling';
            const baseDescription = job.stage === 'finalizing'
              ? 'Finalizing index · validating vectors and activating generation'
              : job.stage === 'scanning' && active
                ? 'Scanning source files...'
                : total === null || completed === null
                  ? String(job.status || 'unknown')
                  : String(completed) + ' / ' + String(total) + ' files (' + String(job.indexedFiles)
                    + ' indexed, ' + String(job.skippedFiles) + ' generation-copied/skipped)';
            const cacheDescription = Number.isSafeInteger(job.cacheHitFiles)
              && Number.isSafeInteger(job.cacheHitChunks)
              && Number.isSafeInteger(job.newEmbeddedFiles)
              && Number.isSafeInteger(job.newEmbeddedChunks)
              ? ' · ' + String(job.cacheHitFiles) + ' cache-hit files / ' + String(job.cacheHitChunks)
                + ' chunks · ' + String(job.newEmbeddedFiles) + ' new-embedded files / '
                + String(job.newEmbeddedChunks) + ' chunks'
              : '';
            const pendingDescription = Number.isSafeInteger(job.pendingFiles)
              ? ' · pending ' + String(job.pendingFiles) + ' files'
              : '';
            const reasonDescription = typeof job.reindexReason === 'string'
              ? ' · Reason: ' + job.reindexReason
              : '';
            const missReasons = job.cacheMissReasons && typeof job.cacheMissReasons === 'object'
              ? Object.entries(job.cacheMissReasons).map(([reason, count]) => reason + '=' + String(count)).join(', ')
              : '';
            const errorDescription = typeof job.error === 'string' && job.error.length > 0
              ? ' · Error: ' + job.error
              : '';
            description.textContent = baseDescription + cacheDescription + pendingDescription + reasonDescription
              + (missReasons ? ' · Cache misses: ' + missReasons : '') + errorDescription;
            item.appendChild(description);
            const progress = document.createElement('progress');
            progress.max = total !== null && total > 0 ? total : 1;
            if (total !== null && total > 0 && completed !== null && completed <= total) {
              progress.value = Math.min(total, completed);
            } else if (job.status === 'completed') {
              progress.value = 1;
            }
            progress.style.cssText = 'display: block; width: 100%; height: 12px; accent-color: var(--status-healthy);';
            progress.setAttribute('aria-label', heading.textContent + ' index progress');
            item.appendChild(progress);
            container.appendChild(item);
          }
          if (legacy > 0) {
            const note = document.createElement('div');
            note.style.cssText = 'padding-top: 10px; color: var(--text-secondary);';
            note.textContent = String(legacy) + ' legacy index job row(s) cannot be attributed to a workspace';
            container.appendChild(note);
          }
        } catch {
          container.textContent = 'Unable to read native index progress';
        } finally {
          ragProgressInFlight = false;
        }
      }

      let canonicalStatusInFlight = false;
      async function loadCanonicalStatus() {
        if (canonicalStatusInFlight) return;
        const container = document.getElementById('canonical-status');
        if (!container) return;
        canonicalStatusInFlight = true;
        try {
          const response = await fetchWithTimeout('/api/canonical-status');
          if (!response.ok) throw new Error('Canonical store status unavailable');
          const payload = await readJsonWithTimeout(response);
          container.replaceChildren();
          if (!payload.available || !payload.status || typeof payload.status !== 'object') {
            container.textContent = 'Canonical store status not available';
            return;
          }
          const status = payload.status;
          const refs = Array.isArray(status.refs) ? status.refs : [];
          const overlays = Array.isArray(status.overlays) ? status.overlays : [];
          const jobs = Array.isArray(status.jobs) ? status.jobs : [];
          const refCount = Number.isFinite(status.refCount) ? status.refCount : refs.length;
          const overlayCount = Number.isFinite(status.overlayCount) ? status.overlayCount : overlays.length;
          const jobCount = Number.isFinite(status.activeJobCount) ? status.activeJobCount : jobs.length;
          const summary = document.createElement('div');
          summary.className = 'mono';
          summary.textContent = String(status.status || 'unknown')
            + ' · manifests ' + String(status.manifestCount ?? 0)
            + ' · pins ' + String(status.pinCount ?? 0)
            + ' · overlays ' + String(overlayCount)
            + ' · quarantined ' + String(status.quarantinedCount ?? 0)
            + ' · active jobs ' + String(jobCount);
          container.appendChild(summary);
          const appendLine = (text) => {
            const line = document.createElement('div');
            line.className = 'mono';
            line.style.cssText = 'margin-top: 6px;';
            line.textContent = text;
            container.appendChild(line);
          };
          // The card cannot scroll, so it names the window instead of silently
          // dropping rows: "refs 50 of 900".
          appendLine('refs ' + String(refs.length) + ' of ' + String(refCount)
            + ' · overlays ' + String(overlays.length) + ' of ' + String(overlayCount)
            + ' · jobs ' + String(jobs.length) + ' of ' + String(jobCount));
          for (const ref of refs) {
            appendLine('ref ' + String(ref.ref || 'unknown')
              + ' → ' + String(ref.commitSha || 'unknown').slice(0, 12)
              + ' tree ' + (ref.treeOid ? String(ref.treeOid).slice(0, 12) : 'missing')
              + ' manifest ' + (ref.manifestId ? String(ref.manifestId) : 'missing')
              + (ref.manifestExists === false ? ' (manifest-missing)' : '')
              + ' entries ' + String(ref.manifestEntryCount ?? '?')
              + (ref.pinned ? ' pinned' : ''));
          }
          for (const overlay of overlays) {
            const base = overlay.baseManifestExists === false
              ? 'missing'
              : overlay.baseMatchesLiveRef ? 'live' : 'drifted';
            appendLine('overlay ' + String(overlay.goalWorkspaceId || 'unknown')
              + ' base=' + base
              + ' modified=' + String(overlay.modifiedCount ?? 0)
              + ' added=' + String(overlay.addedCount ?? 0)
              + ' deleted=' + String(overlay.deletedCount ?? 0));
          }
          for (const job of jobs) {
            appendLine('job ' + String(job.operationId || 'unknown') + ' ' + String(job.status || 'unknown')
              + ' manifest=' + (job.manifestExists ? 'present' : 'missing'));
          }
          // Blocker counts come from the full-store counts, never from the
          // windowed rows, so a truncation cannot look like a clean store.
          const danglingRefCount = Number.isFinite(status.danglingRefCount)
            ? status.danglingRefCount
            : (Array.isArray(status.danglingRefs) ? status.danglingRefs.length : 0);
          const missingOverlayBaseCount = Number.isFinite(status.missingOverlayBaseCount)
            ? status.missingOverlayBaseCount
            : (Array.isArray(status.missingOverlayBases) ? status.missingOverlayBases.length : 0);
          const orphanedPinCount = Number.isFinite(status.orphanedPinCount)
            ? status.orphanedPinCount
            : (Array.isArray(status.orphanedPins) ? status.orphanedPins.length : 0);
          appendLine('blockers dangling-refs=' + String(danglingRefCount)
            + ' missing-overlay-bases=' + String(missingOverlayBaseCount)
            + ' orphaned-pins=' + String(orphanedPinCount));
        } catch {
          container.textContent = 'Unable to read canonical store status';
        } finally {
          canonicalStatusInFlight = false;
        }
      }

      let structuralStatusInFlight = false;
      async function loadStructuralStatus() {
        if (structuralStatusInFlight) return;
        const container = document.getElementById('structural-status');
        if (!container) return;
        structuralStatusInFlight = true;
        try {
          const response = await fetchWithTimeout('/api/structural-status');
          if (!response.ok) throw new Error('Structural generation status unavailable');
          const payload = await readJsonWithTimeout(response);
          container.replaceChildren();
          if (!payload.available || !payload.status || typeof payload.status !== 'object') {
            container.textContent = 'Structural generation status not available';
            return;
          }
          const status = payload.status;
          const repositories = Array.isArray(status.repositories) ? status.repositories : [];
          const appendLine = (text) => {
            const line = document.createElement('div');
            line.className = 'mono';
            line.style.cssText = 'margin-top: 6px;';
            line.textContent = text;
            container.appendChild(line);
          };
          let generationTotal = 0;
          for (const repository of repositories) {
            generationTotal += Number(repository.generationCount) || 0;
          }
          const summary = document.createElement('div');
          summary.className = 'mono';
          summary.textContent = 'repositories ' + String(repositories.length)
            + (status.truncated === true ? ' (page full)' : '')
            + ' · generations ' + String(generationTotal);
          container.appendChild(summary);
          for (const repository of repositories) {
            const latest = repository.latest && typeof repository.latest === 'object' ? repository.latest : {};
            appendLine(String(repository.repositoryId || 'unknown')
              + ' · generations ' + String(repository.generationCount ?? 0)
              + ' · files ' + String(repository.fileCount ?? 0)
              + ' · latest ' + String(latest.generationId || 'unknown').slice(0, 20)
              + ' ' + String(latest.ref || 'unknown')
              + ' ' + String(latest.commitSha || 'unknown').slice(0, 12)
              + ' written ' + String(latest.writtenAt || 'unknown')
              + ' schema ' + String(latest.schemaVersion ?? '?')
              + formatStructuralSkippedSuffix(latest));
          }
        } catch {
          container.textContent = 'Unable to read structural generation status';
        } finally {
          structuralStatusInFlight = false;
        }
      }

      let canonicalLifecycleInFlight = false;
      function canonicalLifecycleTargetLabel(target) {
        if (typeof target === 'string') return target;
        if (target && typeof target === 'object') {
          return String(target.repositoryId || 'unknown') + '/' + String(target.artifactKey || 'unknown');
        }
        return 'unknown';
      }

      function canonicalLifecycleLeaseLabel(lease) {
        const record = lease && typeof lease === 'object' ? lease : {};
        const status = String(record.status || 'unknown');
        if (status === 'held') {
          return 'lease held by ' + String(record.ownerId || 'unknown')
            + ' generation ' + String(record.generation ?? '?')
            + ' expires ' + String(record.expiresAt || 'unknown')
            + (record.expired === true ? ' (expired)' : '');
        }
        if (status === 'released') {
          return 'lease released by ' + String(record.ownerId || 'unknown')
            + ' generation ' + String(record.generation ?? '?')
            + ' at ' + String(record.releasedAt || 'unknown');
        }
        return 'lease ' + status;
      }

      async function loadCanonicalLifecycle() {
        if (canonicalLifecycleInFlight) return;
        const container = document.getElementById('canonical-lifecycle');
        if (!container) return;
        canonicalLifecycleInFlight = true;
        try {
          const response = await fetchWithTimeout('/api/canonical-lifecycle');
          if (!response.ok) throw new Error('Canonical store lifecycle detail unavailable');
          const payload = await readJsonWithTimeout(response);
          container.replaceChildren();
          const revisions = payload && payload.revisions && Array.isArray(payload.revisions.revisions)
            ? payload.revisions.revisions
            : [];
          const revisionTotal = payload && payload.revisions && Number.isFinite(payload.revisions.total)
            ? payload.revisions.total
            : revisions.length;
          const gc = payload && payload.gc && typeof payload.gc === 'object' ? payload.gc : null;
          if (!payload || payload.available !== true || gc === null) {
            container.textContent = 'Canonical store lifecycle detail not available';
            return;
          }
          const appendLine = (text) => {
            const line = document.createElement('div');
            line.className = 'mono';
            line.style.cssText = 'margin-top: 6px;';
            line.textContent = text;
            container.appendChild(line);
          };
          appendLine(revisionTotal === revisions.length
            ? 'revisions ' + String(revisions.length)
            : 'revisions ' + String(revisions.length) + ' of ' + String(revisionTotal));
          for (const revision of revisions) {
            const markers = [];
            if (Array.isArray(revision.refs) && revision.refs.length > 0) markers.push('refs=' + revision.refs.join(','));
            if (Array.isArray(revision.pins) && revision.pins.length > 0) markers.push('pins=' + revision.pins.join(','));
            if (Array.isArray(revision.overlayGoalIds) && revision.overlayGoalIds.length > 0) {
              markers.push('overlays=' + String(revision.overlayGoalIds.length));
            }
            if (Array.isArray(revision.indexJobOperationIds) && revision.indexJobOperationIds.length > 0) {
              markers.push('index-jobs=' + String(revision.indexJobOperationIds.length));
            }
            if (Array.isArray(revision.providerGenerationWorkspaceIds)
              && revision.providerGenerationWorkspaceIds.length > 0) {
              markers.push('provider-generations=' + String(revision.providerGenerationWorkspaceIds.length));
            }
            appendLine('revision ' + String(revision.manifestId || 'unknown')
              + ' commit ' + String(revision.commitSha || 'unknown').slice(0, 12)
              + ' tree ' + String(revision.treeOid || 'unknown').slice(0, 12)
              + ' entries ' + String(revision.entryCount ?? '?')
              + ' created ' + String(revision.createdAt || 'unknown')
              + (markers.length > 0 ? ' · ' + markers.join(' · ') : ''));
          }
          appendLine('gc status: ' + String(gc.status || 'unknown'));
          appendLine(canonicalLifecycleLeaseLabel(gc.lease));
          const quarantine = gc.quarantine && typeof gc.quarantine === 'object' ? gc.quarantine : {};
          const rows = Array.isArray(quarantine.rows) ? quarantine.rows : [];
          const quarantineTotal = Number.isFinite(quarantine.total) ? quarantine.total : rows.length;
          const quarantineReturned = Number.isFinite(quarantine.returned) ? quarantine.returned : rows.length;
          appendLine('quarantine ' + String(quarantineTotal)
            + ' (due ' + String(quarantine.due ?? 0)
            + ', in-grace ' + String(quarantine.inGrace ?? 0) + ')'
            + (quarantineReturned < quarantineTotal
              ? ' · showing ' + String(quarantineReturned) + ' of ' + String(quarantineTotal)
              : ''));
          for (const row of rows) {
            appendLine('quarantine ' + canonicalLifecycleTargetLabel(row.target)
              + ' expires ' + String(row.expiresAt || 'unreadable')
              + (row.due === true ? ' (due)' : ' (in-grace)'));
          }
          appendLine('loaded ' + new Date().toLocaleTimeString());
        } catch {
          container.textContent = 'Unable to read canonical revision history';
        } finally {
          canonicalLifecycleInFlight = false;
        }
      }

      async function loadRuntimeDiagnostics() {
        try {
          const res = await fetchWithTimeout('/api/runtime-diagnostics');
          const data = await readJsonWithTimeout(res);
          if (!res.ok || data?.available !== true || !data.diagnostics) {
            throw new Error(errorMessage(data, 'MCP runtime diagnostics unavailable'));
          }
          const diagnostics = data.diagnostics;
          const memory = diagnostics.processMemory || {};
          setText('stat-runtime-rss', formatBytes(memory.rssBytes));
          setText('runtime-rss', formatBytes(memory.rssBytes));
          setText('runtime-heap-used', formatBytes(memory.heapUsedBytes));
          setText('runtime-heap-total', formatBytes(memory.heapTotalBytes));
          setText('runtime-external', formatBytes(memory.externalBytes) + ' / ' + formatBytes(memory.arrayBuffersBytes));
          setText('runtime-diagnostics-source', diagnostics.source || 'runtime-counters');
          renderRuntimeRetention(diagnostics.runtimeRetention || {});
          renderRuntimeTraces(diagnostics.recentTraces ?? null);
        } catch {
          setText('stat-runtime-rss', 'unavailable');
          setText('runtime-rss', 'unavailable');
          setText('runtime-heap-used', 'unavailable');
          setText('runtime-heap-total', 'unavailable');
          setText('runtime-external', 'unavailable');
          setText('runtime-diagnostics-source', 'unavailable');
          const body = document.getElementById('runtime-retention-body');
          if (body) body.replaceChildren(emptyRow(3, 'MCP runtime diagnostics unavailable'));
          const traceBody = document.getElementById('runtime-traces-body');
          if (traceBody) traceBody.replaceChildren(emptyRow(5, 'MCP runtime diagnostics unavailable'));
        }
      }

      async function loadPolicies() {
        try {
          const res = await fetchWithTimeout('/api/policies');
          if (!res.ok) throw new Error('Policies request failed');
          const data = await readJsonWithTimeout(res);
          cachedPolicies = (data.policies || []).map((policy) => ({
            ...policy,
            requiredTools: Array.isArray(policy.requiredTools) ? [...policy.requiredTools] : [],
            readOnlyTools: Array.isArray(policy.readOnlyTools) ? [...policy.readOnlyTools] : [],
          }));
          const countEl = document.getElementById('stat-policies-count');
          if (countEl) countEl.textContent = cachedPolicies.length === 0 ? '0' : 'P1-P' + cachedPolicies.length;
          renderPolicyTables();
        } catch (err) {
          const tbody = document.getElementById('policy-table-body');
          const detailedBody = document.getElementById('policies-detailed-table-body');
          if (tbody) tbody.replaceChildren(emptyRow(5, 'Failed to load policies: ' + err.message));
          if (detailedBody) detailedBody.replaceChildren(emptyRow(9, 'Failed to load policies: ' + err.message));
        }
      }

      function addCell(row, value, className) {
        const cell = document.createElement('td');
        cell.textContent = value == null ? '' : String(value);
        if (className) cell.className = className;
        row.appendChild(cell);
        return cell;
      }

      function emptyRow(colspan, message) {
        const row = document.createElement('tr');
        const cell = document.createElement('td');
        cell.colSpan = colspan;
        cell.textContent = message;
        cell.style.color = 'var(--text-muted)';
        cell.style.textAlign = 'center';
        row.appendChild(cell);
        return row;
      }

      function renderPolicyTables() {
        const summaryBody = document.getElementById('policy-table-body');
        const detailedBody = document.getElementById('policies-detailed-table-body');

        if (summaryBody) {
          summaryBody.replaceChildren();
          if (cachedPolicies.length === 0) {
            summaryBody.appendChild(emptyRow(5, 'No policies configured'));
          } else {
            cachedPolicies.forEach((policy, index) => {
              const row = document.createElement('tr');
              addCell(row, 'P' + (index + 1), 'mono');
              addCell(row, policy.resourceId);
              addCell(row, policy.resourceType);
              addCell(row, policy.enforcement);
              addCell(row, policy.directive);
              summaryBody.appendChild(row);
            });
          }
        }

        if (!detailedBody) return;
        detailedBody.replaceChildren();
        if (cachedPolicies.length === 0) {
          detailedBody.appendChild(emptyRow(9, 'No policies configured. Add one to define P1.'));
          return;
        }

        cachedPolicies.forEach((policy, index) => {
          const row = document.createElement('tr');
          const priorityCell = document.createElement('td');
          const priorityInput = document.createElement('input');
          priorityInput.type = 'number';
          priorityInput.min = '1';
          priorityInput.max = String(cachedPolicies.length);
          priorityInput.value = String(index + 1);
          priorityInput.className = 'form-control mono policy-priority-input';
          priorityInput.style.width = '72px';
          priorityInput.setAttribute('aria-label', 'Priority position for ' + policy.id);
          priorityInput.addEventListener('change', () => {
            const target = Math.max(1, Math.min(cachedPolicies.length, Number.parseInt(priorityInput.value, 10) || index + 1)) - 1;
            movePolicy(index, target);
          });
          priorityCell.appendChild(priorityInput);
          row.appendChild(priorityCell);

          const addTextEditor = (value, field, width) => {
            const cell = document.createElement('td');
            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'form-control mono';
            input.value = value || '';
            if (width) input.style.minWidth = width;
            input.addEventListener('input', () => { cachedPolicies[index] = { ...cachedPolicies[index], [field]: input.value }; });
            cell.appendChild(input);
            row.appendChild(cell);
            return input;
          };

          addTextEditor(policy.id, 'id', '180px');
          addTextEditor(policy.resourceId, 'resourceId', '160px');

          const typeCell = document.createElement('td');
          const typeSelect = document.createElement('select');
          typeSelect.className = 'form-control';
          for (const value of ['server', 'skill', 'capability']) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = value;
            option.selected = policy.resourceType === value;
            typeSelect.appendChild(option);
          }
          typeSelect.addEventListener('change', () => { cachedPolicies[index] = { ...cachedPolicies[index], resourceType: typeSelect.value }; });
          typeCell.appendChild(typeSelect);
          row.appendChild(typeCell);

          const mandatoryCell = document.createElement('td');
          const mandatory = document.createElement('input');
          mandatory.type = 'checkbox';
          mandatory.checked = policy.mandatory === true;
          mandatory.setAttribute('aria-label', 'Mandatory policy');
          mandatory.addEventListener('change', () => { cachedPolicies[index] = { ...cachedPolicies[index], mandatory: mandatory.checked }; });
          mandatoryCell.appendChild(mandatory);
          row.appendChild(mandatoryCell);

          addTextEditor(policy.enforcement, 'enforcement', '130px');

          const toolsCell = document.createElement('td');
          const tools = document.createElement('input');
          tools.type = 'text';
          tools.className = 'form-control mono';
          tools.style.minWidth = '180px';
          tools.value = (policy.requiredTools || []).join(', ');
          tools.placeholder = 'tool_a, tool_b';
          tools.addEventListener('input', () => {
            cachedPolicies[index] = {
              ...cachedPolicies[index],
              requiredTools: tools.value.split(',').map((value) => value.trim()).filter(Boolean),
            };
          });
          toolsCell.appendChild(tools);
          const capabilities = document.createElement('input');
          capabilities.type = 'text';
          capabilities.className = 'form-control mono';
          capabilities.style.minWidth = '180px';
          capabilities.style.marginTop = '6px';
          capabilities.value = (policy.requiredCapabilities || []).join(', ');
          capabilities.placeholder = 'capability_a, capability_b';
          capabilities.addEventListener('input', () => {
            cachedPolicies[index] = {
              ...cachedPolicies[index],
              requiredCapabilities: capabilities.value.split(',').map((value) => value.trim()).filter(Boolean),
            };
          });
          toolsCell.appendChild(capabilities);
          row.appendChild(toolsCell);

          addTextEditor(policy.directive, 'directive', '280px');

          const actionCell = document.createElement('td');
          const remove = document.createElement('button');
          remove.type = 'button';
          remove.className = 'btn btn-danger btn-sm';
          remove.textContent = 'Remove';
          remove.addEventListener('click', () => removePolicy(index));
          actionCell.appendChild(remove);
          row.appendChild(actionCell);
          detailedBody.appendChild(row);
        });
      }

      function movePolicy(fromIndex, toIndex) {
        if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= cachedPolicies.length || toIndex >= cachedPolicies.length) return;
        const [policy] = cachedPolicies.splice(fromIndex, 1);
        cachedPolicies.splice(toIndex, 0, policy);
        renderPolicyTables();
      }

      function addPolicy() {
        const suffix = globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : Date.now().toString(36);
        cachedPolicies.push({
          id: 'custom:' + suffix,
          resourceId: '',
          resourceType: 'server',
          mandatory: false,
          enforcement: 'ON_DEMAND',
          directive: 'Describe when this policy should run.',
          requiredTools: [],
        });
        renderPolicyTables();
      }

      function removePolicy(index) {
        cachedPolicies.splice(index, 1);
        renderPolicyTables();
      }

      function persistablePolicies() {
        return cachedPolicies.map((policy) => ({
          id: String(policy.id || '').trim(),
          resourceId: String(policy.resourceId || '').trim(),
          resourceType: policy.resourceType === 'skill' ? 'skill' : policy.resourceType === 'capability' ? 'capability' : 'server',
          mandatory: policy.mandatory === true,
          enforcement: String(policy.enforcement || '').trim(),
          directive: String(policy.directive || '').trim(),
          requiredTools: [...new Set((policy.requiredTools || []).map((tool) => String(tool).trim()).filter(Boolean))],
          requiredCapabilities: [...new Set((policy.requiredCapabilities || []).map((capability) => String(capability).trim()).filter(Boolean))],
          readOnlyTools: [...new Set((policy.readOnlyTools || []).map((tool) => String(tool).trim()).filter(Boolean))],
        }));
      }

      async function savePolicies(quiet = false) {
        try {
          const { res, data: snapshot } = await mutationJson('/api/policies', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(persistablePolicies()),
          });
          if (!res.ok || !snapshot || !Array.isArray(snapshot.policies)) {
            throw new Error(errorMessage(snapshot, 'Failed to save policies'));
          }
          cachedPolicies = [...snapshot.policies];
          renderPolicyTables();
          logEvent('SUCCESS', 'Saved ' + cachedPolicies.length + ' runtime policies in user-selected priority order');
          if (!quiet) showToast('Policies saved');
          return true;
        } catch (err) {
          if (!quiet) showToast('Save failed: ' + err.message, true);
          logEvent('ERROR', 'Policy save failed: ' + err.message);
          return false;
        }
      }

      function applyWorkspaceRuntimeSnapshot(workspaceId, data) {
        if (!cachedWorkspaces.some((workspace) => workspace.id === workspaceId)) return;
        if (!data || !Array.isArray(data.snapshots)) return;
        workspaceRuntime.set(workspaceId, {
          snapshots: data.snapshots,
          cursor: Number.isSafeInteger(Number(data.cursor)) ? Number(data.cursor) : null,
          error: null,
        });

        const targets = workspaceRuntimeTargets.get(workspaceId);
        if (targets) {
          for (const [goalId, sequence] of targets) {
            const covered = data.snapshots.some((record) =>
              record?.projection?.goalId === goalId
              && Number.isSafeInteger(Number(record.lastEventSequence))
              && Number(record.lastEventSequence) >= sequence);
            if (covered) targets.delete(goalId);
          }
          if (targets.size === 0) {
            workspaceRuntimeTargets.delete(workspaceId);
            workspaceRuntimeCatchupAttempts.delete(workspaceId);
            const timer = workspaceRuntimeCatchupTimers.get(workspaceId);
            if (timer) clearTimeout(timer);
            workspaceRuntimeCatchupTimers.delete(workspaceId);
          } else {
            scheduleWorkspaceRuntimeCatchup(workspaceId);
          }
        }
        renderWorkspaces();
      }

      async function runWorkspaceRuntimeRefresh(workspaceId) {
        if (!cachedWorkspaces.some((workspace) => workspace.id === workspaceId)) return;
        const endpoint = '/api/workspaces/' + encodeURIComponent(workspaceId) + '/goal-runtime';
        const controller = new AbortController();
        workspaceRuntimeRefreshControllers.set(workspaceId, controller);
        try {
          const res = await fetchWithTimeout(endpoint, { signal: controller.signal });
          const data = await readJsonWithTimeout(res);
          if (!res.ok) throw new Error(errorMessage(data, 'Goal runtime request failed'));
          if (controller.signal.aborted) return;
          applyWorkspaceRuntimeSnapshot(workspaceId, data);
          noteEndpointAvailable('Project goal runtime', 'goal-runtime:' + workspaceId);
        } catch (err) {
          if (controller.signal.aborted) return;
          const current = workspaceRuntime.get(workspaceId);
          workspaceRuntime.set(workspaceId, {
            snapshots: Array.isArray(current?.snapshots) ? current.snapshots : [],
            cursor: current?.cursor ?? null,
            error: err.message,
          });
          renderWorkspaces();
          if (isBackendTransportError(err)) noteEndpointUnavailable('Project goal runtime', err, 'goal-runtime:' + workspaceId);
          else logEvent('WARN', 'Goal runtime refresh failed for ' + workspaceId + ': ' + err.message);
        } finally {
          if (workspaceRuntimeRefreshControllers.get(workspaceId) === controller) {
            workspaceRuntimeRefreshControllers.delete(workspaceId);
          }
        }
      }

      function drainWorkspaceRuntimeRefreshQueue() {
        while (workspaceRuntimeRefreshActive < WORKSPACE_RUNTIME_REFRESH_CONCURRENCY
          && workspaceRuntimeRefreshQueue.length > 0) {
          const item = workspaceRuntimeRefreshQueue.shift();
          if (!item) return;
          workspaceRuntimeRefreshActive += 1;
          void runWorkspaceRuntimeRefresh(item.workspaceId).finally(() => {
            workspaceRuntimeRefreshActive -= 1;
            workspaceRuntimeRefreshes.delete(item.workspaceId);
            item.resolve();
            if (workspaceRuntimeRefreshPending.delete(item.workspaceId)
              && cachedWorkspaces.some((workspace) => workspace.id === item.workspaceId)) {
              void refreshWorkspaceRuntime(item.workspaceId);
            }
            drainWorkspaceRuntimeRefreshQueue();
          });
        }
      }

      function refreshWorkspaceRuntime(workspaceId) {
        const currentRefresh = workspaceRuntimeRefreshes.get(workspaceId);
        if (currentRefresh) {
          workspaceRuntimeRefreshPending.add(workspaceId);
          return currentRefresh;
        }
        const refresh = new Promise((resolve) => {
          workspaceRuntimeRefreshQueue.push({ workspaceId, resolve });
          drainWorkspaceRuntimeRefreshQueue();
        });
        workspaceRuntimeRefreshes.set(workspaceId, refresh);
        return refresh;
      }

      function noteWorkspaceRuntimeEvent(workspaceId, record) {
        const goalId = record?.event?.goalId;
        const sequence = Number(record?.sequence);
        if (typeof goalId !== 'string' || goalId.length === 0 || !Number.isSafeInteger(sequence) || sequence < 0) {
          void refreshWorkspaceRuntime(workspaceId);
          return;
        }
        let targets = workspaceRuntimeTargets.get(workspaceId);
        if (!targets) {
          targets = new Map();
          workspaceRuntimeTargets.set(workspaceId, targets);
        }
        targets.set(goalId, Math.max(targets.get(goalId) || 0, sequence));
        workspaceRuntimeCatchupAttempts.set(workspaceId, 0);
        void refreshWorkspaceRuntime(workspaceId);
      }

      function scheduleWorkspaceRuntimeCatchup(workspaceId) {
        if (workspaceRuntimeCatchupTimers.has(workspaceId)) return;
        const attempt = workspaceRuntimeCatchupAttempts.get(workspaceId) || 0;
        if (attempt >= 5) {
          if (attempt === 5) {
            logEvent('WARN', 'Goal runtime projection is still catching up for ' + workspaceId + '; preserving the last authoritative snapshot');
            workspaceRuntimeCatchupAttempts.set(workspaceId, 6);
          }
          return;
        }
        const delayMs = [50, 100, 200, 400, 800][attempt];
        workspaceRuntimeCatchupAttempts.set(workspaceId, attempt + 1);
        const timer = setTimeout(() => {
          workspaceRuntimeCatchupTimers.delete(workspaceId);
          void refreshWorkspaceRuntime(workspaceId);
        }, delayMs);
        workspaceRuntimeCatchupTimers.set(workspaceId, timer);
      }

      function clearWorkspaceRuntimeState(workspaceId) {
        const controller = workspaceRuntimeRefreshControllers.get(workspaceId);
        if (controller) controller.abort();
        workspaceRuntimeRefreshControllers.delete(workspaceId);
        workspaceRuntimeRefreshPending.delete(workspaceId);
        workspaceRuntimeTargets.delete(workspaceId);
        workspaceRuntimeCatchupAttempts.delete(workspaceId);
        const timer = workspaceRuntimeCatchupTimers.get(workspaceId);
        if (timer) clearTimeout(timer);
        workspaceRuntimeCatchupTimers.delete(workspaceId);
        endpointConnectionStates.delete('goal-runtime:' + workspaceId);
      }

      function stopWorkspaceRuntimeFallback() {
        if (workspaceRuntimeFallbackTimer) clearTimeout(workspaceRuntimeFallbackTimer);
        workspaceRuntimeFallbackTimer = null;
      }

      function scheduleWorkspaceRuntimeFallback() {
        if (workspaceRuntimeFallbackTimer || cachedWorkspaces.length === 0) return;
        workspaceRuntimeFallbackTimer = setTimeout(async () => {
          workspaceRuntimeFallbackTimer = null;
          if (cachedWorkspaces.length === 0) return;
          const workspace = cachedWorkspaces[workspaceRuntimeFallbackIndex % cachedWorkspaces.length];
          workspaceRuntimeFallbackIndex += 1;
          if (workspace) await refreshWorkspaceRuntime(workspace.id);
          if (!workspaceRuntimeStream || workspaceRuntimeStream.readyState !== 1) {
            scheduleWorkspaceRuntimeFallback();
          }
        }, 1000);
      }

      function closeWorkspaceRuntimeStream() {
        if (workspaceRuntimeStream) workspaceRuntimeStream.close();
        workspaceRuntimeStream = null;
        workspaceRuntimeStreamWorkspaceKey = '';
        stopWorkspaceRuntimeFallback();
      }

      function syncWorkspaceRuntimeStreams() {
        const registeredIds = new Set(cachedWorkspaces.map((workspace) => workspace.id));
        pruneWorkspaceEndpointStates(registeredIds);
        for (const workspaceId of [...workspaceRuntimeRefreshControllers.keys()]) {
          if (!registeredIds.has(workspaceId)) clearWorkspaceRuntimeState(workspaceId);
        }
        for (const workspaceId of [...workspaceRuntime.keys()]) {
          if (!registeredIds.has(workspaceId)) workspaceRuntime.delete(workspaceId);
        }

        const workspaceKey = [...registeredIds].sort().join('|');
        if (workspaceRuntimeStream && workspaceRuntimeStreamWorkspaceKey === workspaceKey) return;
        closeWorkspaceRuntimeStream();
        workspaceRuntimeStreamWorkspaceKey = workspaceKey;

        if (typeof EventSource !== 'function') {
          scheduleWorkspaceRuntimeFallback();
          return;
        }

        const stream = new EventSource('/api/goal-runtime/events');
        workspaceRuntimeStream = stream;
        stream.addEventListener('open', () => {
          stopWorkspaceRuntimeFallback();
        });
        stream.addEventListener('goal-runtime-snapshot', (event) => {
          try {
            const data = JSON.parse(event.data);
            const workspaceId = data?.workspaceId;
            if (typeof workspaceId === 'string' && registeredIds.has(workspaceId)) {
              applyWorkspaceRuntimeSnapshot(workspaceId, data);
            }
          } catch {
            scheduleWorkspaceRuntimeFallback();
          }
        });
        stream.addEventListener('goal-runtime-event', (event) => {
          try {
            const data = JSON.parse(event.data);
            const workspaceId = data?.event?.workspaceId;
            if (typeof workspaceId === 'string' && registeredIds.has(workspaceId)) {
              noteWorkspaceRuntimeEvent(workspaceId, data);
            }
          } catch {
            scheduleWorkspaceRuntimeFallback();
          }
        });
        stream.addEventListener('goal-runtime-stream-error', (event) => {
          try {
            const data = JSON.parse(event.data);
            const workspaceId = data?.workspaceId;
            if (typeof workspaceId === 'string' && registeredIds.has(workspaceId)) {
              void refreshWorkspaceRuntime(workspaceId);
              return;
            }
          } catch {}
          scheduleWorkspaceRuntimeFallback();
        });
        stream.onerror = () => {
          scheduleWorkspaceRuntimeFallback();
        };
      }

      function runtimeBadgeClass(runtimeState) {
        if (['blocked', 'recovery_required', 'failed'].includes(runtimeState)) return 'badge-offline';
        if (['queued', 'starting', 'running', 'waiting_approval', 'waiting_input', 'recovering'].includes(runtimeState)) return 'badge-syncing';
        return 'badge-state';
      }

      function renderWorkspaceRuntimeCell(workspaceId) {
        const cell = document.createElement('td');
        const runtime = workspaceRuntime.get(workspaceId);
        if (!runtime) {
          const loading = document.createElement('span');
          loading.className = 'badge badge-state';
          loading.textContent = 'Loading runtime';
          cell.appendChild(loading);
          return cell;
        }

        const snapshots = Array.isArray(runtime.snapshots) ? runtime.snapshots : [];
        if (snapshots.length === 0) {
          const empty = document.createElement('span');
          empty.className = 'badge badge-state';
          empty.textContent = runtime.error ? 'Runtime unavailable' : 'No runtime snapshots';
          cell.appendChild(empty);
          return cell;
        }

        const counts = new Map();
        for (const record of snapshots) {
          const state = typeof record?.projection?.runtimeState === 'string' ? record.projection.runtimeState : 'unknown';
          counts.set(state, (counts.get(state) || 0) + 1);
        }
        const order = ['running', 'starting', 'queued', 'waiting_approval', 'waiting_input', 'blocked', 'recovering', 'recovery_required', 'paused', 'idle', 'failed', 'cancelled', 'unknown'];
        for (const state of order) {
          const count = counts.get(state);
          if (!count) continue;
          const badge = document.createElement('span');
          badge.className = 'badge ' + runtimeBadgeClass(state);
          badge.style.marginRight = '6px';
          badge.textContent = state + (count > 1 ? ' ×' + count : '');
          cell.appendChild(badge);
        }
        if (workspaceRuntimeTargets.has(workspaceId)) {
          const catchingUp = document.createElement('span');
          catchingUp.className = 'badge badge-optional';
          catchingUp.style.marginRight = '6px';
          catchingUp.textContent = 'Projection catching up';
          cell.appendChild(catchingUp);
        }
        if (runtime.error) {
          const stale = document.createElement('span');
          stale.className = 'badge badge-optional';
          stale.textContent = 'Refresh unavailable';
          stale.title = runtime.error;
          cell.appendChild(stale);
        }
        return cell;
      }

      function goalRuntimeSnapshot(workspaceId, goalId) {
        const runtime = workspaceRuntime.get(workspaceId);
        if (!runtime || !Array.isArray(runtime.snapshots)) return null;
        return runtime.snapshots.find((record) => record?.projection?.goalId === goalId) || null;
      }

      async function fetchWorkspaceState() {
        const res = await fetchWithTimeout('/api/workspaces');
        const data = await readJsonWithTimeout(res);
        if (!res.ok) throw new Error(errorMessage(data, 'Workspace request failed'));
        return data;
      }

      function applyWorkspaceState(data, resetGoalState = false) {
        cachedWorkspaces = Array.isArray(data.workspaces) ? data.workspaces : [];
        workspaceSelection = data.selection || null;
        if (resetGoalState) {
          workspaceGoals.clear();
          expandedWorkspaceGoals.clear();
          loadingWorkspaceGoals.clear();
          openGoalDetails.clear();
        }
        renderWorkspaces();
        syncWorkspaceRuntimeStreams();
      }

      async function loadWorkspaces() {
        const body = document.getElementById('projects-table-body');
        try {
          const data = await fetchWorkspaceState();
          applyWorkspaceState(data, true);
        } catch (err) {
          if (body) body.replaceChildren(emptyRow(7, 'Failed to load projects: ' + err.message));
          logEvent('ERROR', 'Project refresh failed: ' + err.message);
        }
      }

      async function loadCleanupEvaluations() {
        const body = document.getElementById('cleanup-evaluations-body');
        if (!body) return;
        try {
          const res = await fetchWithTimeout('/api/workspaces/cleanup-evaluations');
          const data = await readJsonWithTimeout(res);
          if (!res.ok) throw new Error(errorMessage(data, 'Cleanup evaluation request failed'));
          const evaluations = Array.isArray(data.evaluations) ? data.evaluations : [];
          body.replaceChildren();
          if (evaluations.length === 0) {
            body.appendChild(emptyRow(5, 'No Goal Workspace cleanup evaluations'));
            return;
          }
          for (const evaluation of evaluations) {
            const row = document.createElement('tr');
            addCell(row, evaluation.workspaceId || '—', 'mono');
            addCell(row, evaluation.goalId || '—', 'mono');
            const cleanupDisposition = evaluation.disposition === 'retention_candidate'
              ? 'Retention candidate'
              : evaluation.disposition === 'retention_pending'
                ? 'Retention pending' + (typeof evaluation.retentionEligibleAt === 'string' ? ' until ' + evaluation.retentionEligibleAt : '')
                : 'Blocked';
            addCell(row, cleanupDisposition);
            addCell(row, Array.isArray(evaluation.blockers) && evaluation.blockers.length > 0
              ? evaluation.blockers.join(', ')
              : '—', 'mono');
            const durableRefs = evaluation.durableReferenceState === 'clear'
              ? 'Clear'
              : evaluation.durableReferenceState === 'present'
                ? 'Present'
                : 'Unknown (fail-closed)';
            addCell(row, durableRefs);
            body.appendChild(row);
          }
        } catch (err) {
          body.replaceChildren(emptyRow(5, 'Failed to load cleanup evaluations: ' + err.message));
          logEvent('WARN', 'Cleanup evaluation refresh failed: ' + err.message);
        }
      }

      /**
       * Read-only approval inbox (#19). The page renders what the CLI prints
       * minus the exact-scope block: no fingerprint, scope, credential or reply
       * command reaches the browser, and nothing here decides or spends.
       */
      function approvalWorkspaceIdForRead() {
        if (approvalsWorkspaceId && cachedWorkspaces.some((workspace) => workspace.id === approvalsWorkspaceId)) {
          return approvalsWorkspaceId;
        }
        const primaryId = workspaceSelection?.primaryWorkspaceId || '';
        if (primaryId) {
          approvalsWorkspaceId = primaryId;
          return primaryId;
        }
        const first = cachedWorkspaces[0];
        approvalsWorkspaceId = first ? first.id : '';
        return approvalsWorkspaceId;
      }

      function renderApprovalWorkspaceOptions() {
        const select = document.getElementById('approval-workspace-select');
        if (!select) return;
        const wanted = approvalWorkspaceIdForRead();
        select.replaceChildren();
        for (const workspace of cachedWorkspaces) {
          const option = document.createElement('option');
          option.value = workspace.id;
          option.textContent = workspace.displayName || workspace.id;
          if (workspace.id === wanted) option.selected = true;
          select.appendChild(option);
        }
        select.disabled = cachedWorkspaces.length === 0;
      }

      function formatApprovalTime(value) {
        const date = new Date(Number(value));
        return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
      }

      function renderApprovalPending(pending, emptyMessage) {
        const list = document.getElementById('approvals-pending');
        if (!list) return;
        list.replaceChildren();
        if (pending.length === 0) {
          const empty = document.createElement('p');
          empty.style.color = 'var(--text-muted)';
          empty.style.fontSize = '12px';
          empty.textContent = emptyMessage;
          list.appendChild(empty);
          return;
        }
        for (const request of pending) {
          const card = document.createElement('article');
          card.className = request.expired === true ? 'approval-card approval-card-expired' : 'approval-card';
          const header = document.createElement('div');
          header.className = 'approval-card-header';
          const title = document.createElement('strong');
          title.className = 'mono';
          title.textContent = request.requestId || 'unknown request';
          header.appendChild(title);
          const expiry = document.createElement('span');
          expiry.className = 'approval-card-expiry';
          expiry.textContent = (request.expired === true ? 'Expired ' : 'Expires ')
            + formatApprovalTime(request.expiresAt);
          header.appendChild(expiry);
          card.appendChild(header);
          const summary = document.createElement('p');
          summary.className = 'approval-summary';
          summary.textContent = typeof request.summary === 'string' && request.summary.length > 0
            ? request.summary
            : 'This request carries no explanation. Read it from the CLI before deciding.';
          card.appendChild(summary);
          const notice = document.createElement('p');
          notice.className = 'approval-notice';
          notice.textContent = request.expired === true
            ? 'Deadline passed. A decision is refused until a CLI read closes this row. '
              + 'This page never grants, revives or spends a request.'
            : 'Decide in a terminal: unified-mpc approvals decide '
              + (request.requestId || '<id>')
              + '. This page never grants, revives or spends a request.';
          card.appendChild(notice);
          list.appendChild(card);
        }
      }

      function renderApprovalHistory(rows, emptyMessage) {
        const body = document.getElementById('approvals-history-body');
        if (!body) return;
        body.replaceChildren();
        if (rows.length === 0) {
          body.appendChild(emptyRow(7, emptyMessage));
          return;
        }
        for (const row of rows) {
          const tr = document.createElement('tr');
          addCell(tr, row.requestId || '—', 'mono');
          addCell(tr, row.state || '—');
          addCell(tr, row.category || '—');
          addCell(tr, row.goalId || '—', 'mono');
          addCell(tr, row.effectSummary || '—');
          addCell(tr, formatApprovalTime(row.createdAt));
          addCell(tr, row.decidedAt == null ? '—' : formatApprovalTime(row.decidedAt));
          body.appendChild(tr);
        }
      }

      async function loadApprovals() {
        const seq = ++approvalsRequestSeq;
        const status = document.getElementById('approvals-status');
        // A deep link to #approvals runs before the first workspace load, so read
        // the workspace list once here instead of showing "no project" until a
        // manual refresh.
        if (cachedWorkspaces.length === 0) {
          try {
            const workspaceData = await fetchWorkspaceState();
            if (seq !== approvalsRequestSeq) return;
            // Cache only: the boot sequence still owns rendering the project table
            // and opening runtime streams, so this read must not duplicate it.
            cachedWorkspaces = Array.isArray(workspaceData.workspaces) ? workspaceData.workspaces : [];
            workspaceSelection = workspaceData.selection || null;
            approvalsWorkspaceReadFailed = false;
          } catch (err) {
            if (seq !== approvalsRequestSeq) return;
            // An unread project list is not the same claim as "no project is
            // registered", so the page says it could not read, not that none exists.
            approvalsWorkspaceReadFailed = true;
            logEvent('WARN', 'Approval inbox workspace read failed: ' + err.message);
          }
        }
        renderApprovalWorkspaceOptions();
        const workspaceId = approvalWorkspaceIdForRead();
        if (!workspaceId) {
          const listMessage = approvalsWorkspaceReadFailed
            ? 'Approval inbox unavailable: the project list could not be read.'
            : 'Register a project to read its approval inbox.';
          const emptyMessage = approvalsWorkspaceReadFailed
            ? 'Project list unavailable.'
            : 'No registered project to read.';
          if (status) status.textContent = listMessage;
          renderApprovalPending([], emptyMessage);
          renderApprovalHistory([], approvalsWorkspaceReadFailed ? 'Project list unavailable' : 'No registered project');
          return;
        }
        if (status) status.textContent = 'Reading the approval store for ' + workspaceId + '...';
        try {
          const res = await fetchWithTimeout('/api/approvals?workspaceId=' + encodeURIComponent(workspaceId));
          const data = await readJsonWithTimeout(res);
          if (seq !== approvalsRequestSeq) return;
          if (!res.ok) throw new Error(errorMessage(data, 'Approval inbox request failed'));
          if (data.available !== true) throw new Error(errorMessage(data, 'Approval inbox is unavailable'));
          const inbox = data.inbox || {};
          const pending = Array.isArray(inbox.pending) ? inbox.pending : [];
          const history = Array.isArray(inbox.history) ? inbox.history : [];
          renderApprovalPending(pending, 'No pending approval requests for this project.');
          renderApprovalHistory(history, 'No decided approvals for this project');
          if (status) {
            status.textContent = pending.length + (pending.length === 1 ? ' pending request' : ' pending requests')
              + ' · ' + history.length + (history.length === 1 ? ' decided record' : ' decided records')
              + ' · read-only';
          }
        } catch (err) {
          if (seq !== approvalsRequestSeq) return;
          if (status) status.textContent = 'Approval inbox unavailable: ' + err.message;
          renderApprovalPending([], 'Approval inbox unavailable.');
          renderApprovalHistory([], 'Approval inbox unavailable');
          logEvent('WARN', 'Approval inbox refresh failed: ' + err.message);
        }
      }

      function renderWorkspaces() {
        const body = document.getElementById('projects-table-body');
        if (!body) return;
        body.replaceChildren();
        if (cachedWorkspaces.length === 0) {
          body.appendChild(emptyRow(7, 'No registered project workspaces'));
          return;
        }
        const activeIds = new Set(workspaceSelection?.activeWorkspaceIds || []);
        const primaryId = workspaceSelection?.primaryWorkspaceId || '';
        for (const workspace of cachedWorkspaces) {
          const active = activeIds.has(workspace.id);
          const primary = primaryId === workspace.id;
          const openGoalCount = Number.isFinite(Number(workspace.openGoalCount)) ? Number(workspace.openGoalCount) : 0;
          const row = document.createElement('tr');
          addCell(row, workspace.displayName || workspace.id);
          addCell(row, workspace.realRootPath || workspace.rootPath || '', 'mono');
          addCell(row, active ? 'In Scope' : 'Out of Scope');
          addCell(row, primary ? 'Default' : '—');
          row.appendChild(renderWorkspaceRuntimeCell(workspace.id));

          const goalsCell = document.createElement('td');
          if (openGoalCount <= 0) {
            const noGoals = document.createElement('span');
            noGoals.className = 'badge badge-healthy';
            noGoals.textContent = 'No open goals';
            goalsCell.appendChild(noGoals);
          } else {
            const goalsToggle = document.createElement('button');
            goalsToggle.type = 'button';
            goalsToggle.className = 'btn btn-secondary btn-sm project-goals-toggle';
            goalsToggle.setAttribute('aria-expanded', expandedWorkspaceGoals.has(workspace.id) ? 'true' : 'false');
            goalsToggle.textContent = (expandedWorkspaceGoals.has(workspace.id) ? '▾ ' : '▸ ') + openGoalCount + (openGoalCount === 1 ? ' open goal' : ' open goals');
            goalsToggle.addEventListener('click', () => toggleWorkspaceGoals(workspace.id));
            goalsCell.appendChild(goalsToggle);
            if (workspace.preferredGoalId) {
              const selected = document.createElement('span');
              selected.className = 'badge badge-optional';
              selected.style.marginLeft = '6px';
              selected.textContent = 'Preferred goal';
              goalsCell.appendChild(selected);
            }
          }
          row.appendChild(goalsCell);

          const action = document.createElement('td');
          const activeButton = document.createElement('button');
          activeButton.type = 'button';
          activeButton.className = active ? 'btn btn-secondary btn-sm' : 'btn btn-sm';
          activeButton.textContent = active ? 'Remove from Scope' : 'Add to Scope';
          activeButton.disabled = primary;
          activeButton.title = primary ? 'Set another Default project before removing this project from Web scope' : 'Selection scope does not start, pause, or cancel project execution';
          activeButton.addEventListener('click', () => updateWorkspaceSelection(workspace.id, active ? 'deactivate' : 'activate'));
          action.appendChild(activeButton);
          if (!primary) {
            const primaryButton = document.createElement('button');
            primaryButton.type = 'button';
            primaryButton.className = 'btn btn-secondary btn-sm';
            primaryButton.style.marginLeft = '8px';
            primaryButton.textContent = 'Set Default';
            primaryButton.addEventListener('click', () => updateWorkspaceSelection(workspace.id, 'primary'));
            action.appendChild(primaryButton);
          }
          const removeButton = document.createElement('button');
          removeButton.type = 'button';
          removeButton.className = 'btn btn-secondary btn-sm';
          removeButton.style.marginLeft = '8px';
          removeButton.textContent = 'Unregister';
          removeButton.title = 'Unregister this project from Unified-MPC without deleting its source directory or changing runtime execution';
          removeButton.addEventListener('click', () => removeWorkspace(workspace.id, workspace.displayName || workspace.id));
          action.appendChild(removeButton);
          row.appendChild(action);
          body.appendChild(row);

          if (expandedWorkspaceGoals.has(workspace.id)) {
            const goalsRow = document.createElement('tr');
            goalsRow.className = 'project-goals-row';
            const goalsPanelCell = document.createElement('td');
            goalsPanelCell.colSpan = 7;
            goalsPanelCell.appendChild(renderWorkspaceGoalsPanel(workspace));
            goalsRow.appendChild(goalsPanelCell);
            body.appendChild(goalsRow);
          }
        }
      }

      function renderWorkflowGatePosture(projection) {
        if (!projection || projection.phase !== 'mutate') return null;
        const block = document.createElement('div');
        block.className = 'project-goal-blockers';
        const heading = 'Mutate gate: ' + projection.mode;
        const verdict = projection.blocked === true
          ? 'requires evidence for a path-named write'
          : projection.blocked === false
            ? 'nothing required for a path-named write'
            : 'the requirement is workspace-wide; whether your session satisfies it is not readable here';
        block.textContent = heading + ' — ' + verdict;
        if (typeof projection.note === 'string' && projection.note.length > 0) {
          const note = document.createElement('div');
          note.className = 'project-goal-blockers';
          note.textContent = projection.note;
          block.appendChild(note);
        }
        if (projection.evaluated === false) {
          const unseen = document.createElement('div');
          unseen.className = 'project-goal-blockers';
          unseen.textContent = 'Live harness state is per session and not readable from the WebUI; this is the workspace posture, not a verdict about your session.';
          block.appendChild(unseen);
        }
        for (const blocker of Array.isArray(projection.blockers) ? projection.blockers : []) {
          const line = document.createElement('div');
          line.textContent = 'Blocker: ' + blocker.code
            + (blocker.detail ? ' (' + blocker.detail + ')' : '')
            + ' — ' + blocker.clearedBy;
          block.appendChild(line);
        }
        return block;
      }

      function renderWorkspaceGoalsPanel(workspace) {
        const panel = document.createElement('div');
        panel.className = 'project-goals-panel';
        if (loadingWorkspaceGoals.has(workspace.id)) {
          panel.textContent = 'Loading open goals...';
          return panel;
        }
        const state = workspaceGoals.get(workspace.id);
        if (!state) {
          panel.textContent = 'Open goals are loaded only when this project is expanded.';
          return panel;
        }
        if (state.error) {
          panel.textContent = 'Failed to load goals: ' + state.error;
          return panel;
        }
        if (!Array.isArray(state.goals) || state.goals.length === 0) {
          panel.textContent = 'No open goals';
        } else {
          for (const goal of state.goals) {
            panel.appendChild(renderGoalCard(workspace.id, goal, state.preferredGoalId));
          }
        }
        // The gate posture answers "why is nothing moving here" even when there is
        // no goal to attach the answer to, so it is appended after the placeholder.
        const gate = renderWorkflowGatePosture(state.workflowGate);
        if (gate !== null) panel.appendChild(gate);
        return panel;
      }

      function renderGoalCard(workspaceId, goal, preferredGoalId) {
        const card = document.createElement('article');
        card.className = 'project-goal-card';
        const header = document.createElement('div');
        header.className = 'project-goal-header';
        const title = document.createElement('div');
        const key = document.createElement('strong');
        key.className = 'mono';
        key.textContent = goal.goalKey || goal.goalId;
        title.appendChild(key);
        const status = document.createElement('span');
        status.className = 'badge badge-state';
        status.style.marginLeft = '8px';
        status.textContent = 'Lifecycle: ' + (goal.status || 'active');
        title.appendChild(status);
        if (preferredGoalId === goal.goalId) {
          const preferred = document.createElement('span');
          preferred.className = 'badge badge-healthy';
          preferred.style.marginLeft = '6px';
          preferred.textContent = 'Preferred goal';
          title.appendChild(preferred);
        }
        header.appendChild(title);
        const updated = document.createElement('span');
        updated.className = 'project-goal-updated mono';
        const updatedDate = new Date(goal.updatedAt);
        updated.textContent = Number.isNaN(updatedDate.getTime()) ? '' : 'Updated ' + updatedDate.toLocaleString();
        header.appendChild(updated);
        card.appendChild(header);

        const objective = document.createElement('p');
        objective.className = 'project-goal-objective';
        objective.textContent = goal.objective || 'No objective description available.';
        card.appendChild(objective);

        const metadata = document.createElement('div');
        metadata.className = 'project-goal-meta';
        const completed = Number(goal.progress?.completed || 0);
        const total = Number(goal.progress?.total || 0);
        const metadataValues = [
          'Plan phase: ' + (goal.currentPhase || 'unknown'),
          'Plan progress: ' + completed + ' / ' + total + ' steps',
        ];
        for (const value of metadataValues) {
          const chip = document.createElement('span');
          chip.className = 'badge badge-state';
          chip.textContent = value;
          metadata.appendChild(chip);
        }
        const runtimeSnapshot = goalRuntimeSnapshot(workspaceId, goal.goalId);
        const runtimeProjection = runtimeSnapshot?.projection;
        if (runtimeProjection) {
          for (const value of [
            'Runtime: ' + runtimeProjection.runtimeState,
            'Integration: ' + runtimeProjection.integrationState,
            'Workspace: ' + runtimeProjection.workspaceState,
            ...(runtimeProjection.phase ? ['Runtime phase: ' + runtimeProjection.phase] : []),
            ...(Number.isInteger(runtimeProjection.executionGeneration) ? ['Execution gen: ' + runtimeProjection.executionGeneration] : []),
          ]) {
            const chip = document.createElement('span');
            chip.className = 'badge ' + (value.startsWith('Runtime: ') ? runtimeBadgeClass(runtimeProjection.runtimeState) : 'badge-state');
            chip.textContent = value;
            metadata.appendChild(chip);
          }
        }
        card.appendChild(metadata);

        if (runtimeProjection?.blocker) {
          const blocker = document.createElement('div');
          blocker.className = 'project-goal-blockers';
          blocker.textContent = 'Runtime blocker: ' + runtimeProjection.blocker.kind
            + (runtimeProjection.blocker.detail ? ' — ' + runtimeProjection.blocker.detail : '');
          card.appendChild(blocker);
        }
        if (Array.isArray(goal.blockers) && goal.blockers.length > 0) {
          const blockers = document.createElement('div');
          blockers.className = 'project-goal-blockers';
          blockers.textContent = 'Plan blockers: ' + goal.blockers.join(' • ');
          card.appendChild(blockers);
        }

        const actions = document.createElement('div');
        actions.className = 'project-goal-actions';
        const continueButton = document.createElement('button');
        continueButton.type = 'button';
        continueButton.className = 'btn btn-sm goal-continue-btn';
        continueButton.disabled = preferredGoalId === goal.goalId;
        continueButton.textContent = preferredGoalId === goal.goalId ? 'Preferred' : 'Select Goal';
        continueButton.title = 'Select this preferred goal for Web context only; this does not start or resume runtime execution';
        continueButton.addEventListener('click', () => continueWorkspaceGoal(workspaceId, goal.goalId));
        actions.appendChild(continueButton);

        const detailKey = workspaceId + ':' + goal.goalId;
        const openButton = document.createElement('button');
        openButton.type = 'button';
        openButton.className = 'btn btn-secondary btn-sm goal-open-btn';
        openButton.textContent = openGoalDetails.has(detailKey) ? 'Close' : 'Open';
        openButton.addEventListener('click', () => {
          if (openGoalDetails.has(detailKey)) openGoalDetails.delete(detailKey);
          else openGoalDetails.add(detailKey);
          renderWorkspaces();
        });
        actions.appendChild(openButton);
        card.appendChild(actions);

        if (openGoalDetails.has(detailKey)) {
          const details = document.createElement('div');
          details.className = 'project-goal-details';
          const nextAction = document.createElement('div');
          nextAction.textContent = 'Next: ' + (goal.nextAction || 'No next action recorded');
          details.appendChild(nextAction);
          if (Array.isArray(goal.steps) && goal.steps.length > 0) {
            const steps = document.createElement('ol');
            steps.className = 'project-goal-steps';
            for (const step of goal.steps) {
              const item = document.createElement('li');
              item.textContent = (step.title || step.id) + ' — ' + (step.status || 'pending');
              steps.appendChild(item);
            }
            details.appendChild(steps);
          }
          card.appendChild(details);
        }
        return card;
      }

      async function toggleWorkspaceGoals(workspaceId) {
        if (expandedWorkspaceGoals.has(workspaceId)) {
          expandedWorkspaceGoals.delete(workspaceId);
          renderWorkspaces();
          return;
        }
        expandedWorkspaceGoals.add(workspaceId);
        if (!workspaceGoals.has(workspaceId)) {
          void loadWorkspaceGoals(workspaceId);
          return;
        }
        renderWorkspaces();
      }

      async function loadWorkspaceGoals(workspaceId) {
        loadingWorkspaceGoals.add(workspaceId);
        renderWorkspaces();
        const endpoint = '/api/workspaces/' + encodeURIComponent(workspaceId) + '/goals';
        try {
          const res = await fetchWithTimeout(endpoint);
          const data = await readJsonWithTimeout(res);
          if (!res.ok) throw new Error(errorMessage(data, 'Goal request failed'));
          workspaceGoals.set(workspaceId, {
            goals: Array.isArray(data.goals) ? data.goals : [],
            preferredGoalId: data.preferredGoalId || null,
            workflowGate: data.workflowGate || null,
            error: null,
          });
        } catch (err) {
          workspaceGoals.set(workspaceId, { goals: [], preferredGoalId: null, error: err.message });
          logEvent('ERROR', 'Goal refresh failed for ' + workspaceId + ': ' + err.message);
        } finally {
          loadingWorkspaceGoals.delete(workspaceId);
          renderWorkspaces();
        }
      }

      async function continueWorkspaceGoal(workspaceId, goalId) {
        try {
          const endpoint = '/api/workspaces/' + encodeURIComponent(workspaceId) + '/goals/' + encodeURIComponent(goalId) + '/continue';
          const { res, data } = await mutationJson(endpoint, { method: 'PUT' });
          if (!res.ok || !data.goal) throw new Error(errorMessage(data, 'Goal continuation selection failed'));
          workspaceSelection = data.selection || workspaceSelection;
          cachedWorkspaces = cachedWorkspaces.map((workspace) => workspace.id === workspaceId
            ? { ...workspace, preferredGoalId: data.preferredGoalId || goalId }
            : workspace);
          const current = workspaceGoals.get(workspaceId);
          if (current) workspaceGoals.set(workspaceId, { ...current, preferredGoalId: data.preferredGoalId || goalId });
          renderWorkspaces();
          showToast('Preferred goal updated; execution was not started');
          logEvent('SUCCESS', 'Preferred goal selected for ' + workspaceId + ': ' + (data.goal.goalKey || goalId));
        } catch (err) {
          showToast('Goal selection failed: ' + err.message, true);
          logEvent('ERROR', 'Goal continuation selection failed: ' + err.message);
        }
      }

      async function updateWorkspaceSelection(workspaceId, operation) {
        try {
          const endpoint = '/api/workspaces/' + encodeURIComponent(workspaceId) + '/' + (operation === 'primary' ? 'primary' : 'active');
          const method = operation === 'deactivate' ? 'DELETE' : 'PUT';
          const { res, data } = await mutationJson(endpoint, { method });
          if (!res.ok || !data.selection) throw new Error(errorMessage(data, 'Workspace selection failed'));
          workspaceSelection = data.selection;
          renderWorkspaces();
          showToast(operation === 'primary' ? 'Default Project updated' : 'Project scope updated');
          logEvent('SUCCESS', 'Workspace selection updated for ' + workspaceId + ' (' + operation + ')');
        } catch (err) {
          if (isRequestTimeout(err)) {
            try {
              const reconciled = await fetchWorkspaceState();
              applyWorkspaceState(reconciled, false);
              const activeIds = new Set(reconciled.selection?.activeWorkspaceIds || []);
              const applied = operation === 'primary'
                ? reconciled.selection?.primaryWorkspaceId === workspaceId
                : operation === 'deactivate'
                  ? !activeIds.has(workspaceId)
                  : activeIds.has(workspaceId);
              if (applied) {
                showToast(operation === 'primary' ? 'Default Project updated' : 'Project scope updated');
                logEvent('SUCCESS', 'Workspace selection reconciled after response timeout for ' + workspaceId + ' (' + operation + ')');
                return;
              }
              showToast('Project update timed out; current state was refreshed. Retry if needed.', true);
              logEvent('WARN', 'Workspace selection timed out without observed commit for ' + workspaceId + ' (' + operation + ')');
              return;
            } catch (reconcileErr) {
              showToast('Project update timed out; outcome is unknown. Refresh before retrying.', true);
              logEvent('ERROR', 'Workspace selection reconciliation failed: ' + reconcileErr.message);
              return;
            }
          }
          showToast('Project update failed: ' + err.message, true);
          logEvent('ERROR', 'Workspace selection update failed: ' + err.message);
        }
      }

      async function removeWorkspace(workspaceId, displayName) {
        const confirmed = window.confirm('Unregister "' + displayName + '" from Unified-MPC? The source directory will not be deleted, and this does not stop or cancel running work.');
        if (!confirmed) return;
        try {
          const endpoint = '/api/workspaces/' + encodeURIComponent(workspaceId);
          const { res, data } = await mutationJson(endpoint, { method: 'DELETE' });
          if (!res.ok) throw new Error(errorMessage(data, 'Project unregistration failed'));
          await loadWorkspaces();
          showToast('Project unregistered from Unified-MPC');
          logEvent('SUCCESS', 'Workspace registration removed for ' + workspaceId + '; source files were not deleted');
        } catch (err) {
          if (isRequestTimeout(err)) {
            try {
              const reconciled = await fetchWorkspaceState();
              applyWorkspaceState(reconciled, false);
              if (!cachedWorkspaces.some((workspace) => workspace.id === workspaceId)) {
                showToast('Project unregistered from Unified-MPC');
                logEvent('SUCCESS', 'Workspace removal reconciled after response timeout for ' + workspaceId);
                return;
              }
              showToast('Project removal timed out; project is still registered. Retry if needed.', true);
              logEvent('WARN', 'Workspace removal timed out without observed removal for ' + workspaceId);
              return;
            } catch (reconcileErr) {
              showToast('Project removal timed out; outcome is unknown. Refresh before retrying.', true);
              logEvent('ERROR', 'Workspace removal reconciliation failed: ' + reconcileErr.message);
              return;
            }
          }
          showToast('Project unregistration failed: ' + err.message, true);
          logEvent('ERROR', 'Workspace removal failed: ' + err.message);
        }
      }

      async function loadInventory() {
        const serverBody = document.getElementById('server-table-body');
        const skillBody = document.getElementById('skill-table-body');
        const detailedServerBody = document.getElementById('server-table-detailed-body');
        const detailedSkillBody = document.getElementById('skill-table-detailed-body');

        try {
          const [serversRes, skillsRes, canonicalRes] = await Promise.all([
            fetchWithTimeout('/api/servers'),
            fetchWithTimeout('/api/skills'),
            fetchWithTimeout('/api/extensions/canonical'),
          ]);
          if (!serversRes.ok || !skillsRes.ok || !canonicalRes.ok) throw new Error('Inventory request failed');
          cachedServers = (await readJsonWithTimeout(serversRes)).servers || [];
          cachedSkills = (await readJsonWithTimeout(skillsRes)).skills || [];
          cachedCanonicalExtensions = await readJsonWithTimeout(canonicalRes);

          // Canonical installed-state drives inventory counts; runtime projections remain available for prune actions.
          const serversCountEl = document.getElementById('stat-servers-count');
          if (serversCountEl) serversCountEl.textContent = String(cachedCanonicalExtensions.mcpServers?.entries?.length || 0);
          const skillsCountEl = document.getElementById('stat-skills-count');
          if (skillsCountEl) skillsCountEl.textContent = String(cachedCanonicalExtensions.skills?.entries?.length || 0);

          renderServerTables();
          renderSkillTables();
          renderCanonicalExtensionDiagnostics();
        } catch (err) {
          cachedCanonicalExtensions = null;
          if (serverBody) serverBody.replaceChildren(emptyRow(5, 'Failed to load server inventory'));
          if (skillBody) skillBody.replaceChildren(emptyRow(4, 'Failed to load skill inventory'));
          const canonicalServerBody = document.getElementById('canonical-server-diagnostics-body');
          const canonicalSkillBody = document.getElementById('canonical-skill-diagnostics-body');
          if (canonicalServerBody) canonicalServerBody.replaceChildren(emptyRow(4, 'Canonical MCP diagnostics unavailable'));
          if (canonicalSkillBody) canonicalSkillBody.replaceChildren(emptyRow(4, 'Canonical Skill diagnostics unavailable'));
          logEvent('ERROR', 'Inventory refresh error: ' + err.message);
        }
      }

      function renderServerTables(filterQuery = '') {
        const serverBody = document.getElementById('server-table-body');
        const detailedServerBody = document.getElementById('server-table-detailed-body');

        const filtered = cachedServers.filter(s => {
          if (!filterQuery) return true;
          const q = filterQuery.toLowerCase();
          return (s.name && s.name.toLowerCase().includes(q)) ||
                 (s.command && s.command.toLowerCase().includes(q)) ||
                 (s.source && s.source.toLowerCase().includes(q));
        });

        if (serverBody) {
          serverBody.replaceChildren();
          if (cachedServers.length === 0) {
            serverBody.appendChild(emptyRow(5, 'No MCP servers discovered'));
          } else {
            for (const server of cachedServers) {
              const row = document.createElement('tr');
              addCell(row, server.name);
              addCell(row, server.source, 'mono');
              addCell(row, server.command, 'mono');
              addCell(row, server.excluded ? 'excluded' : server.enabled ? 'enabled' : 'disabled');
              const action = document.createElement('td');
              const button = document.createElement('button');
              button.className = 'btn btn-danger btn-sm prune-server-btn';
              button.type = 'button';
              button.textContent = 'Prune';
              button.dataset.serverId = server.serverId;
              button.addEventListener('click', () => pruneServer(server));
              action.appendChild(button);
              row.appendChild(action);
              serverBody.appendChild(row);
            }
          }
        }

        if (detailedServerBody) {
          detailedServerBody.replaceChildren();
          if (filtered.length === 0) {
            detailedServerBody.appendChild(emptyRow(5, 'No servers matching filter'));
          } else {
            for (const server of filtered) {
              const row = document.createElement('tr');
              const idCell = addCell(row, server.name);
              const subId = document.createElement('div');
              subId.className = 'mono';
              subId.style.fontSize = '11px';
              subId.style.color = 'var(--text-muted)';
              subId.textContent = server.serverId;
              idCell.appendChild(subId);

              addCell(row, server.source, 'mono');
              addCell(row, server.command, 'mono');
              const stateCell = document.createElement('td');
              const stateBadge = document.createElement('span');
              stateBadge.className = 'badge ' + (server.excluded ? 'badge-offline' : server.enabled ? 'badge-healthy' : 'badge-syncing');
              stateBadge.textContent = server.excluded ? 'excluded' : server.enabled ? 'active' : 'disabled';
              stateCell.appendChild(stateBadge);
              row.appendChild(stateCell);

              const action = document.createElement('td');
              const button = document.createElement('button');
              button.className = 'btn btn-danger btn-sm prune-server-btn';
              button.type = 'button';
              button.textContent = 'Prune Server';
              button.dataset.serverId = server.serverId;
              button.addEventListener('click', () => pruneServer(server));
              action.appendChild(button);
              row.appendChild(action);
              detailedServerBody.appendChild(row);
            }
          }
        }
      }

      function renderSkillTables(filterQuery = '') {
        const skillBody = document.getElementById('skill-table-body');
        const detailedSkillBody = document.getElementById('skill-table-detailed-body');

        const filtered = cachedSkills.filter(s => {
          if (!filterQuery) return true;
          const q = filterQuery.toLowerCase();
          return (s.name && s.name.toLowerCase().includes(q)) ||
                 (s.description && s.description.toLowerCase().includes(q)) ||
                 (s.source && s.source.toLowerCase().includes(q));
        });

        if (skillBody) {
          skillBody.replaceChildren();
          if (cachedSkills.length === 0) {
            skillBody.appendChild(emptyRow(4, 'No skills discovered'));
          } else {
            for (const skill of cachedSkills) {
              const row = document.createElement('tr');
              addCell(row, skill.name);
              addCell(row, skill.source, 'mono');
              addCell(row, skill.description);
              const action = document.createElement('td');
              const button = document.createElement('button');
              button.className = 'btn btn-danger btn-sm prune-skill-btn';
              button.type = 'button';
              button.textContent = 'Prune';
              button.dataset.serverId = skill.name;
              button.addEventListener('click', () => pruneSkill(skill));
              action.appendChild(button);
              row.appendChild(action);
              skillBody.appendChild(row);
            }
          }
        }

        if (detailedSkillBody) {
          detailedSkillBody.replaceChildren();
          if (filtered.length === 0) {
            detailedSkillBody.appendChild(emptyRow(5, 'No skills matching filter'));
          } else {
            for (const skill of filtered) {
              const row = document.createElement('tr');
              addCell(row, skill.name);
              addCell(row, skill.source, 'mono');
              addCell(row, skill.description || 'No description provided');
              const scopeCell = document.createElement('td');
              const scopeBadge = document.createElement('span');
              scopeBadge.className = 'badge badge-optional';
              scopeBadge.textContent = skill.scope || 'global';
              scopeCell.appendChild(scopeBadge);
              row.appendChild(scopeCell);

              const action = document.createElement('td');
              const button = document.createElement('button');
              button.className = 'btn btn-danger btn-sm prune-skill-btn';
              button.type = 'button';
              button.textContent = 'Prune Skill';
              button.dataset.serverId = skill.name;
              button.addEventListener('click', () => pruneSkill(skill));
              action.appendChild(button);
              row.appendChild(action);
              detailedSkillBody.appendChild(row);
            }
          }
        }
      }

      function canonicalGenerationLabel(activeGeneration) {
        if (!activeGeneration) return 'none (direct/current registry state)';
        const previous = activeGeneration.previousGenerationId
          ? ' · previous ' + activeGeneration.previousGenerationId
          : '';
        return activeGeneration.activeGenerationId + previous;
      }

      function canonicalCompatibilityLabel(entry) {
        const parts = [entry.enabled === false ? 'disabled' : 'enabled', entry.compatibilityState || 'unknown'];
        if (entry.conflict) parts.push('conflict');
        if (Array.isArray(entry.missingCommands) && entry.missingCommands.length > 0) {
          parts.push('missing: ' + entry.missingCommands.join(', '));
        }
        return parts.join(' · ');
      }

      function canonicalProvenanceLabel(entry) {
        if (!Array.isArray(entry.provenance) || entry.provenance.length === 0) return 'unknown';
        return entry.provenance.map((source) => {
          const parts = [source.originType || 'unknown', source.origin || 'unknown'];
          if (source.sourceClient) parts.push('client=' + source.sourceClient);
          if (source.version) parts.push('version=' + source.version);
          if (source.revision) parts.push('revision=' + source.revision);
          if (source.importedAt) parts.push('imported=' + source.importedAt);
          return parts.join(' · ');
        }).join(' | ');
      }

      function renderCanonicalRows(entries, body) {
        if (!body) return;
        body.replaceChildren();
        if (!Array.isArray(entries) || entries.length === 0) {
          body.appendChild(emptyRow(4, 'No canonical installed entries'));
          return;
        }
        for (const entry of entries) {
          const row = document.createElement('tr');
          addCell(row, entry.id || entry.name, 'mono');
          const compatibilityCell = addCell(row, canonicalCompatibilityLabel(entry));
          compatibilityCell.style.color = entry.compatibilityState === 'compatible'
            ? 'var(--status-healthy)'
            : entry.compatibilityState === 'unknown'
              ? 'var(--status-syncing)'
              : 'var(--status-offline)';
          addCell(row, entry.fingerprint || (Array.isArray(entry.variantFingerprints) ? entry.variantFingerprints.join(', ') : ''), 'mono');
          addCell(row, canonicalProvenanceLabel(entry), 'mono');
        }
      }

      function renderCanonicalExtensionDiagnostics() {
        if (!cachedCanonicalExtensions) return;
        const registryGeneration = cachedCanonicalExtensions.registryGeneration ?? 0;
        const skills = cachedCanonicalExtensions.skills || { entries: [], activeGeneration: null };
        const mcpServers = cachedCanonicalExtensions.mcpServers || { entries: [], activeGeneration: null };

        const serverMeta = document.getElementById('canonical-server-registry-meta');
        if (serverMeta) {
          serverMeta.textContent = 'Registry generation: ' + registryGeneration
            + ' · Active generation: ' + canonicalGenerationLabel(mcpServers.activeGeneration);
        }
        const skillMeta = document.getElementById('canonical-skill-registry-meta');
        if (skillMeta) {
          skillMeta.textContent = 'Registry generation: ' + registryGeneration
            + ' · Active generation: ' + canonicalGenerationLabel(skills.activeGeneration);
        }

        renderCanonicalRows(mcpServers.entries, document.getElementById('canonical-server-diagnostics-body'));
        renderCanonicalRows(skills.entries, document.getElementById('canonical-skill-diagnostics-body'));
      }

      async function pruneServer(server) {
        if (!window.confirm('Prune server ' + server.name + '?')) return;
        try {
          logEvent('INFO', 'Initiating server prune for ' + server.name + ' (' + server.serverId + ')');
          const { res, data: result } = await mutationJson('/api/servers/prune', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ serverId: server.serverId }),
          });
          if (!res.ok || !result.ok) throw new Error(errorMessage(result, 'Server prune failed'));
          showToast('Pruned server ' + server.name);
          logEvent('SUCCESS', 'Server ' + server.name + ' pruned successfully');
          loadInventory();
        } catch (err) {
          showToast(err.message, true);
          logEvent('ERROR', 'Failed to prune server ' + server.name + ': ' + err.message);
        }
      }

      async function pruneSkill(skill) {
        if (!window.confirm('Prune skill ' + skill.name + '?')) return;
        try {
          logEvent('INFO', 'Initiating skill prune for ' + skill.name);
          const { res, data: result } = await mutationJson('/api/skills/prune', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: skill.name }),
          });
          if (!res.ok || !result.ok) throw new Error(errorMessage(result, 'Skill prune failed'));
          showToast('Pruned skill ' + skill.name);
          logEvent('SUCCESS', 'Skill ' + skill.name + ' pruned successfully');
          loadInventory();
        } catch (err) {
          showToast(err.message, true);
          logEvent('ERROR', 'Failed to prune skill ' + skill.name + ': ' + err.message);
        }
      }

      function renderGatewayUnavailable() {
        const statBridge = document.getElementById('stat-bridge-state');
        if (statBridge) {
          statBridge.textContent = 'UNKNOWN';
          statBridge.style.color = 'var(--status-offline)';
        }
        const bridgeEl = document.getElementById('bridge-state');
        if (bridgeEl) {
          bridgeEl.textContent = 'UNKNOWN';
          bridgeEl.style.color = 'var(--text-secondary)';
        }
        const tunnelEl = document.getElementById('tunnel-url');
        if (tunnelEl) tunnelEl.textContent = 'Unknown';
        const viewTunnelUrl = document.getElementById('chatgpt-view-tunnel-url');
        if (viewTunnelUrl) viewTunnelUrl.textContent = 'Unknown';
        const viewTunnelBadge = document.getElementById('chatgpt-view-tunnel-badge');
        if (viewTunnelBadge) {
          viewTunnelBadge.textContent = 'Status Unknown';
          viewTunnelBadge.className = 'badge mono badge-state';
        }
        for (const step of ['stopped', 'initializing', 'healthy', 'connected']) {
          const el = document.getElementById('step-' + step);
          if (el) {
            el.style.borderColor = 'var(--border-subtle)';
            el.style.background = 'var(--surface-2)';
          }
        }
        const canvasDot = document.getElementById('canvas-gateway-dot');
        if (canvasDot) canvasDot.setAttribute('fill', '#EF4444');
        for (const id of ['connect-btn', 'chatgpt-view-connect-btn']) {
          const btn = document.getElementById(id);
          if (btn) {
            btn.disabled = true;
            btn.title = 'Gateway status unavailable';
          }
        }
      }

      let gatewayStatusSeq = 0;
      let gatewayStatusAppliedSeq = 0;

      async function loadGatewayStatus() {
        const seq = ++gatewayStatusSeq;
        try {
          const res = await fetchWithTimeout('/api/chatgpt-gateway/status');
          if (!res.ok) throw new Error('Gateway status failed');
          const data = await readJsonWithTimeout(res);
          if (seq <= gatewayStatusAppliedSeq) return;
          const state = data.state || 'STOPPED';
          const bridgeEl = document.getElementById('bridge-state');
          const connectBtn = document.getElementById('connect-btn');
          const tunnelEl = document.getElementById('tunnel-url');

          const statBridge = document.getElementById('stat-bridge-state');
          if (statBridge) {
            statBridge.textContent = state;
            statBridge.style.color = state === 'BRIDGE_HEALTHY' || state === 'SESSION_CONNECTED'
              ? 'var(--status-healthy)'
              : state === 'INITIALIZING' ? 'var(--status-syncing)' : 'var(--status-offline)';
          }

          if (bridgeEl) bridgeEl.textContent = state;
          if (tunnelEl) tunnelEl.textContent = data.tunnelUrl || 'None';

          // Visual Gateway view elements
          const viewTunnelUrl = document.getElementById('chatgpt-view-tunnel-url');
          if (viewTunnelUrl) viewTunnelUrl.textContent = data.mcpUrl || 'None';
          const viewTunnelBadge = document.getElementById('chatgpt-view-tunnel-badge');
          if (viewTunnelBadge) {
            viewTunnelBadge.textContent = data.tunnelUrl ? 'Active Tunnel' : 'No Tunnel';
            viewTunnelBadge.className = 'badge mono ' + (data.tunnelUrl ? 'badge-healthy' : 'badge-state');
          }

          // Stepper highlighting
          const steps = ['stopped', 'initializing', 'healthy', 'connected'];
          for (const s of steps) {
            const el = document.getElementById('step-' + s);
            if (el) {
              el.style.borderColor = 'var(--border-subtle)';
              el.style.background = 'var(--surface-2)';
            }
          }
          let activeStep = 'stopped';
          if (state === 'INITIALIZING') activeStep = 'initializing';
          else if (state === 'BRIDGE_HEALTHY') activeStep = 'healthy';
          else if (state === 'SESSION_CONNECTED') activeStep = 'connected';
          const activeStepEl = document.getElementById('step-' + activeStep);
          if (activeStepEl) {
            activeStepEl.style.borderColor = 'var(--status-healthy)';
            activeStepEl.style.background = 'rgba(16, 185, 129, 0.08)';
          }

          // Canvas node dot
          const canvasDot = document.getElementById('canvas-gateway-dot');
          if (canvasDot) {
            canvasDot.setAttribute('fill', state === 'BRIDGE_HEALTHY' || state === 'SESSION_CONNECTED' ? '#10B981' : state === 'INITIALIZING' ? '#F59E0B' : '#EF4444');
          }

          const viewConnectBtn = document.getElementById('chatgpt-view-connect-btn');
          const isHealthy = (state === 'BRIDGE_HEALTHY');

          if (connectBtn) {
            connectBtn.disabled = !isHealthy;
            connectBtn.title = isHealthy ? 'Ready to connect' : 'Bridge must be in BRIDGE_HEALTHY state before connecting';
          }
          if (viewConnectBtn) {
            viewConnectBtn.disabled = !isHealthy;
            viewConnectBtn.title = isHealthy ? 'Ready to connect' : 'Bridge must be in BRIDGE_HEALTHY state before connecting';
          }
          if (bridgeEl) {
            bridgeEl.style.color = isHealthy ? 'var(--status-healthy)' : state === 'INITIALIZING' ? 'var(--status-syncing)' : 'var(--text-secondary)';
          }
          gatewayStatusAppliedSeq = seq;
          noteEndpointAvailable('ChatGPT gateway');
        } catch (err) {
          if (seq <= gatewayStatusAppliedSeq) return;
          renderGatewayUnavailable();
          gatewayStatusAppliedSeq = seq;
          if (isBackendTransportError(err)) noteEndpointUnavailable('ChatGPT gateway', err);
          else console.error(err);
        }
      }

      async function loadSettings() {
        try {
          const res = await fetchWithTimeout('/api/settings');
          if (!res.ok) throw new Error('Settings request failed');
          const data = await readJsonWithTimeout(res);
          const settings = data.settings || {};
          const persistence = data.persistence || {};
          for (const [id, value] of [
            ['settings-account-id', settings.accountId || ''],
            ['settings-zone-name', settings.zoneName || ''],
            ['settings-tunnel-name', settings.tunnelName || ''],
            ['settings-public-url', settings.publicUrl || ''],
            ['settings-origin-url', settings.originUrl || ''],
            ['settings-allowed-hostnames', (settings.allowedHostnames || []).join(', ')],
            ['settings-allowed-origins', (settings.allowedOrigins || []).join(', ')],
          ]) {
            const field = document.getElementById(id);
            if (field) field.value = value;
          }
          const tokenField = document.getElementById('settings-api-token');
          if (tokenField) {
            tokenField.placeholder = settings.cloudflareApiTokenConfigured ? 'Saved in Linux Secret Service — leave blank to reuse' : 'Paste Cloudflare API token (stored in Linux Secret Service)';
          }
          const persistenceStatus = document.getElementById('settings-persistence-status');
          if (persistenceStatus) {
            const labels = {
              never_configured: 'Never configured',
              loaded: 'Loaded from persisted storage',
              partial: 'Partial persisted configuration',
              load_failed: 'Persisted configuration load failed',
              loading: 'Loading persisted configuration',
            };
            persistenceStatus.textContent = labels[persistence.state] || labels.loading;
            persistenceStatus.dataset.state = persistence.state || 'loading';
          }
          const tokenStatus = document.getElementById('settings-token-status');
          if (tokenStatus) tokenStatus.textContent = settings.cloudflareApiTokenConfigured && settings.tunnelTokenConfigured ? 'Credentials saved — leave token blank to reuse' : 'Credentials not configured';
        } catch (err) {
          const persistenceStatus = document.getElementById('settings-persistence-status');
          if (persistenceStatus) {
            persistenceStatus.textContent = 'Persisted configuration load failed';
            persistenceStatus.dataset.state = 'load_failed';
          }
          logEvent('WARN', 'Settings unavailable: ' + err.message);
        }
      }

      async function saveSettings(event) {
        event.preventDefault();
        const csv = (id) => document.getElementById(id)?.value.split(',').map((value) => value.trim()).filter(Boolean) || [];
        const body = {
          accountId: document.getElementById('settings-account-id')?.value || '',
          zoneName: document.getElementById('settings-zone-name')?.value || '',
          tunnelName: document.getElementById('settings-tunnel-name')?.value || '',
          publicUrl: document.getElementById('settings-public-url')?.value || '',
          originUrl: document.getElementById('settings-origin-url')?.value || '',
          allowedHostnames: csv('settings-allowed-hostnames'),
          allowedOrigins: csv('settings-allowed-origins'),
        };
        const token = document.getElementById('settings-api-token')?.value || '';
        if (token) body.apiToken = token;
        try {
          const { res, data: result } = await mutationJson('/api/cloudflare/reconcile', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
          if (!res.ok || !result.ok) throw new Error(errorMessage(result, 'Cloudflare setup failed'));
          document.getElementById('settings-api-token').value = '';
          showToast('Cloudflare tunnel configured and gateway healthy');
          loadSettings();
          loadGatewayStatus();
        } catch (err) { showToast('Settings failed: ' + err.message, true); logEvent('ERROR', 'Settings update failed: ' + err.message); }
      }

      async function syncPolicies() {
        try {
          if (!(await savePolicies(true))) return;
          showToast('Syncing policies across IDE targets...');
          logEvent('INFO', 'Synchronizing policies across IDE targets (all)');
          const { data: result } = await mutationJson('/api/policies/sync', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ targets: ['all'] }),
          });
          if (result.ok) {
            const count = result.value?.updatedFiles?.length || 0;
            showToast('Synchronized ' + count + ' policy files!');
            logEvent('SUCCESS', 'Successfully synchronized ' + count + ' IDE policy files');
          } else {
            showToast('Sync failed: ' + errorMessage(result, 'Error'), true);
            logEvent('ERROR', 'Policy sync failed: ' + errorMessage(result, 'Unknown error'));
          }
        } catch (err) {
          showToast('Sync failed: ' + err.message, true);
          logEvent('ERROR', 'Policy sync error: ' + err.message);
        }
      }

      async function connectChatGPT() {
        try {
          logEvent('INFO', 'Initiating connection to ChatGPT Web...');
          const { res, data } = await mutationJson('/api/chatgpt-web/connect', { method: 'POST' });
          if (res.status === 401) {
            showToast('Dashboard session expired; reloading...', true);
            logEvent('WARN', 'Capability expired; reloading dashboard');
            window.location.reload();
            return;
          }
          if (res.status === 412) {
            const message = errorMessage(data, 'Bridge is not ready');
            showToast('Hard Gate Blocked (412): ' + message, true);
            logEvent('WARN', 'Hard Gate Blocked (412): ' + message);
            return;
          }
          if (res.ok) {
            showToast('Connected to ChatGPT Web successfully!');
            logEvent('SUCCESS', 'Connected to ChatGPT Web successfully');
          } else {
            showToast('Connection failed: ' + errorMessage(data, 'Error'), true);
            logEvent('ERROR', 'Connection failed: ' + errorMessage(data, 'Unknown error'));
          }
          loadGatewayStatus();
        } catch (err) {
          showToast('Connect error: ' + err.message, true);
          logEvent('ERROR', 'Connect exception: ' + err.message);
        }
      }

      async function startGateway() {
        try {
          showToast('Starting ChatGPT Gateway...');
          logEvent('INFO', 'Dispatching gateway start request');
          const { res, data: result } = await mutationJson('/api/chatgpt-gateway/start', { method: 'POST' });
          if (res.status === 401) {
            showToast('Dashboard session expired; reloading...', true);
            logEvent('WARN', 'Capability expired; reloading dashboard');
            window.location.reload();
            return;
          }
          const message = errorMessage(result, 'Gateway start failed');
          showToast(result.ok ? 'Gateway started!' : 'Failed: ' + message, !result.ok);
          logEvent(result.ok ? 'SUCCESS' : 'ERROR', result.ok ? 'Gateway started' : 'Gateway start failed: ' + message);
          loadGatewayStatus();
        } catch (err) {
          showToast('Start failed: ' + err.message, true);
          logEvent('ERROR', 'Start gateway exception: ' + err.message);
        }
      }

      async function stopGateway() {
        try {
          showToast('Stopping ChatGPT Gateway...');
          logEvent('INFO', 'Dispatching gateway stop request');
          await mutationJson('/api/chatgpt-gateway/stop', { method: 'POST' });
          showToast('Gateway stopped');
          logEvent('INFO', 'Gateway stopped');
          loadGatewayStatus();
        } catch (err) {
          showToast('Stop failed: ' + err.message, true);
          logEvent('ERROR', 'Stop gateway exception: ' + err.message);
        }
      }

      async function disconnectChatGPT() {
        try {
          const { res, data: result } = await mutationJson('/api/chatgpt-web/disconnect', { method: 'POST' });
          if (!res.ok) throw new Error(errorMessage(result, 'Disconnect failed'));
          showToast('ChatGPT Web session disconnected');
          loadGatewayStatus();
        } catch (err) {
          showToast('Disconnect failed: ' + err.message, true);
          logEvent('ERROR', 'Disconnect exception: ' + err.message);
        }
      }

      // Log Terminal Rendering
      function renderLogs() {
        const body = document.getElementById('terminal-log-body');
        const countBadge = document.getElementById('logs-count-badge');
        const levelFilter = document.getElementById('logs-level-select')?.value || 'ALL';
        const textFilter = (document.getElementById('logs-filter-text')?.value || '').toLowerCase();
        const autoscroll = document.getElementById('logs-autoscroll')?.checked ?? true;

        if (!body) return;

        const filtered = currentLogs.filter(item => {
          if (levelFilter !== 'ALL' && item.level !== levelFilter) return false;
          if (textFilter && !item.msg.toLowerCase().includes(textFilter)) return false;
          return true;
        });

        if (countBadge) countBadge.textContent = currentLogs.length + ' events';

        body.innerHTML = filtered.map(item =>
          '<div class="log-line">' +
          '<span class="log-time">' + item.time + '</span>' +
          '<span class="log-level ' + item.level + '">[' + item.level + ']</span>' +
          '<span class="log-msg">' + item.msg + '</span>' +
          '</div>'
        ).join('');

        if (autoscroll) {
          body.scrollTop = body.scrollHeight;
        }
      }

      async function fetchServerLogs() {
        try {
          const res = await fetchWithTimeout('/api/logs');
          if (res.ok) {
            const data = await readJsonWithTimeout(res);
            if (Array.isArray(data.logs) && data.logs.length > 0) {
              currentLogs = data.logs;
              renderLogs();
            }
          }
        } catch {}
      }

      // Wire DOM events
      document.getElementById('sync-policies-btn')?.addEventListener('click', syncPolicies);
      document.getElementById('policies-view-sync-btn')?.addEventListener('click', syncPolicies);
      document.getElementById('policy-add-btn')?.addEventListener('click', addPolicy);
      document.getElementById('policy-save-btn')?.addEventListener('click', () => { void savePolicies(); });

      document.getElementById('connect-btn')?.addEventListener('click', connectChatGPT);
      document.getElementById('chatgpt-view-connect-btn')?.addEventListener('click', connectChatGPT);
      document.getElementById('chatgpt-view-disconnect-btn')?.addEventListener('click', disconnectChatGPT);
      document.getElementById('gateway-settings-form')?.addEventListener('submit', saveSettings);
      document.getElementById('settings-refresh-btn')?.addEventListener('click', loadSettings);

      document.getElementById('start-gateway-btn')?.addEventListener('click', startGateway);
      document.getElementById('chatgpt-view-start-btn')?.addEventListener('click', startGateway);

      document.getElementById('stop-gateway-btn')?.addEventListener('click', stopGateway);
      document.getElementById('chatgpt-view-stop-btn')?.addEventListener('click', stopGateway);

      document.getElementById('refresh-status-btn')?.addEventListener('click', () => {
        loadStatus();
        loadInventory();
        loadGatewayStatus();
        loadPolicies();
        fetchServerLogs();
        loadRuntimeDiagnostics();
      });
      document.getElementById('rag-index-refresh-btn')?.addEventListener('click', loadRagIndexJobs);
      document.getElementById('canonical-status-refresh-btn')?.addEventListener('click', loadCanonicalStatus);
      document.getElementById('structural-status-refresh-btn')?.addEventListener('click', loadStructuralStatus);
      document.getElementById('canonical-lifecycle-refresh-btn')?.addEventListener('click', loadCanonicalLifecycle);
      document.getElementById('refresh-servers-btn')?.addEventListener('click', loadInventory);
      document.getElementById('servers-view-refresh-btn')?.addEventListener('click', loadInventory);
      document.getElementById('refresh-skills-btn')?.addEventListener('click', loadInventory);
      document.getElementById('skills-view-refresh-btn')?.addEventListener('click', loadInventory);
      document.getElementById('chatgpt-view-refresh-btn')?.addEventListener('click', loadGatewayStatus);
      document.getElementById('projects-refresh-btn')?.addEventListener('click', loadWorkspaces);
      document.getElementById('approvals-refresh-btn')?.addEventListener('click', loadApprovals);
      document.getElementById('approval-workspace-select')?.addEventListener('change', (e) => {
        approvalsWorkspaceId = e.target.value;
        loadApprovals();
      });
      document.getElementById('cleanup-evaluations-refresh-btn')?.addEventListener('click', loadCleanupEvaluations);
      document.getElementById('runtime-diagnostics-refresh-btn')?.addEventListener('click', loadRuntimeDiagnostics);

      // Search Inputs
      document.getElementById('server-search-input')?.addEventListener('input', (e) => {
        renderServerTables(e.target.value);
      });
      document.getElementById('skill-search-input')?.addEventListener('input', (e) => {
        renderSkillTables(e.target.value);
      });

      // Log controls
      document.getElementById('logs-clear-btn')?.addEventListener('click', () => {
        currentLogs = [];
        renderLogs();
      });
      document.getElementById('logs-copy-btn')?.addEventListener('click', () => {
        const text = currentLogs.map(l => '[' + l.time + '] [' + l.level + '] ' + l.msg).join('\\n');
        navigator.clipboard.writeText(text).then(() => showToast('Logs copied to clipboard!'));
      });
      document.getElementById('logs-level-select')?.addEventListener('change', renderLogs);
      document.getElementById('logs-filter-text')?.addEventListener('input', renderLogs);

      window.addEventListener('pagehide', () => {
        closeWorkspaceRuntimeStream();
        for (const workspaceId of [...workspaceRuntimeRefreshControllers.keys()]) {
          clearWorkspaceRuntimeState(workspaceId);
        }
      });

      // Initial boot
      logEvent('INFO', 'Bootstrapping Obsidian Telemetry SPA runtime');
      loadStatus();
      loadRagIndexJobs();
      loadCanonicalStatus();
      loadStructuralStatus();
      loadCanonicalLifecycle();
      loadWorkspaces();
      loadCleanupEvaluations();
      loadInventory();
      loadPolicies();
      loadGatewayStatus();
      loadSettings();
      fetchServerLogs();
      loadRuntimeDiagnostics();

      setInterval(loadStatus, 5000);
      setInterval(loadRagIndexJobs, 5000);
      setInterval(loadCanonicalStatus, 15000);
      setInterval(loadStructuralStatus, 15000);
      setInterval(loadGatewayStatus, 5000);
      setInterval(loadRuntimeDiagnostics, 5000);
      setInterval(fetchServerLogs, 6000);
    })();
  `;
}

