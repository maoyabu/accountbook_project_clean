document.addEventListener("DOMContentLoaded", function () {

  document.querySelectorAll('form:not(.no-js-submit)').forEach(form => {
    form.addEventListener('submit', event => {
      if (event.defaultPrevented) return;
      //console.log("フォーム送信イベント ✅");

      const button = event.submitter;
      const spinner = button?.parentElement.querySelector('.spinner-border');

      if (button) {
        button.disabled = true;
        button.textContent = '送信中...';
      }

      if (spinner) {
        spinner.classList.remove('d-none');
        //console.log("スピナー表示 ✅");
      } else {
        //console.log("スピナーが見つかりません ⚠️");
      }
    });
  });
});

const form = document.querySelector('form:not(.no-js-submit)');
const budgetArea = document.getElementById('budgetFormArea');
if (form && budgetArea) {
    form.addEventListener('submit', async function(e) {
  e.preventDefault();

  const formData = new FormData(this);
  const params = new URLSearchParams();
  for (const [key, value] of formData.entries()) {
    params.append(key, value);
  }

  try {
    const res = await fetch('/group/budget/setup', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: params
    });

    if (!res.ok) {
      const errorText = await res.text();
      console.error('⚠️ fetchエラー:', res.status, errorText);
      budgetArea.innerHTML = `<div class="alert alert-danger">エラーが発生しました（${res.status}）</div>`;
      return;
    }

    const html = await res.text();
    budgetArea.innerHTML = html;
  } catch (err) {
    console.error('❌ fetch通信エラー:', err);
    budgetArea.innerHTML = `<div class="alert alert-danger">通信に失敗しました</div>`;
  }
  });
}

function removeRow(btn) {
    btn.closest('tr').remove();
}

function addRow() {
    const tbody = document.getElementById('budgetTableBody');
    const index = tbody.children.length;
    const row = document.createElement('tr');
    row.innerHTML = `
    <td><input type="text" name="items[${index}][expense_item]" class="form-control" required></td>
    <td><input type="number" inputmode="numeric" data-money-input name="items[${index}][budget]" value="0" class="form-control" required></td>
    <td><button type="button" class="btn btn-danger btn-sm" onclick="removeRow(this)">削除</button></td>
    `;
    tbody.appendChild(row);
}

//spinnerのグローバルに適用する共通スクリプト
document.addEventListener("DOMContentLoaded", function () {

  document.querySelectorAll('form:not(.no-js-submit)').forEach(form => {
    form.addEventListener('submit', event => {
      if (event.defaultPrevented) return;
      //console.log("フォーム送信イベント ✅");

      const button = event.submitter;
      const spinner = button?.parentElement.querySelector('.spinner-border');

      if (button) {
        button.disabled = true;
        button.textContent = '送信中...';
      }

      if (spinner) {
        spinner.classList.remove('d-none');
        //console.log("スピナー表示 ✅");
      } else {
        //console.log("スピナーが見つかりません ⚠️");
      }
    });
  });
});

function showCustomAlert(message, type = 'warning') {
  const alertBox = document.getElementById('customAlert');
  const alertMessage = document.getElementById('customAlertMessage');

  if (alertBox && alertMessage) {
    alertMessage.textContent = message;
    alertBox.className = `alert alert-${type} alert-dismissible fade show`; // `type`: success, warning, danger
    alertBox.classList.remove('d-none');

    // 5秒後に自動で消える
    setTimeout(() => {
      hideCustomAlert();
    }, 5000);
  }
}

function hideCustomAlert() {
  const alertBox = document.getElementById('customAlert');
  if (alertBox) {
    alertBox.classList.add('d-none');
  }
}
