#!/usr/bin/env node
/**
 * Backend Cloud Sync CLI for 極速記賬 (Money Tracker)
 *
 * Allows authenticated backend agents (via `gcloud auth print-access-token`)
 * to inspect existing records, manage monthly budget config, and push new
 * expense transactions directly into the user's Firestore Enterprise database
 * (`money-tracker-db`), without modifying or redeploying `index.html`.
 *
 * Usage:
 *   node scripts/cloud-admin.mjs status
 *   node scripts/cloud-admin.mjs list [--limit 20]
 *   node scripts/cloud-admin.mjs budget [--set '{"monthlyIncome":6000,"savingsTarget":1500,"specialReserve":400,"foodCap":2100,"transportCap":1050}']
 *   node scripts/cloud-admin.mjs add '[{"id":"...","date":"2026-12-28","categoryId":"transport","merchant":"港鐵 MTR","amount":2.2,"payment":"八達通","note":"","excludeFromBudget":false,"isTransfer":false}]'
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const configPath = resolve(__dirname, '..', 'firebase-applet-config.json');
const config = JSON.parse(readFileSync(configPath, 'utf8'));

const PROJECT_ID = config.projectId;
const DATABASE_ID = config.firestoreDatabaseId || 'money-tracker-db';
const DEFAULT_RECIPIENT_EMAIL = 'gf757996@gmail.com';
const BASE_URL = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(PROJECT_ID)}/databases/${encodeURIComponent(DATABASE_ID)}/documents`;

const VALID_CATEGORIES = new Set(['food', 'transport', 'shopping', 'entertainment', 'other']);

function getAccessToken() {
  const token = execFileSync('gcloud', ['auth', 'print-access-token', '--quiet'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (!token) {
    throw new Error('Empty access token from gcloud');
  }
  return token;
}

async function firestoreRequest(token, path, options = {}) {
  const url = path.startsWith('http') ? path : `${BASE_URL}${path}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Goog-User-Project': PROJECT_ID,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(15000),
  });
  if (res.status === 404) {
    return null;
  }
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) {
    throw new Error(`Firestore HTTP ${res.status}: ${JSON.stringify(data)}`);
  }
  return data;
}

function fromFirestoreFields(fields = {}) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    if ('stringValue' in v) out[k] = v.stringValue;
    else if ('doubleValue' in v) out[k] = Number(v.doubleValue);
    else if ('integerValue' in v) out[k] = Number(v.integerValue);
    else if ('booleanValue' in v) out[k] = Boolean(v.booleanValue);
    else if ('timestampValue' in v) out[k] = v.timestampValue;
  }
  return out;
}

function toSafeDocId(raw) {
  return String(raw).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
}

async function listAllDocs(token, collectionName, maxPages = 10) {
  const docs = [];
  let pageToken = '';
  for (let i = 0; i < maxPages; i++) {
    const qs = new URLSearchParams({ pageSize: '300' });
    if (pageToken) qs.set('pageToken', pageToken);
    const res = await firestoreRequest(token, `/${collectionName}?${qs.toString()}`);
    if (!res || !res.documents) break;
    for (const d of res.documents) {
      docs.push({
        docName: d.name,
        docId: d.name.split('/').pop(),
        ...fromFirestoreFields(d.fields),
      });
    }
    if (!res.nextPageToken) break;
    pageToken = res.nextPageToken;
  }
  return docs;
}

function clampBudgetNum(val, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0 || num > 100000000) return fallback;
  return Math.round(num * 100) / 100;
}

async function main() {
  const [cmd = 'status', ...args] = process.argv.slice(2);
  const token = getAccessToken();

  if (cmd === 'status') {
    const txs = await listAllDocs(token, 'transactions');
    const inbox = await listAllDocs(token, 'inbox_transactions');
    const budgets = await listAllDocs(token, 'budget_configs');
    const owners = [...new Set(txs.map((t) => t.ownerId).filter(Boolean))];
    console.log(
      JSON.stringify(
        {
          projectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          transactionsCount: txs.length,
          inboxPendingCount: inbox.length,
          budgetConfigsCount: budgets.length,
          activeOwnerUids: owners,
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === 'list') {
    const limitIdx = args.indexOf('--limit');
    const limit = limitIdx >= 0 ? Number(args[limitIdx + 1] || 25) : 25;
    const txs = await listAllDocs(token, 'transactions');
    const inbox = await listAllDocs(token, 'inbox_transactions');
    const sorted = txs.toSorted(
      (a, b) => String(b.date || '').localeCompare(String(a.date || '')) || Number(b.id || 0) - Number(a.id || 0)
    );
    console.log(
      JSON.stringify(
        {
          totalTransactions: txs.length,
          pendingInbox: inbox,
          recentTransactions: sorted.slice(0, limit),
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === 'budget') {
    const setIdx = args.indexOf('--set');
    const budgets = await listAllDocs(token, 'budget_configs');
    if (setIdx < 0) {
      console.log(JSON.stringify({ budgetConfigs: budgets }, null, 2));
      return;
    }
    const payload = JSON.parse(args[setIdx + 1] || '{}');
    const txs = await listAllDocs(token, 'transactions');
    const owners = [...new Set([...budgets.map((b) => b.ownerId), ...txs.map((t) => t.ownerId)].filter(Boolean))];
    if (owners.length !== 1) {
      throw new Error(`Expected exactly 1 active owner UID to update budget, found ${owners.length}`);
    }
    const uid = owners[0];
    const current = budgets.find((b) => b.docId === uid) || {};
    const nextBudget = {
      monthlyIncome: clampBudgetNum(payload.monthlyIncome ?? current.monthlyIncome, 6000),
      savingsTarget: clampBudgetNum(payload.savingsTarget ?? current.savingsTarget, 1500),
      specialReserve: 0,
      foodCap: clampBudgetNum(payload.foodCap ?? current.foodCap, 2100),
      transportCap: clampBudgetNum(payload.transportCap ?? current.transportCap, 1050),
    };
    const nowIso = new Date().toISOString();
    await firestoreRequest(token, `/budget_configs/${encodeURIComponent(uid)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        fields: {
          ownerId: { stringValue: uid },
          monthlyIncome: { doubleValue: nextBudget.monthlyIncome },
          savingsTarget: { doubleValue: nextBudget.savingsTarget },
          specialReserve: { doubleValue: nextBudget.specialReserve },
          foodCap: { doubleValue: nextBudget.foodCap },
          transportCap: { doubleValue: nextBudget.transportCap },
          updatedAt: { timestampValue: nowIso },
        },
      }),
    });
    console.log(JSON.stringify({ ok: true, ownerId: uid, budget: nextBudget }, null, 2));
    return;
  }

  if (cmd === 'add') {
    const rawJson = args[0];
    if (!rawJson) {
      throw new Error('Missing JSON array argument for `add`');
    }
    const emailIdx = args.indexOf('--email');
    const recipientEmail = String(emailIdx >= 0 ? args[emailIdx + 1] : DEFAULT_RECIPIENT_EMAIL).trim().toLowerCase();

    const items = JSON.parse(rawJson);
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('Expected a non-empty JSON array of transactions');
    }

    const existingTxs = await listAllDocs(token, 'transactions');
    const existingInbox = await listAllDocs(token, 'inbox_transactions');
    const owners = [...new Set(existingTxs.map((t) => t.ownerId).filter(Boolean))];
    const activeOwnerId = owners.length === 1 ? owners[0] : null;

    const nowIso = new Date().toISOString();
    const results = [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const id = String(item.id || `${Date.now()}${String(i).padStart(2, '0')}`).slice(0, 100);
      const categoryId = VALID_CATEGORIES.has(item.categoryId) ? item.categoryId : 'other';
      const merchant = String(item.merchant || '雜項').trim().slice(0, 60);
      const amount = Math.round(Number(item.amount) * 100) / 100;
      const payment = String(item.payment || '八達通').trim().slice(0, 60);
      const date = String(item.date || '').trim();
      const note = String(item.note || '').trim().slice(0, 200);
      const isTransfer = Boolean(item.isTransfer);
      const isIncome = !isTransfer && Boolean(item.isIncome);
      const excludeFromBudget = false;

      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        throw new Error(`Invalid date "${date}" (expected YYYY-MM-DD)`);
      }
      if (!(amount > 0 && amount <= 100000000)) {
        throw new Error(`Invalid amount "${item.amount}"`);
      }

      const alreadyInTx = existingTxs.some((t) => String(t.id) === id);
      const alreadyInInbox = existingInbox.some((t) => String(t.id) === id);
      if (alreadyInTx || alreadyInInbox) {
        results.push({ id, date, merchant, amount, status: 'skipped_existing_id' });
        continue;
      }

      if (activeOwnerId) {
        const safeTx = String(id).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 85);
        const docId = `${activeOwnerId}_${safeTx}`;
        await firestoreRequest(token, `/transactions/${encodeURIComponent(docId)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            fields: {
              id: { stringValue: id },
              ownerId: { stringValue: activeOwnerId },
              categoryId: { stringValue: categoryId },
              merchant: { stringValue: merchant },
              amount: { doubleValue: amount },
              payment: { stringValue: payment },
              date: { stringValue: date },
              note: { stringValue: note },
              excludeFromBudget: { booleanValue: excludeFromBudget },
              isTransfer: { booleanValue: isTransfer },
              isIncome: { booleanValue: isIncome },
              updatedAt: { timestampValue: nowIso },
            },
          }),
        });
        results.push({ id, date, merchant, amount, target: 'transactions', docId, status: 'written' });
      } else {
        const docId = toSafeDocId(`inbox_${id}`);
        await firestoreRequest(token, `/inbox_transactions/${encodeURIComponent(docId)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            fields: {
              id: { stringValue: id },
              recipientEmail: { stringValue: recipientEmail },
              categoryId: { stringValue: categoryId },
              merchant: { stringValue: merchant },
              amount: { doubleValue: amount },
              payment: { stringValue: payment },
              date: { stringValue: date },
              note: { stringValue: note },
              excludeFromBudget: { booleanValue: excludeFromBudget },
              isTransfer: { booleanValue: isTransfer },
              isIncome: { booleanValue: isIncome },
              createdAt: { timestampValue: nowIso },
            },
          }),
        });
        results.push({ id, date, merchant, amount, target: 'inbox_transactions', docId, status: 'queued' });
      }
    }

    console.log(JSON.stringify({ ok: true, activeOwnerId, results }, null, 2));
    return;
  }

  if (cmd === 'report') {
    const daysIdx = args.indexOf('--days');
    const days = Math.max(1, Math.min(31, Number(daysIdx >= 0 ? args[daysIdx + 1] : 7) || 7));
    const asHtml = args.includes('--html');

    const hkDateFmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Hong_Kong',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const now = new Date();
    const endDate = hkDateFmt.format(now);
    const startDate = hkDateFmt.format(new Date(now.getTime() - (days - 1) * 86400000));
    const currentYM = endDate.slice(0, 7);

    const txs = await listAllDocs(token, 'transactions');
    const budgets = await listAllDocs(token, 'budget_configs');
    const budget = budgets[0] || {
      monthlyIncome: 6000,
      savingsTarget: 1500,
      specialReserve: 0,
      foodCap: 2100,
      transportCap: 1050,
    };

    const CAT_NAMES = {
      food: '🍜 飲食',
      transport: '🚇 交通',
      shopping: '🛍️ 購物',
      entertainment: '🎮 娛樂',
      other: '📦 其他',
    };

    const weekTxs = txs.filter((t) => String(t.date || '') >= startDate && String(t.date || '') <= endDate);
    let weekTotal = 0;
    let weekIncome = 0;
    let weekTransfer = 0;
    const catTotals = { food: 0, transport: 0, shopping: 0, entertainment: 0, other: 0 };
    const merchantTotals = new Map();

    for (const t of weekTxs) {
      const amt = Number(t.amount) || 0;
      if (t.isTransfer) {
        weekTransfer += amt;
        continue;
      }
      if (t.isIncome) {
        weekIncome += amt;
        continue;
      }
      weekTotal += amt;
      const cat = VALID_CATEGORIES.has(t.categoryId) ? t.categoryId : 'other';
      catTotals[cat] = (catTotals[cat] || 0) + amt;
      const m = t.merchant || '雜項';
      const prev = merchantTotals.get(m) || { sum: 0, count: 0 };
      prev.sum += amt;
      prev.count += 1;
      merchantTotals.set(m, prev);
    }

    const monthTxs = txs.filter((t) => String(t.date || '').startsWith(currentYM));
    let monthTotal = 0;
    let monthIncome = 0;
    let ptfssEligible = 0;
    for (const t of monthTxs) {
      const amt = Number(t.amount) || 0;
      if (t.isTransfer) continue;
      if (t.isIncome) {
        monthIncome += amt;
        continue;
      }
      monthTotal += amt;
      const mLower = String(t.merchant || '').toLowerCase();
      if (
        t.categoryId === 'transport' &&
        t.payment === '八達通' &&
        !mLower.includes('的士') &&
        !mLower.includes('uber') &&
        !mLower.includes('taxi') &&
        !mLower.includes('增值')
      ) {
        ptfssEligible += amt;
      }
    }
    const ptfssSubsidy = ptfssEligible > 500 ? Math.min(400, Math.round(((ptfssEligible - 500) / 3) * 100) / 100) : 0;
    const spendableCap = Math.max(0, (budget.monthlyIncome || 6000) + monthIncome - (budget.savingsTarget || 1500));
    const weeklyTarget = Math.round((spendableCap / 4.33) * 100) / 100;
    const projectedSurplus = Math.round(((budget.monthlyIncome || 6000) + monthIncome - monthTotal + ptfssSubsidy) * 100) / 100;

    const topMerchants = [...merchantTotals.entries()]
      .sort((a, b) => b[1].sum - a[1].sum)
      .slice(0, 5)
      .map(([merchant, info]) => ({ merchant, sum: Math.round(info.sum * 100) / 100, count: info.count }));

    const summary = {
      period: { startDate, endDate, days, timezone: 'Asia/Hong_Kong' },
      week: {
        txCount: weekTxs.filter((t) => !t.isTransfer && !t.isIncome).length,
        regularTotal: Math.round(weekTotal * 100) / 100,
        incomeTotal: Math.round(weekIncome * 100) / 100,
        transferTotal: Math.round(weekTransfer * 100) / 100,
        dailyAvg: Math.round((weekTotal / days) * 100) / 100,
        weeklyTarget,
        categories: catTotals,
        topMerchants,
      },
      month: {
        ym: currentYM,
        regularTotal: Math.round(monthTotal * 100) / 100,
        incomeTotal: Math.round(monthIncome * 100) / 100,
        spendableCap,
        remainingRegularBudget: Math.round((spendableCap - monthTotal) * 100) / 100,
        ptfssEligible: Math.round(ptfssEligible * 100) / 100,
        ptfssSubsidy,
        projectedSurplus,
        savingsTarget: budget.savingsTarget || 1500,
      },
    };

    if (!asHtml) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    const fmt = (n) => `HK$${Number(n || 0).toFixed(1).replace(/\.0$/, '')}`;
    const statusColor = summary.week.regularTotal <= weeklyTarget ? '#10b981' : '#f59e0b';
    const catRows = Object.entries(catTotals)
      .filter(([, v]) => v > 0)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `<tr><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${CAT_NAMES[k] || k}</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;text-align:right;font-weight:600;">${fmt(v)}</td></tr>`)
      .join('') || '<tr><td colspan="2" style="padding:8px 12px;color:#6b7280;">本週暫無消費紀錄</td></tr>';

    const merchRows = topMerchants
      .map((m, idx) => `<tr><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${idx + 1}. ${m.merchant} (${m.count} 次)</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;text-align:right;font-weight:600;">${fmt(m.sum)}</td></tr>`)
      .join('') || '<tr><td colspan="2" style="padding:8px 12px;color:#6b7280;">本週暫無商戶紀錄</td></tr>';

    const html = `
<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:600px;margin:0 auto;color:#111827;line-height:1.5;">
  <div style="background:#0b1020;color:#ffffff;padding:20px 24px;border-radius:12px 12px 0 0;">
    <div style="font-size:13px;color:#38bdf8;font-weight:600;">⚡ 極速記賬 · 每週消費報告</div>
    <h2 style="margin:6px 0 0;font-size:22px;">${startDate} 至 ${endDate}</h2>
  </div>
  <div style="border:1px solid #e5e7eb;border-top:none;border-radius:0 0 12px 12px;padding:20px 24px;background:#ffffff;">
    <table style="width:100%;border-collapse:collapse;margin-bottom:18px;">
      <tr>
        <td style="padding:12px;background:#f8fafc;border-radius:8px;width:50%;">
          <div style="font-size:12px;color:#64748b;">本週常態消費 (${summary.week.txCount} 筆)</div>
          <div style="font-size:24px;font-weight:700;color:${statusColor};">${fmt(summary.week.regularTotal)}</div>
          <div style="font-size:12px;color:#64748b;">日均 ${fmt(summary.week.dailyAvg)} · 週參考 ${fmt(weeklyTarget)}</div>
        </td>
        <td style="width:12px;"></td>
        <td style="padding:12px;background:#f8fafc;border-radius:8px;width:50%;">
          <div style="font-size:12px;color:#64748b;">${currentYM} 本月剩餘日常額度</div>
          <div style="font-size:24px;font-weight:700;color:${summary.month.remainingRegularBudget >= 0 ? '#0f172a' : '#ef4444'};">${fmt(summary.month.remainingRegularBudget)}</div>
          <div style="font-size:12px;color:#64748b;">已用 ${fmt(summary.month.regularTotal)} / ${fmt(spendableCap)}</div>
        </td>
      </tr>
    </table>

    <h3 style="margin:16px 0 8px;font-size:15px;">📊 本週分類明細</h3>
    <table style="width:100%;border-collapse:collapse;border:1px solid #e5e7eb;margin-bottom:18px;">
      ${catRows}
    </table>

    <h3 style="margin:16px 0 8px;font-size:15px;">🔥 本週 Top 5 商戶</h3>
    <table style="width:100%;border-collapse:collapse;border:1px solid #e5e7eb;margin-bottom:18px;">
      ${merchRows}
    </table>

    <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:12px 14px;font-size:13px;color:#166534;">
      <strong>🚇 交通補貼進度：</strong>本月八達通交通累計 ${fmt(summary.month.ptfssEligible)}，預計下月 16 日可領回 <strong>${fmt(summary.month.ptfssSubsidy)}</strong>。<br/>
      <strong>💰 儲蓄進度：</strong>目前本月預計結餘 <strong>${fmt(summary.month.projectedSurplus)}</strong>（目標 ${fmt(summary.month.savingsTarget)}）。
    </div>
    <p style="margin:16px 0 0;font-size:12px;color:#9ca3af;text-align:center;">
      由極速記賬工程部自動生成 · <a href="https://gf757996-stack.github.io/Money/" style="color:#0a84ff;text-decoration:none;">開啟極速記賬 App</a>
    </p>
  </div>
</div>`.trim();

    console.log(html);
    return;
  }

  throw new Error(`Unknown command "${cmd}". Expected: status | list | budget | add | report`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
