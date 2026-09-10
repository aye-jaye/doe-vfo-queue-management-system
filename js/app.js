/**
 * app.js
 * ------
 * UI controller + dropdowns.
 * Depends on: data.js, psgc_data.js, queue.js, signature.js
 */

// ─── BOOTSTRAP ───────────────────────────────────────────────────────────────

// Global establishments list loaded from DB
let establishments = [];

// ─── AUTH ─────────────────────────────────────────────────────────────────────

let currentUser = null;

async function initCurrentUser() {
  try {
    const res = await fetch('/api/me');
    if (!res.ok) { window.location.href = '/login'; return; }
    currentUser = await res.json();
    const el = document.getElementById('top-username');
    if (el) el.textContent = currentUser.username;
  } catch (e) {
    window.location.href = '/login';
  }
}

async function doLogout() {
  staffUnlocked = false;
  trackerUnlocked = false;
  sessionStorage.removeItem('doe-staff-unlocked');
  sessionStorage.removeItem('doe-tracker-unlocked');
  await fetch('/api/logout', { method: 'POST' });
  window.location.href = '/login';
}

document.addEventListener('DOMContentLoaded', async function () {
  await initCurrentUser();     // check session, redirect to /login if not logged in
  const cfgRes = await fetch('/api/config');
  const cfg    = await cfgRes.json();
  window._STAFF_PIN = cfg.staff_pin;
  window._TRACKER_PIN = cfg.tracker_pin;
  await loadState();           // fetch from server (localStorage not used)
  renderQueue();   
  renderServing();  
  renderStaff();

  // Restore last active tab + staff unlock (survives F5)
  const savedTab      = sessionStorage.getItem('doe-active-tab') || 'queue';
  const savedUnlocked = sessionStorage.getItem('doe-staff-unlocked') === '1';
  const savedTrackerUnlocked = sessionStorage.getItem('doe-tracker-unlocked') === '1';
  if (savedUnlocked) staffUnlocked = true;
  if (savedTrackerUnlocked) trackerUnlocked = true;
  _restoreTab(savedTab);

  // Initialize CSM language defaults immediately
  //initCSM();
// Wire up processor tracker Excel export button
  document.getElementById('tr-export-processor-btn')?.addEventListener('click', exportProcessorTrackerToExcel);

  // Keep all devices in sync via polling every 5 s
  startPolling(5000);
});

/**
 * Called by syncFromServer() after every poll.
 * Re-renders whichever tab is visible so the UI stays live on all devices.
 */
function onServerSync() {
  const activeTab = sessionStorage.getItem('doe-active-tab') || 'queue';
  if (activeTab === 'queue' && !isQueueDropdownActive()) renderQueue();
  if (activeTab === 'serving') renderServing();
  if (activeTab === 'staff')   renderStaff();
}

function isQueueDropdownActive() {
  return !!document.querySelector('#queue-tbody .cs-wrap.open');
}



// Close dropdowns when clicking outside
document.addEventListener('click', function (e) {
  document.querySelectorAll('.cs-wrap.open').forEach(wrap => {
    if (!wrap.contains(e.target)) csClose(wrap.id);
  });
});

// ─── CUSTOM SEARCHABLE SELECT ─────────────────────────────────────────────────
function renderProcessorDropdown(q) {
  const wrapId = `cs-proc-${q.id}`;
  const current = q.staff_initials || ' unassigned ';
  const items = [{ initials: '', label: ' unassigned ' },
                 ...staff.map(s => ({ initials: s.initials, label: s.initials }))];
  return `
    <div class="cs-wrap" id="${wrapId}" style="min-width:130px;font-size:12px">
      <div class="cs-selected" onclick="csToggle('${wrapId}')">${escHtml(current)}</div>
      <div class="cs-dropdown">
        <div class="cs-search-wrap">
          <input type="text" class="cs-search" placeholder="Search processor..."
            oninput="csFilter('${wrapId}')" onclick="event.stopPropagation()">
        </div>
        <div class="cs-list">
          ${items.map(it => `
            <div class="cs-item" onclick="csSelect('${wrapId}', ${q.id}, '${it.initials}')">
              ${escHtml(it.label)}
            </div>`).join('')}
        </div>
      </div>
    </div>`;
}

function csToggle(wrapId) {
  const wrap = document.getElementById(wrapId);
  if (!wrap) return;
  const wasOpen = wrap.classList.contains('open');
  document.querySelectorAll('.cs-wrap.open').forEach(w => csClose(w.id));
  if (!wasOpen) {
    wrap.classList.add('open');
    const input = wrap.querySelector('.cs-search');
    input.value = '';
    csFilterList(wrap, '');
    setTimeout(() => input.focus({ preventScroll: true }), 0);
  }
}

function csClose(wrapId) {
  const wrap = document.getElementById(wrapId);
  if (wrap) wrap.classList.remove('open');
}

function csFilter(wrapId) {
  const wrap = document.getElementById(wrapId);
  csFilterList(wrap, wrap.querySelector('.cs-search').value);
}

function csFilterList(wrap, query) {
  const q = query.trim().toLowerCase();
  let anyVisible = false;
  wrap.querySelectorAll('.cs-item').forEach(item => {
    const match = item.textContent.toLowerCase().includes(q);
    item.style.display = match ? '' : 'none';
    if (match) anyVisible = true;
  });
  let empty = wrap.querySelector('.cs-empty');
  if (!anyVisible && !empty) {
    empty = document.createElement('div');
    empty.className = 'cs-empty';
    empty.textContent = 'No matches';
    wrap.querySelector('.cs-list').appendChild(empty);
  } else if (anyVisible && empty) {
    empty.remove();
  }
}

async function csSelect(wrapId, ticketId, initials) {
  csClose(wrapId);
  await assignProcessor(ticketId, initials);
}

// ─── CASCADING ADDRESS DROPDOWNS ─────────────────────────────────────────────


// ─── TAB NAVIGATION ──────────────────────────────────────────────────────────

