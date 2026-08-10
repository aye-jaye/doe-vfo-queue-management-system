/**
 * Toast notification helper — DOE VFO Queuing System
 * ----------------------------------------------------
 * This is a new, standalone utility. It does NOT hook into any existing
 * app.js / queue.js / data.js logic automatically, so nothing about your
 * current behavior changes just by including this file.
 *
 * To surface a toast from your existing code (e.g. inside app.js after a
 * successful "mark done" or "save notes" call), just call:
 *
 *   showToast('Ticket served successfully', 'success');
 *   showToast('Could not update staff status', 'error');
 *   showToast('Queue refreshed', 'info');
 *
 * Icons: success = check-circle, error = x-circle, info = info-circle
 * (uses Bootstrap Icons, already loaded in index.html)
 */
(function (window) {
  var ICONS = {
    success: 'bi-check-circle-fill',
    error: 'bi-x-circle-fill',
    info: 'bi-info-circle-fill'
  };

  function showToast(message, type, duration) {
    type = ICONS[type] ? type : 'info';
    duration = duration || 3200;

    var container = document.getElementById('toast-container');
    if (!container) {
      container = document.createElement('div');
      container.id = 'toast-container';
      container.className = 'toast-container';
      container.setAttribute('aria-live', 'polite');
      container.setAttribute('aria-atomic', 'true');
      document.body.appendChild(container);
    }

    var toast = document.createElement('div');
    toast.className = 'toast ' + type;
    toast.innerHTML =
      '<i class="bi ' + ICONS[type] + ' toast-icn" aria-hidden="true"></i>' +
      '<span>' + String(message) + '</span>';
    container.appendChild(toast);

    setTimeout(function () {
      toast.classList.add('leaving');
      setTimeout(function () { toast.remove(); }, 200);
    }, duration);
  }

  window.showToast = showToast;
})(window);
