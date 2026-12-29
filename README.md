# 極速記賬 (Money)

個人極速記賬 iOS PWA（支援離線 `localStorage` ＋ Google Cloud Firestore 即時雲端同步）。

- **線上網址**：https://gf757996-stack.github.io/Money/
- **Google Cloud 專案**：`boxwood-platform-t3zd3`（Starter Tier，區域 `asia-south1`）
- **Firestore 資料庫**：`money-tracker-db`（設定載於 `firebase-applet-config.json`）

## 後台直接入數／查詢指令（供 AI 助手或 CLI 使用）

當已連接 Google Cloud 帳號（`gf757996@gmail.com`）時，無需修改網頁或推送 Git，可直接透過 [`scripts/cloud-admin.mjs`](scripts/cloud-admin.mjs) 讀寫雲端帳目並即時同步至手機：

```bash
# 查看雲端資料庫狀態及用戶 UID
node scripts/cloud-admin.mjs status

# 查看最近 25 筆消費紀錄（避免重複入數）
node scripts/cloud-admin.mjs list --limit 25

# 直接從後台寫入一筆或多筆消費紀錄
node scripts/cloud-admin.mjs add '[
  {
    "id": "176697000001",
    "date": "2026-12-28",
    "categoryId": "transport",
    "merchant": "港鐵 MTR",
    "amount": 2.2,
    "payment": "八達通",
    "note": ""
  }
]'
```

- 分類 ID（`categoryId`）：`food`（飲食）、`transport`（交通）、`shopping`（購物）、`entertainment`（娛樂）、`other`（其他）
- 常用支付方式（`payment`）：`八達通`、`AlipayHK / WeChat Pay`、`現金`、`銀行卡 / Apple Pay`