/** Switch tabs without triggering PIN prompt — used on page restore. */
function _restoreTab(tab) {
  const tabs = ['queue', 'serving', 'staff', 'tracker'];
  tabs.forEach(t => {
    const view = document.getElementById('view-' + t);
    const btn  = document.getElementById('tab-' + t);
    if (view) view.classList.toggle('hidden', t !== tab);
    if (btn)  btn.classList.toggle('active', t === tab);
  });
  if (tab === 'queue')    renderQueue();
  if (tab === 'serving')  renderServing();
  if (tab === 'staff')    renderStaff();
  if (tab === 'tracker')  initTracker();
} 

function showTab(tab) {
  if (tab === 'staff' && window._STAFF_PIN) {
    if (!staffUnlocked) { openPinModal(); return; }
  }
  sessionStorage.setItem('doe-active-tab', tab);
  _restoreTab(tab);
}

// ─── PIN ─────────────────────────────────────────────────────────────────────

let staffUnlocked   = false;
let trackerUnlocked = false;
let _pendingPinTab   = 'staff';

const PIN_LABELS = {
  staff:   { title: 'Staff Access',   subtitle: 'Enter the staff PIN to continue.' },
  tracker: { title: 'Tracker Access', subtitle: 'Enter the tracker PIN to continue.' },
};

function showTab(tab) {
  if (tab === 'staff' && window._STAFF_PIN && !staffUnlocked) {
    openPinModal('staff');
    return;
  }
  if (tab === 'tracker' && window._TRACKER_PIN && !trackerUnlocked) {
    openPinModal('tracker');
    return;
  }
  sessionStorage.setItem('doe-active-tab', tab);
  _restoreTab(tab);
}

function openPinModal(targetTab) {
  _pendingPinTab = targetTab || 'staff';
  const labels = PIN_LABELS[_pendingPinTab] || PIN_LABELS.staff;
  document.getElementById('pin-modal-title').textContent    = labels.title;
  document.getElementById('pin-modal-subtitle').textContent = labels.subtitle;
  document.getElementById('pin-input').value = '';
  document.getElementById('pin-error').style.display = 'none';
  document.getElementById('pin-modal').classList.remove('hidden');
  setTimeout(() => document.getElementById('pin-input').focus(), 50);
}

function closePinModal() {
  document.getElementById('pin-modal').classList.add('hidden');
}

function checkPin() {
  const entered = document.getElementById('pin-input').value;
  const expected = _pendingPinTab === 'tracker' ? window._TRACKER_PIN : window._STAFF_PIN;

  if (entered === String(expected || '')) {
    if (_pendingPinTab === 'tracker') {
      trackerUnlocked = true;
      sessionStorage.setItem('doe-tracker-unlocked', '1');
    } else {
      staffUnlocked = true;
      sessionStorage.setItem('doe-staff-unlocked', '1');
    }
    closePinModal();
    showTab(_pendingPinTab);
  } else {
    document.getElementById('pin-error').style.display = 'block';
    document.getElementById('pin-input').value = '';
    document.getElementById('pin-input').focus();
  }
}

// ─── FORM ────────────────────────────────────────────────────────────────────


// ─── TICKET MODAL ────────────────────────────────────────────────────────────

function showTicketModal(entry) {
  document.getElementById('modal-ticket').textContent  = entry.ticket;
  document.getElementById('modal-name').textContent    = entry.name || 'Client';
  document.getElementById('modal-service').textContent = entry.service;
  document.getElementById('modal-window').textContent  = entry.staff
    ? 'Assigned to: ' + entry.staff.initials
    : 'Please wait, all windows are currently busy';
  document.getElementById('ticket-modal').classList.remove('hidden');
}

function closeModal() {
  document.getElementById('ticket-modal').classList.add('hidden');
}

// ─── QUEUE VIEW ──────────────────────────────────────────────────────────────

function renderQueue() {
  updateStats();
  populateProcessorFilter();   // keep dropdown in sync

  const sortVal = (document.getElementById('q-sort') || {}).value || 'newest';
  const procVal     = ((document.getElementById('q-processor') || {}).value || '').toUpperCase();
  const decisionVal = (document.getElementById('q-decision') || {}).value || '';
  const searchVal    = ((document.getElementById('q-search') || {}).value || '').trim().toLowerCase();

  let rows = [...queue];

  if (sortVal === 'newest') rows.reverse();

  if (procVal) {
    rows = rows.filter(q => (q.staff_initials || '').toUpperCase() === procVal);
  }

  if (searchVal) {
    rows = rows.filter(q => {
      const haystack = [
        q.id,
        q.visitor,
        q.bus_name,
        q.owner,
        q.addr_txt,
        q.service_description,
        q.staff_initials,
      ].map(v => String(v ?? '').toLowerCase()).join(' ');
      return haystack.includes(searchVal);
    });
  }

  if (decisionVal === 'pending') {
    rows = rows.filter(q => q.accepted === null || q.accepted === undefined);
  } else if (decisionVal === 'accepted') {
    rows = rows.filter(q => q.accepted == 1);
  } else if (decisionVal === 'rejected') {
    rows = rows.filter(q => q.accepted == 0);
  }

  const tbody = document.getElementById('queue-tbody');
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="9" class="empty-row">No requests match the current filter.</td></tr>';
    return;
  }

  tbody.innerHTML = rows.map((q, i) => {
    const origIndex = queue.indexOf(q);   // keep actions pointing to real index
    return `
    <tr>
      <td><a class="ticket-num" href="/evaluate?id=${q.id}" style="text-decoration:none">${q.id}</a></td>
      <td>${escHtml(q.visitor || '—')}</td>
      <td style="font-size:11px;color:var(--muted)">${escHtml(q.bus_name || '—')}</td>
      <td style="font-size:11px">${escHtml(q.owner || '—')}</td>
      <td style="font-size:11px;color:var(--muted)">${escHtml(q.addr_txt || '—')}</td>
      <td>${escHtml(q.service_description || '—')}</td>
      <td>
        ${((currentUser && currentUser.is_superuser) || staffUnlocked) ? renderProcessorDropdown(q) : escHtml(q.staff_initials || '—')}
      </td>
      <td><span class="badge badge-${q.accepted != null ? 'done' : q.status}" style="${q.accepted==1 ? 'background:var(--success-bg);color:var(--success)' : q.accepted==0 ? 'background:var(--danger-bg);color:var(--danger)' : ''}">
        ${q.accepted == 1 ? 'Accepted' : q.accepted == 0 ? 'Rejected' : statusLabel(q.status)}
      </span></td>
      <td>
        ${actionButton(q.status, origIndex, q.id, q.staff_initials)}
        ${(() => {
          const canModify = staffUnlocked ||
            (currentUser && currentUser.is_superuser) ||
            (currentUser && currentUser.username.toLowerCase() === (q.staff_initials || '').toLowerCase());
          return canModify
            ? `<button onclick="location.href='evaluate.html?id=${q.id}'"
                title="${q.notes ? 'Has remarks — ' + escHtml(q.notes) : 'Review and evaluate this application'}"
                style="margin-left:4px;padding:5px 13px;font-size:11.5px;font-weight:700;
                       border-radius:6px;border:1.5px solid var(--accent);
                       background:var(--surface);color:var(--accent);position:relative;
                       cursor:pointer;letter-spacing:0.01em;transition:filter 0.15s;"
                onmouseover="this.style.filter='brightness(0.94)'"
                onmouseout="this.style.filter='none'">
                Evaluate${q.notes ? ' <span style="display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--gold-500);margin-left:3px"></span>' : ''}
              </button>`
            : `<button disabled
                title="No permission to evaluate this application"
                style="margin-left:4px;padding:5px 13px;font-size:11.5px;font-weight:700;
                       border-radius:6px;border:1.5px solid var(--border);background:var(--border-soft);
                       color:var(--muted);cursor:not-allowed;letter-spacing:0.01em;">
                Evaluate
              </button>`;
        })()}
      </td>
    </tr>`;
  }).join('');
}

