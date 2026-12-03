document.addEventListener('DOMContentLoaded', () => {
  const list = document.getElementById('sortableAssets');
  if (!list) return;
  const status = document.getElementById('assetOrderStatus');
  let saving = false;
  const rows = () => [...list.querySelectorAll('.asset-management-row')];
  function refreshHeadings() {
    list.querySelectorAll('.asset-subcategory-heading').forEach(heading => heading.remove());
    let previous = '';
    rows().forEach(row => {
      const label = row.dataset.assetCf === '金融資産' ? row.dataset.subcategory : '';
      if (label && label !== previous) {
        const heading = document.createElement('div');
        heading.className = 'asset-subcategory-heading';
        heading.textContent = label;
        list.insertBefore(heading, row);
      }
      previous = label;
    });
  }
  async function save(before) {
    if (before.every((row, i) => rows()[i] === row)) return;
    refreshHeadings();
    saving = true;
    status.textContent = '並び順を保存中…';
    try {
      const response = await fetch('/asset/order', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ ids: rows().map(row => row.dataset.id) })
      });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.message || '並び順を保存できませんでした');
      status.textContent = '並び順を保存しました。';
    } catch (err) {
      before.forEach(row => list.appendChild(row));
      refreshHeadings();
      status.textContent = err.message;
    } finally { saving = false; }
  }
  rows().forEach(row => {
    const handle = row.querySelector('.asset-drag-handle');
    let drag = null;
    handle.addEventListener('pointerdown', event => {
      event.stopPropagation();
      if (saving || event.button !== 0) return;
      event.preventDefault();
      handle.focus();
      // Capture on the stationary list: moving the handle in the DOM loses its pointer capture.
      list.setPointerCapture(event.pointerId);
      drag = { before: rows(), pointerId: event.pointerId };
      row.classList.add('asset-dragging');
    });
    list.addEventListener('pointermove', event => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      event.preventDefault();
      const other = rows().find(item => {
        const rect = item.getBoundingClientRect();
        return item !== row && event.clientY >= rect.top && event.clientY <= rect.bottom;
      });
      if (other) {
        const rect = other.getBoundingClientRect();
        list.insertBefore(row, event.clientY < rect.top + rect.height / 2 ? other : other.nextSibling);
      }
      if (event.clientY < 70) window.scrollBy(0, -18);
      else if (event.clientY > window.innerHeight - 70) window.scrollBy(0, 18);
    });
    function finish(cancelled) {
      if (!drag) return;
      const { before, pointerId } = drag;
      drag = null;
      row.classList.remove('asset-dragging');
      if (list.hasPointerCapture(pointerId)) list.releasePointerCapture(pointerId);
      if (cancelled) { before.forEach(item => list.appendChild(item)); refreshHeadings(); }
      else save(before);
    }
    list.addEventListener('pointerup', event => { if (drag?.pointerId === event.pointerId) finish(false); });
    list.addEventListener('pointercancel', event => { if (drag?.pointerId === event.pointerId) finish(true); });
    list.addEventListener('lostpointercapture', event => { if (drag?.pointerId === event.pointerId) finish(true); });
    handle.addEventListener('contextmenu', event => { event.preventDefault(); event.stopPropagation(); });
    handle.addEventListener('keydown', event => {
      if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
      event.preventDefault(); event.stopPropagation();
      if (saving || drag) return;
      const before = rows(); const i = before.indexOf(row);
      if (event.key === 'ArrowUp' && i > 0) list.insertBefore(row, before[i - 1]);
      if (event.key === 'ArrowDown' && i < before.length - 1) list.insertBefore(row, before[i + 1].nextSibling);
      handle.focus(); save(before);
    });
  });
});
