# 極速記賬 (Money)

個人極速記賬 iOS PWA（支援離線 `localStorage` ＋ Google Cloud Firestore 即時雲端同步）。

- **線上網址**：https://gf757996-stack.github.io/Money/
- **Google Cloud 專案**：`boxwood-platform-t3zd3`（Starter Tier，區域 `asia-south1`）
- **Firestore 資料庫**：`money-tracker-db`（設定載於 `firebase-applet-config.json`）

## 核心功能亮點

- **預算餘額 ＋ 今日安全額度**：自訂每月零用、強制儲蓄目標、大額專款預留及飲食／交通上限，首頁即時顯示進度條與每日安全可花金額。
- **大額專款 & 增值防重算**：支援將偶發大額開支標記為「大額專款（不計日常預算）」，並自動將「八達通增值」設為「轉帳不計支」，避免與逐筆八達通扣款重複計算。
- **香港政府交通補貼（PTFSS）試算**：自動統計每月合資格八達通公共交通開支，按 `$500` 門檻及 `1/3` 補貼率（上限 `$400`）即時試算預計補貼及淨車費，並於每月 16 日起提示領取。
- **極速輸入體驗**：商戶按近 30 日使用頻率自動排序、常用車費／金額「⚡ 一按即存」、點擊任意紀錄編輯／補分類、情境快捷備註標籤。
- **深度統計與批次工具**：近 6 個月開支趨勢圖、分類／商戶點擊下鑽明細、八達通文字批次貼上匯入、CSV 匯出／匯入還原，以及 iOS 捷徑 URL 快速入數（`?quick=1&cat=transport&merchant=港鐵%20MTR&amount=3.2&autosave=1`）。

## 後台直接入數／查詢指令（供 AI 助手或 CLI 使用）

當已連接 Google Cloud 帳號（`gf757996@gmail.com`）時，無需修改網頁或推送 Git，可直接透過 [`scripts/cloud-admin.mjs`](scripts/cloud-admin.mjs) 讀寫雲端帳目與預算設定並即時同步至手機：

```bash
# 查看雲端資料庫狀態及用戶 UID
node scripts/cloud-admin.mjs status

# 查看或更新每月預算與儲蓄目標
node scripts/cloud-admin.mjs budget
node scripts/cloud-admin.mjs budget --set '{"monthlyIncome":6000,"savingsTarget":1500,"specialReserve":400,"foodCap":2100,"transportCap":1050}'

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
    "note": "返學",
    "excludeFromBudget": false,
    "isTransfer": false
  }
]'
```

- 分類 ID（`categoryId`）：`food`（飲食）、`transport`（交通）、`shopping`（購物）、`entertainment`（娛樂）、`other`（其他）
- 常用支付方式（`payment`）：`八達通`、`AlipayHK / WeChat Pay`、`現金`、`銀行卡 / Apple Pay`