function populateProcessorFilter() {
  const sel = document.getElementById('q-processor');
  if (!sel) return;
  const current = sel.value;

  // Collect unique processor initials from today's queue
  const seen = new Set();
  queue.forEach(q => { if (q.staff_initials) seen.add(q.staff_initials); });

  sel.innerHTML = '<option value="">All</option>';
  [...seen].sort().forEach(initials => {
    const opt = document.createElement('option');
    opt.value = initials.toLowerCase();
    opt.textContent = initials;
    if (initials.toLowerCase() === current) opt.selected = true;
    sel.appendChild(opt);
  });
}

function statusLabel(s) {
  if (s === 'waiting'){
    return 'Waiting';
  }
  else if (s === 'serving'){
    return 'Serving';
  }
  else if (s === 'done'){
    return 'Done';
  }
  else if (s === 'not_queued'){
    return 'Not Queued';  
  }
  else {
    return '-';
  }

}

function actionButton(status, index, id, staffInitials) {
  const entry = queue.find(q => q.id === id);
  if (entry && entry.accepted != null) return '';
  
  if (status === 'serving') {
    const entry = queue.find(q => q.id === id);
    if (entry && entry.accepted != null) return '';

    const canAct = currentUser && (
      currentUser.is_superuser ||
      staffUnlocked ||
      currentUser.username.toLowerCase() === (staffInitials || '').toLowerCase()
    );
    if (canAct) {
      return `<button onclick="doneAction(${id})"
        style="padding:5px 13px;font-size:11.5px;font-weight:700;border-radius:6px;
               border:1.5px solid var(--success-border);background:var(--success-bg);color:var(--success);
               cursor:pointer;letter-spacing:0.01em;transition:filter 0.15s;"
        onmouseover="this.style.filter='brightness(0.94)'"
        onmouseout="this.style.filter='none'">
        Complete
      </button>`;
    } else {
      return `<button disabled
        style="padding:5px 13px;font-size:11.5px;font-weight:700;border-radius:6px;
               border:1.5px solid var(--border);background:var(--border-soft);color:var(--muted);
               cursor:not-allowed;letter-spacing:0.01em;"
        title="Only ${escHtml(staffInitials || 'assigned processor')} can complete this">
        Complete
      </button>`;
    }
  }
  if (status === 'waiting') {
    return `<button onclick="serveAction(${index})"
      style="padding:5px 13px;font-size:11.5px;font-weight:700;border-radius:6px;
             border:1.5px solid var(--accent);background:var(--navy-100);color:var(--accent);
             cursor:pointer;letter-spacing:0.01em;transition:filter 0.15s;"
      onmouseover="this.style.filter='brightness(0.94)'"
      onmouseout="this.style.filter='none'">
      Serve
    </button>`;
  }
  return '';
}

function updateStats() {
  const s = getStats();
  document.getElementById('stat-pending').textContent = s.waiting;
  document.getElementById('stat-serving').textContent = s.serving;
  document.getElementById('stat-done').textContent    = s.done;
}

//async function serveAction(index) { await serveByIndex(index); renderQueue(); renderServing(); }
async function serveAction(index) {
    const res = await fetch(`/api/queue/${queue[index].id}/serve`, { method: 'PUT' });
    if (!res.ok) {
        const err = await res.json();
        alert(err.error || 'Cannot serve at this time.');
        return;
    }
    await syncFromServer();
    renderQueue();
    renderServing();
}

// After
let _doneTargetId  = null;
let _doneDecision  = null;  // 1 = accepted, 0 = rejected

