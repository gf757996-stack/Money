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
      specialReserve: clampBudgetNum(payload.specialReserve ?? current.specialReserve, 400),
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
    const recipientEmail = emailIdx >= 0 ? args[emailIdx + 1] : DEFAULT_RECIPIENT_EMAIL;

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
      const excludeFromBudget = !isTransfer && Boolean(item.excludeFromBudget);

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

  throw new Error(`Unknown command "${cmd}". Expected: status | list | budget | add`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
