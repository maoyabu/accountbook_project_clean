// レシートからの支出登録画面（views/receipt/new.ejs）と、レシートの編集画面（views/receipt/edit.ejs）
// 編集画面では window.RECEIPT_EDIT（receiptId・明細など）があり、画像の読み取りはなく、保存は PUT で送る
(() => {
  const categories = Array.isArray(window.RECEIPT_CATEGORIES) ? window.RECEIPT_CATEGORIES : [];
  const $ = (id) => document.getElementById(id);
  const form = $('receiptForm');
  if (!form) return;

  const edit = window.RECEIPT_EDIT || null;
  const state = { items: edit ? (edit.items || []).map(item => ({ taxRate: 10, ...item })) : [], read: false };
  const yen = (n) => `¥${(Number(n) || 0).toLocaleString('ja-JP')}`;
  const toInt = (v) => {
    const n = Math.round(Number(String(v ?? '').replace(/,/g, '')));
    return Number.isFinite(n) ? n : 0;
  };
  const escapeHtml = (v) => String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const taxMode = () => (document.querySelector('input[name="taxModeChoice"]:checked')?.value || 'external');

  // 予算項目のプルダウン（上位カテゴリーがあれば optgroup にまとめる）
  const categoryOptions = (selected) => {
    const groups = new Map();
    categories.forEach((c) => {
      const key = c.group || '';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    });
    const option = (c) => `<option value="${escapeHtml(c.name)}" ${c.name === selected ? 'selected' : ''} title="${escapeHtml(c.description)}">${escapeHtml(c.name)}</option>`;
    const body = [...groups.entries()].map(([group, list]) => (
      group ? `<optgroup label="${escapeHtml(group)}">${list.map(option).join('')}</optgroup>` : list.map(option).join('')
    )).join('');
    const known = categories.some(c => c.name === selected);
    return `<option value="" ${known ? '' : 'selected'}>選択してください</option>${body}`;
  };

  const rowClass = (item) => {
    if (item.source === 'recovered') return 'is-recovered';
    if (item.confidence !== undefined && item.confidence < 0.6) return 'is-uncertain';
    return '';
  };

  const renderItems = () => {
    const tbody = $('receiptItems');
    tbody.innerHTML = state.items.map((item, index) => `
      <tr class="${rowClass(item)}" data-index="${index}">
        <td class="col-name">
          <div class="input-group input-group-sm">
            <input type="text" class="form-control" data-field="name" value="${escapeHtml(item.name)}" aria-label="商品名">
            <select class="form-select tax-rate-select" data-field="taxRate" style="max-width: 4.6rem;" aria-label="税率" ${taxMode() === 'external' ? '' : 'hidden'}>
              <option value="10" ${item.taxRate === 10 || !item.taxRate ? 'selected' : ''}>10%</option>
              <option value="8" ${item.taxRate === 8 ? 'selected' : ''}>8%</option>
            </select>
          </div>
          ${item.note ? `<div class="item-note">${escapeHtml(item.note)}</div>` : ''}
        </td>
        <td class="col-category" data-label="予算項目">
          <select class="form-select form-select-sm" data-field="category" aria-label="予算項目">${categoryOptions(item.category)}</select>
        </td>
        <td class="col-qty" data-label="数量"><input type="number" step="any" min="0" class="form-control form-control-sm text-end" data-field="quantity" value="${item.quantity}" aria-label="数量"></td>
        <td class="col-num" data-label="単価"><input type="number" inputmode="numeric" class="form-control form-control-sm text-end" data-field="unitPrice" value="${item.unitPrice}" aria-label="単価"></td>
        <td class="col-num" data-label="値引き"><input type="number" inputmode="numeric" min="0" class="form-control form-control-sm text-end" data-field="discount" value="${item.discount || 0}" aria-label="値引き"></td>
        <td class="col-price" data-label="金額"><input type="number" inputmode="numeric" class="form-control form-control-sm text-end" data-field="price" value="${item.price}" aria-label="金額"></td>
        <td class="col-actions"><button type="button" class="btn btn-outline-danger btn-sm" data-remove aria-label="削除"><i class="fas fa-trash-alt"></i></button></td>
      </tr>`).join('');
    updateSummary();
  };

  const computeTax = () => {
    const byRate = new Map();
    state.items.filter(i => !i.isDiscount).forEach((item) => {
      const rate = item.taxRate === 8 ? 8 : 10;
      byRate.set(rate, (byRate.get(rate) || 0) + toInt(item.price));
    });
    // 商品に結びつかない値引きは、金額が大きい税率から引く
    const receiptDiscount = state.items.filter(i => i.isDiscount).reduce((s, i) => s + toInt(i.price), 0);
    if (receiptDiscount && byRate.size) {
      const main = [...byRate.entries()].sort((a, b) => b[1] - a[1])[0][0];
      byRate.set(main, byRate.get(main) + receiptDiscount);
    }
    return [...byRate.entries()].reduce((sum, [rate, base]) => sum + Math.floor((base * rate) / 100), 0);
  };

  const updateSummary = () => {
    const itemTotal = state.items.reduce((sum, item) => sum + toInt(item.price), 0);
    const tax = taxMode() === 'external' ? toInt($('externalTax').value) : 0;
    const computed = itemTotal + tax;
    const receiptTotal = toInt($('amount').value);
    $('sumItems').textContent = yen(itemTotal);
    $('sumTax').textContent = yen(tax);
    $('sumComputed').textContent = yen(computed);
    $('sumReceipt').textContent = yen(receiptTotal);
    $('externalTaxRow').hidden = taxMode() !== 'external';
    document.querySelectorAll('.tax-rate-select').forEach(el => { el.hidden = taxMode() !== 'external'; });

    const missingCategory = state.items.some(item => !item.category);
    const ok = receiptTotal > 0 && state.items.length > 0 && computed === receiptTotal;
    const status = $('sumStatus');
    if (!receiptTotal) {
      status.textContent = 'レシートの合計金額を入力してください';
      status.className = 'is-ng';
    } else if (computed !== receiptTotal) {
      status.textContent = `差額 ${yen(receiptTotal - computed)}（明細を確認してください）`;
      status.className = 'is-ng';
    } else if (missingCategory) {
      status.textContent = '一致しています。予算項目が未選択の明細があります';
      status.className = 'is-ng';
    } else {
      status.textContent = '一致しています ✓';
      status.className = 'is-ok';
    }
    $('receiptSaveButton').disabled = !(ok && !missingCategory);

    // 予算項目ごとの小計
    const subtotals = new Map();
    state.items.forEach((item) => {
      const key = item.category || '未選択';
      subtotals.set(key, (subtotals.get(key) || 0) + toInt(item.price));
    });
    if (tax) subtotals.set('外税', (subtotals.get('外税') || 0) + tax);
    $('categorySubtotalList').innerHTML = [...subtotals.entries()].map(([name, total]) => (
      `<div class="d-flex justify-content-between"><span>${escapeHtml(name)}</span><span>${yen(total)}</span></div>`
    )).join('');
  };

  // 明細の入力
  $('receiptItems').addEventListener('input', (event) => {
    const field = event.target.dataset.field;
    const tr = event.target.closest('tr');
    if (!field || !tr) return;
    const item = state.items[Number(tr.dataset.index)];
    if (field === 'name' || field === 'category') {
      item[field] = event.target.value;
    } else if (field === 'taxRate') {
      item.taxRate = Number(event.target.value);
    } else if (field === 'price') {
      item.price = toInt(event.target.value);
    } else {
      item[field] = field === 'quantity' ? Number(event.target.value) || 0 : toInt(event.target.value);
      // 数量・単価・値引きを変えたら金額を計算し直す
      item.price = Math.round((item.quantity || 0) * (item.unitPrice || 0)) - (item.discount || 0);
      tr.querySelector('[data-field="price"]').value = item.price;
    }
    updateSummary();
  });
  $('receiptItems').addEventListener('change', (event) => {
    if (event.target.dataset.field === 'category' || event.target.dataset.field === 'taxRate') {
      event.target.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  $('receiptItems').addEventListener('click', (event) => {
    const button = event.target.closest('[data-remove]');
    if (!button) return;
    state.items.splice(Number(button.closest('tr').dataset.index), 1);
    renderItems();
  });
  $('receiptAddItem').addEventListener('click', () => {
    state.items.push({ name: '', category: '', quantity: 1, unitPrice: 0, discount: 0, price: 0, taxRate: 10, source: 'manual' });
    renderItems();
    $('receiptItems').lastElementChild?.querySelector('[data-field="name"]')?.focus();
  });
  ['amount', 'externalTax'].forEach(id => $(id).addEventListener('input', updateSummary));
  document.querySelectorAll('input[name="taxModeChoice"]').forEach(el => el.addEventListener('change', updateSummary));
  $('recalcTax').addEventListener('click', () => {
    $('externalTax').value = computeTax();
    $('taxSourceLabel').textContent = '明細の税率から計算しました（切り捨て）';
    updateSummary();
  });

  const showMessage = (text, type) => {
    const box = $('receiptMessage');
    box.textContent = text;
    box.className = `alert alert-${type} ${edit ? 'mb-3' : 'mt-3'}`;
  };

  const buildReceiptData = () => ({
    items: state.items.map(item => ({
      name: item.name,
      category: item.category,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      discount: item.discount,
      price: item.price
    })),
    externalTax: taxMode() === 'external' ? toInt($('externalTax').value) : 0
  });

  const checkBeforeSave = () => {
    if (!$('payment_type').value) {
      alert('支払種別を選択してください。');
      $('payment_type').focus();
      return false;
    }
    if ($('receiptSaveButton').disabled) {
      alert('明細の合計とレシートの合計を一致させてから保存してください。');
      return false;
    }
    return true;
  };

  if (edit) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!checkBeforeSave()) return;
      const button = $('receiptSaveButton');
      button.disabled = true;
      try {
        const res = await fetch(`/finance/receipt/${encodeURIComponent(edit.receiptId)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            date: $('date').value,
            storeName: $('content').value,
            payment_type: $('payment_type').value,
            amount: $('amount').value,
            memo: $('memo').value,
            receiptData: buildReceiptData(),
            returnTo: edit.returnTo
          })
        });
        const isJson = (res.headers.get('content-type') || '').includes('application/json');
        const data = isJson ? await res.json() : { ok: false };
        if (!data.ok) {
          showMessage(data.message || '保存に失敗しました。入力内容を確かめて、もう一度お試しください。', 'danger');
          window.scrollTo({ top: 0, behavior: 'smooth' });
          updateSummary();
          return;
        }
        if (edit.embedded && window.parent !== window) {
          window.parent.postMessage({ type: 'finance-edit-saved' }, window.location.origin);
        } else {
          window.location.href = data.returnTo || edit.returnTo || '/finance/list';
        }
      } catch (err) {
        console.error('receipt update error:', err);
        showMessage('通信エラーで保存できませんでした。電波の良い場所でもう一度お試しください。', 'danger');
        updateSummary();
      }
    });
    renderItems();
    return;
  }

  // 画像のプレビュー
  $('receiptImage').addEventListener('change', () => {
    const file = $('receiptImage').files?.[0];
    const preview = $('receiptPreview');
    if (!file || /hei[cf]/i.test(file.type || file.name)) {
      preview.classList.add('d-none');
      return;
    }
    preview.src = URL.createObjectURL(file);
    preview.classList.remove('d-none');
  });

  const applyResult = (data) => {
    if (data.storeName) $('content').value = data.storeName;
    if (data.date) $('date').value = data.date;
    if (data.amount) $('amount').value = data.amount;
    document.querySelector(`input[name="taxModeChoice"][value="${data.taxMode === 'internal' ? 'internal' : 'external'}"]`).checked = true;
    $('externalTax').value = data.externalTax || 0;
    $('taxSourceLabel').textContent = data.externalTax ? `（${data.taxSourceLabel}）` : '';
    state.items = (data.items || []).map(item => ({ ...item }));
    renderItems();

    $('receiptWarnings').innerHTML = (data.warnings || []).map(w => `<li>${escapeHtml(w)}</li>`).join('');
    $('receiptLines').textContent = (data.lines || []).map((line, i) => `${String(i).padStart(2, ' ')}: ${line}`).join('\n');
    $('receiptLinesBox').hidden = !(data.lines || []).length;

    if (data.isConsistent) {
      showMessage(`読み取りました。明細 ${state.items.length}件の合計がレシートの合計と一致しています。予算項目を確認して保存してください。`, 'success');
    } else {
      showMessage('読み取りましたが、明細の合計がレシートの合計と合いません。黄色の行やレシートの文字を見比べて修正してください。', 'warning');
    }
  };

  $('receiptReadButton').addEventListener('click', async () => {
    const file = $('receiptImage').files?.[0];
    if (!file) {
      showMessage('レシートの画像を選んでください。', 'warning');
      return;
    }
    const button = $('receiptReadButton');
    button.disabled = true;
    $('receiptReading').classList.remove('d-none');
    $('receiptMessage').classList.add('d-none');
    try {
      const body = new FormData();
      body.append('receiptImage', file);
      const res = await fetch('/finance/ocrNew', { method: 'POST', headers: { Accept: 'application/json' }, body });
      const isJson = (res.headers.get('content-type') || '').includes('application/json');
      const data = isJson ? await res.json() : { success: false, message: res.status === 413 ? '画像のサイズが大きすぎます（15MBまで）。' : '読み取りに失敗しました。' };
      if (!data.success) {
        showMessage(data.message || '読み取りに失敗しました。', 'danger');
        return;
      }
      applyResult(data);
    } catch (err) {
      console.error('receipt read error:', err);
      showMessage('通信エラーで読み取れませんでした。電波の良い場所でもう一度お試しください。', 'danger');
    } finally {
      button.disabled = false;
      $('receiptReading').classList.add('d-none');
    }
  });

  form.addEventListener('submit', (event) => {
    if (!checkBeforeSave()) {
      event.preventDefault();
      return;
    }
    $('receiptData').value = JSON.stringify(buildReceiptData());
    $('receiptSaveButton').disabled = true;
  });

  renderItems();
})();