function doneAction(id) {
  _doneTargetId = id;
  _doneDecision = null;

  // Populate ticket number in modal
  const entry = queue.find(q => q.id === id);
  document.getElementById('done-modal-ticket').textContent = entry ? entry.id : id;

  // Reset modal state
  document.getElementById('done-remarks').value = entry ? (entry.notes || '') : '';
  const indicatorEl = document.getElementById('done-decision-indicator');
  indicatorEl.style.display = 'none';
  indicatorEl.className = 'decision-indicator';
  document.getElementById('done-btn-accept').classList.remove('is-selected');
  document.getElementById('done-btn-reject').classList.remove('is-selected');

  document.getElementById('done-modal').classList.remove('hidden');
}

function doneSetDecision(val) {
  _doneDecision = val;
  const indicator  = document.getElementById('done-decision-indicator');
  const acceptBtn  = document.getElementById('done-btn-accept');
  const rejectBtn  = document.getElementById('done-btn-reject');

  if (val === 1) {
    indicator.textContent = '✓ Marked as ACCEPTED';
    indicator.className   = 'decision-indicator accepted';
    acceptBtn.classList.add('is-selected');
    rejectBtn.classList.remove('is-selected');
  } else {
    indicator.textContent = '✗ Marked as REJECTED';
    indicator.className   = 'decision-indicator rejected';
    rejectBtn.classList.add('is-selected');
    acceptBtn.classList.remove('is-selected');
  }
  indicator.style.display = 'block';
}


function closeDoneModal() {
  document.getElementById('done-modal').classList.add('hidden');
  _doneTargetId = null;
  _doneDecision = null;
  const confirmBtn = document.querySelector('#done-modal .btn-primary');
  if (confirmBtn) {
    confirmBtn.disabled = false;
    confirmBtn.innerHTML = 'Confirm &amp; Complete';
  }
}

async function submitDone() {
  if (_doneTargetId === null) return;
  if (_doneDecision === null) {
    showToast('Please select Accept or Reject before confirming.', 'error');
    return;
  }

  const confirmBtn = document.querySelector('#done-modal .btn-primary');
  if (confirmBtn) {
    confirmBtn.disabled = true;
    confirmBtn.innerHTML = '<span style="display:inline-flex;align-items:center;gap:6px"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="animation:spin 0.8s linear infinite"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>Submitting…</span>';
  }

  const targetId     = _doneTargetId;
  const decision     = _doneDecision;
  const finalRemarks = document.getElementById('done-remarks').value.trim();

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000); // 8s timeout
    const res = await fetch(`/api/queue/${targetId}/done`, {
      method:  'PUT',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ accepted: decision, remarks: finalRemarks }),
      signal:  controller.signal,
    });
    clearTimeout(timeout);

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      showToast(err.error || 'Could not complete transaction.', 'error');
      closeDoneModal();
      return;
    }

    const entry = queue.find(q => q.id === targetId);
    if (entry && finalRemarks) entry.notes = finalRemarks;

    closeDoneModal();
    showToast(decision === 1 ? 'Application accepted.' : 'Application rejected.', decision === 1 ? 'success' : 'error');
    await syncFromServer();
    renderQueue(); renderServing(); renderStaff();

  } catch (networkErr) {
    if (networkErr.name === 'AbortError') {
      showToast('Request timed out — check your connection and try again.', 'error');
    } else {
      showToast('Network error — check your connection and try again.', 'error');
    }
    closeDoneModal();
  }
}

async function assignProcessor(ticketId, initials) {
  const res = await fetch(`/api/queue/${ticketId}/assign`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ initials }),
  });

  if (!res.ok) {
    alert('Failed to update processor.');
    await syncFromServer();
    renderQueue();
    return;
  }
// Update locally so it doesn't flicker on next sync
  const entry = queue.find(q => q.id === ticketId);
  if (entry) entry.staff_initials = initials;
  renderQueue();
}

// ─── NOW SERVING ─────────────────────────────────────────────────────────────

function renderServing() {
  const serving = queue.filter(q => q.status === 'serving');
  const noMsg   = document.getElementById('no-serving-msg');
  const display = document.getElementById('serving-display');
  if (!serving.length) { noMsg.classList.remove('hidden'); display.classList.add('hidden'); return; }
  noMsg.classList.add('hidden'); display.classList.remove('hidden');

  const latest = serving[serving.length - 1];
  document.getElementById('now-ticket').textContent  = latest.id;
  document.getElementById('now-name').textContent    = latest.visitor || 'Client';
  document.getElementById('now-service').textContent = latest.service_description || '';

  // "Last assigned" = whoever the round-robin most recently handed a ticket to —
  // the highest-id ticket with a staff assigned, in ANY status (waiting/serving/done).
  // Deliberately independent of `latest` above, which only reflects the
  // currently-serving hero ticket.
  const assigned = queue.filter(q => q.staff_initials);
  const lastAssignedTicket = assigned.length
    ? assigned.reduce((max, q) => (q.id > max.id ? q : max), assigned[0])
    : null;
  const lastAssignedInitials = lastAssignedTicket
    ? lastAssignedTicket.staff_initials.toUpperCase()
    : null;

  document.getElementById('window-grid').innerHTML = staff.filter(s => !s.absent).map(s => {
    const cur = serving.find(q => (q.staff_initials || '').toUpperCase() === s.initials.toUpperCase());
    const isLastAssigned = lastAssignedInitials && s.initials.toUpperCase() === lastAssignedInitials;
    const cardClass = [cur ? 'serving-active' : '', isLastAssigned ? 'serving-latest' : '']
      .filter(Boolean).join(' ');
    return `<div class="window-card ${cardClass}">
      ${isLastAssigned ? '<div class="w-now-tag">Last Assigned</div>' : ''}
      <div class="w-agent">${escHtml(s.initials.toUpperCase())}</div>
      ${cur
        ? `<div class="w-ticket">${cur.id}</div><div class="w-client">${escHtml(cur.visitor || 'Client')}</div>`
        : `<div class="w-client" style="margin-top:4px">Available</div>`}
    </div>`;
  }).join('');
}

// ─── STAFF ───────────────────────────────────────────────────────────────────

