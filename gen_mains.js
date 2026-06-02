"use strict";

const fs = require("fs");
const path = require("path");

const COUNT = 4;

// ════════════════════════════════════════════════════════════════════
// CONFIG TEMPLATE
// ════════════════════════════════════════════════════════════════════
const CONFIG_TEMPLATE = (n) => `const path = require("path");

module.exports = {
  PROXY: {
    enabled: true,
    address: "127.0.0.1:${60000 + n}",
  },
  BROWSER: {
    HEADLESS: false,
    WINDOW_SIZE: "${getWindowSize()}",
    WINDOW_POSITION: "${getWindowPosition(n)}",
  },
  IMAP: {
    host: "secureimap.t-online.de",
    port: 993,
    tls: true,
    tlsOptions: { rejectUnauthorized: false },
    authTimeout: 30000,
    connTimeout: 20000,
  },
  MAIL_RETRY: {
    MAX_RETRIES: 10,
    RETRY_DELAY: 3000,
  },
  DELAYS: {
    AFTER_SUBMIT: 8000,
    PAGE_LOAD: 2000,
    TYPING: 50,
    BETWEEN_ACTIONS: 500,
    SHORT_WAIT: 1000,
    URL_CHECK: 2000,
  },
  // ─── T-Online auto alias / cleanup ─────────────────────────────
  TONLINE: {
    BATCH_SIZE: 10,            // số alias mỗi batch (max 10 / account)
    CLEAN_BEFORE_BATCH: false, // true = xóa hết alias cũ trước khi batch mới
  },
  TOTP: {
    apiUrl: "https://2fa.live/tok",
  },
  PATHS: {
    // Format: mailchinh|passchinh|2fa|passimap
    MAIN_ACCOUNTS: path.join("data${n}", "main_accounts${n}.txt"),
    MAIN_ACCOUNTS_DONE: path.join("data${n}", "main_done${n}.txt"),
    // Pool mail làm chung — script tự alias vào main account
    WORKING_EMAILS: path.join("data${n}", "working_emails${n}.txt"),
    // (legacy) folder per-main email file
    EMAIL_FOLDER: path.join("data${n}", "maillams${n}"),
    OUTPUT_SUCCESS: path.join("data${n}", "thanhcong${n}.txt"),
    OUTPUT_FAILED: path.join("data${n}", "failed${n}.txt"),
  },
  COOKIES: {
    INITIAL: [
      // Paste IG cookies here if needed
    ],
  },
};
`;

const MAIN_TEMPLATE = (n) => `"use strict";

const config = require("./configs/config${n}.js");
const { runMain } = require("./lib/runner");

runMain(config).catch((e) => console.error(\`Fatal: \${e.message}\`));
`;

// ════════════════════════════════════════════════════════════════════
// HELPER: tính window position + size theo COUNT cho màn 2K (2560×1400)
// ════════════════════════════════════════════════════════════════════
const SCREEN_W = 2560;
const SCREEN_H = 1400;

function getGrid(count) {
  if (count <= 1) return { cols: 1, rows: 1 };
  if (count <= 2) return { cols: 2, rows: 1 };
  if (count <= 4) return { cols: 2, rows: 2 };
  if (count <= 6) return { cols: 3, rows: 2 };
  if (count <= 9) return { cols: 3, rows: 3 };
  return { cols: 4, rows: 3 };
}

function getWindowSize() {
  const { cols, rows } = getGrid(COUNT);
  const w = Math.floor(SCREEN_W / cols);
  const h = Math.floor(SCREEN_H / rows);
  return `${w},${h}`;
}

function getWindowPosition(n) {
  const { cols, rows } = getGrid(COUNT);
  const w = Math.floor(SCREEN_W / cols);
  const h = Math.floor(SCREEN_H / rows);

  const idx = n - 1;
  const col = idx % cols;
  const row = Math.floor(idx / cols);
  return `${col * w},${row * h}`;
}

// ════════════════════════════════════════════════════════════════════
// FILE HELPERS
// ════════════════════════════════════════════════════════════════════
function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    console.log(`✓ Created folder: ${dir}`);
  }
}

function writeFileIfNotExists(filePath, content) {
  if (fs.existsSync(filePath)) {
    console.log(`⚠ Skipped (already exists): ${filePath}`);
    return false;
  }
  fs.writeFileSync(filePath, content, "utf-8");
  console.log(`✓ Created: ${filePath}`);
  return true;
}

// ════════════════════════════════════════════════════════════════════
// MAIN
// ════════════════════════════════════════════════════════════════════
ensureDir("configs");

let createdConfigs = 0;
let createdMains = 0;
let createdDataDirs = 0;

for (let i = 1; i <= COUNT; i++) {
  // 1. configN.js (skip nếu đã có)
  const configPath = path.join("configs", `config${i}.js`);
  if (writeFileIfNotExists(configPath, CONFIG_TEMPLATE(i))) createdConfigs++;

  // 2. mainN.js (luôn overwrite — chỉ vài dòng)
  const mainPath = `main${i}.js`;
  fs.writeFileSync(mainPath, MAIN_TEMPLATE(i), "utf-8");
  console.log(`✓ Created: ${mainPath}`);
  createdMains++;

  // 3. dataN/ + file rỗng
  const dataDir = `data${i}`;
  if (!fs.existsSync(dataDir)) {
    ensureDir(dataDir);
    ensureDir(path.join(dataDir, `maillams${i}`)); // legacy folder

    const mainAccountsFile = path.join(dataDir, `main_accounts${i}.txt`);
    const workingEmailsFile = path.join(dataDir, `working_emails${i}.txt`);
    const successFile = path.join(dataDir, `thanhcong${i}.txt`);
    const failedFile = path.join(dataDir, `failed${i}.txt`);

    writeFileIfNotExists(
      mainAccountsFile,
      "# Format: mailchinh|passchinh|2fa|passimap\n" +
        "# - mailchinh:  email t-online\n" +
        "# - passchinh:  password đăng nhập website\n" +
        "# - 2fa:        TOTP secret (base32)\n" +
        "# - passimap:   password riêng cho IMAP (app password)\n" +
        "# Ví dụ: abc@t-online.de|MyPass#123|JBSWY3DPEHPK3PXP|imapAppPass456\n",
    );
    writeFileIfNotExists(
      workingEmailsFile,
      "# List mail làm chung — script tự alias vào main account\n" +
        "# Mỗi dòng 1 email, format: <local>@t-online.de\n",
    );
    writeFileIfNotExists(successFile, "");
    writeFileIfNotExists(failedFile, "");
    createdDataDirs++;
  }
}

console.log(`
╔═══════════════════════════════════════════════╗
║              Generation Complete              ║
╠═══════════════════════════════════════════════╣
║  📄 Configs created:    ${createdConfigs.toString().padEnd(21)}║
║  📄 Mains created:      ${createdMains.toString().padEnd(21)}║
║  📁 Data dirs created:  ${createdDataDirs.toString().padEnd(21)}║
╚═══════════════════════════════════════════════╝

📝 Next steps:
   1. Paste main accounts vào dataN/main_accountsN.txt
      Format: mailchinh|passchinh|2fa|passimap
   2. Paste pool mail làm vào dataN/working_emailsN.txt
      (1 dòng 1 email — script tự alias 10 con / batch)
   3. Chạy: node main1.js
`);