function renderStaff() {
  const avail = getAvailableStaff();
  document.getElementById('staff-avail-count').textContent =
    avail.length + ' of ' + staff.length + ' available';
  document.getElementById('staff-list').innerHTML = staff.map(s => {
    const cur = queue.find(q => q.status === 'serving' && q.staff && q.staff.id === s.id);
    return `<div class="staff-row ${s.absent ? 'absent' : ''}">
      <div class="staff-avatar">${escHtml(s.initials)}</div>
      <div class="staff-info">
        <div class="name">${escHtml(s.initials)} ${s.absent ? '<span class="absent-badge">Absent</span>' : ''}</div>
        <div class="role">${s.absent ? 'Absent' : 'On Duty'}</div>
      </div>
      <div class="staff-ticket-count">
        <div class="count-num">${s.served}</div>
        <div>served today</div>
        ${cur ? `<span class="window-tag">Serving ${cur.id}</span>` : ''}
      </div>
      <div class="staff-actions">
        <button class="btn-sm ${s.absent ? 'btn-success' : 'btn-danger'}" onclick="toggleAbsent(${s.id})">
          ${s.absent ? '✓ Mark Present' : '✗ Mark Absent'}
        </button>
      </div>
    </div>`;
  }).join('');
}

async function toggleAbsent(staffId) {
  await toggleStaffAbsent(staffId);
  renderStaff(); renderQueue(); renderServing();
}

// ─── EXCEL EXPORT ────────────────────────────────────────────────────────────

// CSM responses accumulate here each time csmSubmit() is called

  // ── Sheet 3: CSM Feedback ───────────────────────────────────────────────────

  // ── Download ────────────────────────────────────────────────────────────────
  

// ─── FEEDBACK / CSM ──────────────────────────────────────────────────────────


// ─── NOTES MODAL ─────────────────────────────────────────────────────────────

let notesTargetIndex = -1;

function openNotesModal(index) {
  notesTargetIndex = index;
  const entry = queue[index];
  if (!entry) return;
  document.getElementById('notes-modal-ticket').textContent = entry.ticket;
  document.getElementById('notes-textarea').value = entry.notes || '';
  document.getElementById('notes-modal').classList.remove('hidden');
  setTimeout(() => document.getElementById('notes-textarea').focus(), 50);
}

function closeNotesModal() {
  document.getElementById('notes-modal').classList.add('hidden');
  notesTargetIndex = -1;
}

async function saveNotes() {
  if (notesTargetIndex < 0) return;
  const entry = queue[notesTargetIndex];
  if (!entry) return;
  const raw = document.getElementById('notes-textarea').value.trim();
  if (!raw) { closeNotesModal(); return; }
  const notes = raw;

  try {
    await fetch(`/api/queue/${entry.id}/notes`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes })
    });
    entry.notes = notes;
  } catch(e) { console.warn('Could not save notes', e); }
  closeNotesModal();
  renderQueue();
}

// ─── FILTERS ──────────────────────────────────────────────────────────────
function clearQueueFilters() {
  const s = document.getElementById('q-sort');
  const p = document.getElementById('q-processor');
  const d = document.getElementById('q-decision');
  const sr = document.getElementById('q-search');
  if (s) s.value = 'newest';
  if (p) p.value = '';
  if (d) d.value = '';
  if (sr) sr.value = '';
  renderQueue();
}

// ─── TRACKER ─────────────────────────────────────────────────────────────────

let trCurrentTab = 'estab';
let trEstabData  = [];
let trServiceData = [];
let trProcessorData = [];
let trProcessorChart = null;
let trProcessorChartType = 'bar';

function isDarkMode() {
  return document.documentElement.getAttribute('data-theme') === 'dark';
}

function getThemeColor(varName, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
  return v || fallback;
}

function initTracker() {
  // Set default dates to today if not set
  const today = new Date().toISOString().slice(0, 10);
  const fromEl = document.getElementById('tr-from');
  const toEl   = document.getElementById('tr-to');
  if (!fromEl.value) fromEl.value = today;
  if (!toEl.value)   toEl.value   = today;
  loadTracker();
}

async function loadTracker() {
  const from     = document.getElementById('tr-from').value;
  const to       = document.getElementById('tr-to').value;
  const decision = (document.getElementById('tr-decision') || {}).value || '';
  if (!from || !to) return;

  try {
    const [summaryRes, estabRes, serviceRes, procRes] = await Promise.all([
    fetch(`/api/tracker/summary?from=${from}&to=${to}&decision=${decision}`),
    fetch(`/api/tracker/establishments?from=${from}&to=${to}&decision=${decision}`),
    fetch(`/api/tracker/services?from=${from}&to=${to}&decision=${decision}`),
    fetch(`/api/tracker/processors?from=${from}&to=${to}&decision=${decision}`),
  ]);

  const summary   = await summaryRes.json();
  trEstabData     = await estabRes.json();
  trServiceData   = await serviceRes.json();
  const procData  = await procRes.json();
  trProcessorData = procData;  

  renderTrackerSummary(summary);
  renderEstabTracker();
  renderServiceTracker();
  renderProcessorTracker(procData);
  } catch(e) {
    console.error('Tracker load failed', e);
  }
}

function renderTrackerSummary(s) {
  document.getElementById('tr-total').textContent      = s.total_transactions || 0;
  document.getElementById('tr-estabs').textContent     = s.unique_establishments || 0;
  document.getElementById('tr-done').textContent       = s.completed || 0;
  document.getElementById('tr-processors').textContent = s.processors_active || 0;
}

function trShowTab(tab) {
  trCurrentTab = tab;
  const tabs = ['estab', 'service', 'processor'];
  tabs.forEach(t => {
    const btn  = document.getElementById('tr-tab-' + t);
    const view = document.getElementById('tr-view-' + t);
    const active = t === tab;
    if (btn) {
      btn.style.borderBottomColor = active ? 'var(--navy-800)' : 'transparent';
      btn.style.color = active ? 'var(--navy-800)' : 'var(--muted)';
      btn.style.fontWeight = active ? '700' : '400';
    }
    if (view) view.style.display = active ? '' : 'none';
  });
}

function renderEstabTracker() {
  const container = document.getElementById('tr-estab-list');
  if (!trEstabData.length) {
    container.innerHTML = '<div class="empty-row" style="text-align:center;padding:24px;color:var(--muted)">No transactions found for this date range.</div>';
    return;
  }
  container.innerHTML = trEstabData.map((estab, i) => `
    <div style="border:1px solid var(--border);border-radius:10px;margin-bottom:14px;overflow:hidden;box-shadow:var(--shadow-sm)">
      <!-- Establishment header -->
      <div style="background:var(--navy-100);padding:10px 16px;display:flex;align-items:center;gap:12px;flex-wrap:wrap">
        <span style="background:var(--navy-800);color:#fff;border-radius:6px;padding:2px 8px;font-size:11px;font-weight:700">#${i + 1}</span>
        <span style="font-weight:700;font-size:14px;color:var(--ink)">${escHtml(estab.estab_name)}</span>
        ${estab.dealer ? `<span style="font-size:11px;color:var(--muted)">— ${escHtml(estab.dealer)}</span>` : ''}
        <span style="margin-left:auto;background:var(--gold-100);border-radius:10px;padding:2px 10px;font-size:11px;color:var(--gold-700);font-weight:600">${estab.visits.length} transaction${estab.visits.length !== 1 ? 's' : ''}</span>
      </div>
      <!-- Transactions table -->
      <div style="overflow-x:auto">
        <table style="width:100%;border-collapse:collapse;font-size:12px">
          <thead>
            <tr style="background:var(--navy-050);border-bottom:1px solid var(--border)">
              <th style="padding:7px 12px;text-align:left;color:var(--ink-soft);font-weight:600">Ticket</th>
              <th style="padding:7px 12px;text-align:left;color:var(--ink-soft);font-weight:600">Client</th>
              <th style="padding:7px 12px;text-align:left;color:var(--ink-soft);font-weight:600">Address</th>
              <th style="padding:7px 12px;text-align:left;color:var(--ink-soft);font-weight:600">Service Availed</th>
              <th style="padding:7px 12px;text-align:left;color:var(--ink-soft);font-weight:600">Processor</th>
              <th style="padding:7px 12px;text-align:left;color:var(--ink-soft);font-weight:600">Status</th>
              <th style="padding:7px 12px;text-align:left;color:var(--ink-soft);font-weight:600">Date / Time</th>
              <th style="padding:7px 12px;text-align:left;color:var(--ink-soft);font-weight:600">Notes</th>
              <th style="padding:7px 12px;text-align:left;color:var(--ink-soft);font-weight:600">SN Number</th>
            </tr>
          </thead>
          <tbody>
            ${estab.visits.map(v => `
              <tr style="border-bottom:1px solid var(--border-soft)">
                <td style="padding:7px 12px"><span class="ticket-num" style="font-size:12px">${escHtml(v.ticket)}</span></td>
                <td style="padding:7px 12px;color:var(--ink)">${escHtml(v.client_name || '—')}</td>
                <td style="padding:7px 12px;color:var(--muted);font-size:11px">${escHtml(v.address || '—')}</td>
                <td style="padding:7px 12px;color:var(--ink-soft);max-width:220px">${escHtml(v.service || '—')}</td>
                <td style="padding:7px 12px"><span style="background:var(--navy-100);color:var(--accent);border-radius:4px;padding:2px 7px;font-weight:600">${escHtml(v.processor)}</span></td>
                <td style="padding:7px 12px">
                  ${v.accepted == 1
                    ? `<span style="background:var(--success-bg);color:var(--success);border-radius:5px;padding:2px 8px;font-size:11px;font-weight:700">Accepted</span>`
                    : v.accepted == 0 && v.accepted !== null && v.accepted !== undefined && v.accepted !== ''
                    ? `<span style="background:var(--danger-bg);color:var(--danger);border-radius:5px;padding:2px 8px;font-size:11px;font-weight:700">Rejected</span>`
                    : `<span style="background:var(--navy-050);color:var(--muted);border-radius:5px;padding:2px 8px;font-size:11px;font-weight:700">Pending</span>`}
                </td>
                <td style="padding:7px 12px;color:var(--muted)">${escHtml(v.date)} ${escHtml(v.time || '')}</td>
                <td style="padding:7px 12px;color:var(--ink-soft);font-style:italic;max-width:180px">${v.notes ? escHtml(v.notes) : '<span style="color:var(--border)">—</span>'}</td>
                <td style="padding:7px 12px">
                  ${v.doc_sn_id
                    ? `<a href="https://192.168.5.13/tracker/sn/${v.doc_sn_id}/"
                          target="_blank"
                          style="font-size:12px;font-weight:700;color:var(--accent);text-decoration:none;
                                display:inline-flex;align-items:center;gap:4px;
                                border:1.5px solid var(--border);border-radius:6px;padding:2px 8px;
                                background:var(--navy-050);transition:filter 0.15s;"
                          onmouseover="this.style.filter='brightness(0.92)'"
                          onmouseout="this.style.filter='none'"
                          title="Search SN ${escHtml(String(v.doc_sn_id))} in tracker">
                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
                        ${escHtml(String(v.doc_sn_id))}
                      </a>`
                    : `<span style="color:var(--border)">—</span>`}
                </td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>
    </div>`).join('');
}

function renderServiceTracker() {
  const tbody = document.getElementById('tr-service-tbody');
  if (!trServiceData.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-row">No services found.</td></tr>';
    return;
  }
  tbody.innerHTML = trServiceData.map(s => `
    <tr>
      <td style="font-size:12px;color:var(--ink)">${escHtml(s.service || '—')}</td>
      <td style="text-align:center;font-weight:700;color:var(--accent)">${s.total}</td>
      <td style="text-align:center"><span class="badge badge-done">${s.done || 0}</span></td>
      <td style="text-align:center"><span class="badge badge-serving">${s.serving || 0}</span></td>
      <td style="text-align:center"><span class="badge badge-waiting">${s.waiting || 0}</span></td>
      <td style="font-size:11px;color:var(--muted);max-width:200px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"
          title="${escHtml(s.establishments || '')}">${escHtml(s.establishments || '—')}</td>
    </tr>`).join('');
}

function renderProcessorChart(data) {
  const canvas = document.getElementById('tr-processor-chart');
  if (!canvas) return;

  const inkColor     = getThemeColor('--ink', '#16213E');
  const mutedColor   = getThemeColor('--muted', '#8288A3');
  const gridColor    = getThemeColor('--border', '#E2E6F0');
  const accentColor  = getThemeColor('--accent', '#0B2D6B');
  const successColor = getThemeColor('--success-solid', '#1E8E5A');
  const dangerColor  = getThemeColor('--danger-solid', '#B23A2E');
  const surfaceColor = getThemeColor('--surface', '#FFFFFF');

  const labels   = data.map(p => p.processor || '—');
  const totals   = data.map(p => p.total    || 0);
  const accepted = data.map(p => p.accepted || 0);
  const rejected = data.map(p => p.rejected || 0);
  const pending  = data.map(p => p.pending  || 0);

  if (trProcessorChart) trProcessorChart.destroy();

  const legendAndTooltip = {
    legend: { position: 'bottom', labels: { color: inkColor, boxWidth: 12, font: { size: 11 } } },
  };

  if (trProcessorChartType === 'pie') {
    const sliceColors = labels.map((_, i) =>
      `hsl(${Math.round((i * 360) / Math.max(labels.length, 1))}, 65%, 55%)`
    );
    trProcessorChart = new Chart(canvas.getContext('2d'), {
      type: 'pie',
      data: {
        labels,
        datasets: [{
          label: 'Total Transactions',
          data: totals,
          backgroundColor: sliceColors,
          borderColor: surfaceColor,
          borderWidth: 2,
        }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: legendAndTooltip,
      },
    });
  } 
  
  else {
    trProcessorChart = new Chart(canvas.getContext('2d'), {
      type: 'bar',
      data: {
        labels,
        datasets: [
          { label: 'Accepted', data: accepted, backgroundColor: successColor },
          { label: 'Rejected', data: rejected, backgroundColor: dangerColor },
          { label: 'Pending',  data: pending,  backgroundColor: mutedColor },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: legendAndTooltip,
        scales: {
          x: { stacked: true, ticks: { color: mutedColor }, grid: { color: gridColor } },
          y: { stacked: true, beginAtZero: true, ticks: { color: mutedColor, precision: 0 }, grid: { color: gridColor } },
        },
      },
    });
  }
}

function setProcessorChartType(type) {
  trProcessorChartType = type;
  document.getElementById('tr-chart-type-bar')?.classList.toggle('active', type === 'bar');
  document.getElementById('tr-chart-type-pie')?.classList.toggle('active', type === 'pie');
  renderProcessorChart(trProcessorData);
}

function renderProcessorTracker(data) {
  const tbody = document.getElementById('tr-processor-tbody');
  if (!tbody) return;
  if (!data || !data.length) {
    tbody.innerHTML = '<tr><td colspan="7" style="padding:24px;text-align:center;color:var(--muted)">No data found.</td></tr>';
    renderProcessorChart([]);
    return;
  }
  tbody.innerHTML = data.map(p => {
    const total    = p.total    || 0;
    const accepted = p.accepted || 0;
    const rejected = p.rejected || 0;
    const pending  = p.pending  || 0;
    const accPct   = total ? Math.round((accepted / total) * 100) : 0;
    const rejPct   = total ? Math.round((rejected / total) * 100) : 0;

    const services = p.services || [];
    const servicesFull = services.map(s => `${s.service} (${s.count})`).join(', ') || '—';

    return `<tr style="border-bottom:1px solid var(--border)">
      <td style="padding:9px 12px;font-weight:700;color:var(--ink)">${escHtml(p.processor || '—')}</td>
      <td style="padding:9px 12px;text-align:center;font-weight:700;color:var(--ink)">${total}</td>
      <td style="padding:9px 12px;text-align:center">
        <span style="background:var(--success-bg);color:var(--success);border-radius:5px;padding:2px 8px;font-size:11px;font-weight:700">${accepted}</span>
      </td>
      <td style="padding:9px 12px;text-align:center">
        <span style="background:var(--danger-bg);color:var(--danger);border-radius:5px;padding:2px 8px;font-size:11px;font-weight:700">${rejected}</span>
      </td>
      <td style="padding:9px 12px;text-align:center">
        <span style="background:var(--navy-050);color:var(--muted);border-radius:5px;padding:2px 8px;font-size:11px;font-weight:700">${pending}</span>
      </td>
      <td style="padding:9px 12px;min-width:140px">
        <div style="display:flex;height:8px;border-radius:4px;overflow:hidden;background:var(--border)">
          <div style="width:${accPct}%;background:var(--success);transition:width 0.3s"></div>
          <div style="width:${rejPct}%;background:var(--danger);transition:width 0.3s"></div>
        </div>
        <div style="font-size:10px;color:var(--muted);margin-top:3px;white-space:nowrap">${accPct}% accepted </div>
        <div style="font-size:10px;color:var(--muted);white-space:nowrap">${rejPct}% rejected</div>
      </td>
      <td style="padding:9px 12px;min-width:220px;font-size:11.5px;color:var(--muted)">
        ${escHtml(servicesFull)}
      </td>
      </td>
    </tr>`;
  }).join('');
  renderProcessorChart(data);
}

async function exportProcessorTrackerToExcel() {
  if (!trProcessorData.length) {
    showToast('No processor data to export.', 'error');
    return;
  }

  const btn = document.getElementById('tr-export-processor-btn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<i class="bi bi-hourglass-split"></i> Exporting…'; }

  try {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Processor Performance');

    // Collect every distinct service across all processors, ranked by total volume
    const serviceTotals = {};
    trProcessorData.forEach(p => {
      (p.services || []).forEach(s => {
        serviceTotals[s.service] = (serviceTotals[s.service] || 0) + s.count;
      });
    });
    const serviceNames = Object.keys(serviceTotals).sort((a, b) => serviceTotals[b] - serviceTotals[a]);

    const baseColumns = [
      { header: 'Processor',   key: 'processor', width: 18 },
      { header: 'Total',       key: 'total',      width: 10 },
      { header: 'Accepted',    key: 'accepted',   width: 10 },
      { header: 'Rejected',    key: 'rejected',   width: 10 },
      { header: 'Pending',     key: 'pending',     width: 10 },
      { header: 'Accepted %',  key: 'accPct',      width: 12 },
      { header: 'Rejected %',  key: 'rejPct',      width: 12 },
    ];
    const serviceColumns = serviceNames.map((name, i) => ({
      header: name,
      key:    `svc_${i}`,
      width:  Math.min(Math.max(name.length + 2, 12), 32),
    }));
    sheet.columns = [...baseColumns, ...serviceColumns];
    sheet.getRow(1).font = { bold: true };

    trProcessorData.forEach(p => {
      const total    = p.total    || 0;
      const accepted = p.accepted || 0;
      const rejected = p.rejected || 0;
      const pending  = p.pending  || 0;

      const servicesByName = {};
      (p.services || []).forEach(s => { servicesByName[s.service] = s.count; });

      const row = {
        processor: p.processor || '—',
        total, accepted, rejected, pending,
        accPct: total ? Math.round((accepted / total) * 100) : 0,
        rejPct: total ? Math.round((rejected / total) * 100) : 0,
      };
      serviceNames.forEach((name, i) => {
        row[`svc_${i}`] = servicesByName[name] || 0;
      });

      sheet.addRow(row);
    });

    const [barImg, pieImg] = await Promise.all([
      generateChartImage('bar', trProcessorData),
      generateChartImage('pie', trProcessorData),
    ]);

    const barImgId = workbook.addImage({ base64: barImg, extension: 'png' });
    const pieImgId = workbook.addImage({ base64: pieImg, extension: 'png' });

    const barRow = trProcessorData.length + 3;
    sheet.getCell(`A${barRow}`).value = 'Bar Chart — Accepted / Rejected / Pending ';
    sheet.getCell(`A${barRow}`).font = { bold: true };
    sheet.addImage(barImgId, { tl: { col: 0, row: barRow }, ext: { width: 650, height: 350 } });

    const pieRow = barRow + 20;
    sheet.getCell(`A${pieRow}`).value = 'Pie Chart — Share of Total Transactions';
    sheet.getCell(`A${pieRow}`).font = { bold: true };
    sheet.addImage(pieImgId, { tl: { col: 0, row: pieRow }, ext: { width: 650, height: 350 } });

    const buffer = await workbook.xlsx.writeBuffer();
    const blob   = new Blob([buffer], { type: 'application/octet-stream' });
    const url    = URL.createObjectURL(blob);
    const from   = document.getElementById('tr-from').value;
    const to     = document.getElementById('tr-to').value;

    const a = document.createElement('a');
    a.href = url;
    a.download = `processor-performance_${from}_to_${to}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (e) {
    console.error('Export failed', e);
    showToast('Could not export to Excel.', 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.innerHTML = '<i class="bi bi-file-earmark-excel"></i> Export to Excel'; }
  }
}

function generateChartImage(type, data) {
  return new Promise(resolve => {
    const canvas = document.createElement('canvas');
    canvas.width = 700;
    canvas.height = 400;

    const labels   = data.map(p => p.processor || '—');
    const totals   = data.map(p => p.total    || 0);
    const accepted = data.map(p => p.accepted || 0);
    const rejected = data.map(p => p.rejected || 0);
    const pending  = data.map(p => p.pending  || 0);

    // Always light-mode colors here — this image lands on a white Excel sheet
    const inkColor   = '#1e293b';
    const mutedColor = '#64748b';

    const whiteBg = {
      id: 'whiteBackground',
      beforeDraw: (chart) => {
        const ctx = chart.canvas.getContext('2d');
        ctx.save();
        ctx.globalCompositeOperation = 'destination-over';
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, chart.width, chart.height);
        ctx.restore();
      },
    };

    let chart;
    if (type === 'pie') {
      const sliceColors = labels.map((_, i) =>
        `hsl(${Math.round((i * 360) / Math.max(labels.length, 1))}, 65%, 55%)`
      );
      chart = new Chart(canvas.getContext('2d'), {
        type: 'pie',
        data: { labels, datasets: [{ data: totals, backgroundColor: sliceColors, borderColor: '#fff', borderWidth: 1 }] },
        options: {
          responsive: false, animation: false,
          plugins: { legend: { position: 'bottom', labels: { color: inkColor } } },
        },
        plugins: [whiteBg],
      });
    } else {
      chart = new Chart(canvas.getContext('2d'), {
        type: 'bar',
        data: {
          labels,
          datasets: [
            { label: 'Accepted', data: accepted, backgroundColor: '#22c55e' },
            { label: 'Rejected', data: rejected, backgroundColor: '#ef4444' },
            { label: 'Pending',  data: pending,  backgroundColor: '#94a3b8' },
          ],
        },
        options: {
          responsive: false, animation: false,
          plugins: { legend: { position: 'bottom', labels: { color: inkColor } } },
          scales: {
            x: { stacked: true, ticks: { color: mutedColor } },
            y: { stacked: true, beginAtZero: true, ticks: { color: mutedColor } },
          },
        },
        plugins: [whiteBg],
      });
    }

    // Wait two frames to guarantee the canvas has actually painted before capturing
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const img = chart.toBase64Image('image/png', 1);
      chart.destroy();
      resolve(img);
    }));
  });
}


// ─── UTILS ───────────────────────────────────────────────────────────────────

function escHtml(str) {
  return String(str)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}