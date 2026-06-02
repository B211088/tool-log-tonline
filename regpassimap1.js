const puppeteer = require("puppeteer-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");
const axios = require("axios");
const https = require("https");
const fs = require("fs");

puppeteer.use(StealthPlugin());

// ─────────────────────────────────────────
// CONFIG
// ─────────────────────────────────────────
const BROWSER_HEADLESS = false;

const USE_PROXY = false;
const PROXY_HOST = "gw.dataimpulse.com";
const PROXY_PORT = "823";
const PROXY_USER = "717c3c6435973c6db085__cr.de";
const PROXY_PASS = "7cbaa3e4d4ed1241";

const USE_9PROXY = false;
const PROXY_9PROXY = "127.0.0.1:60001";

// ─────────────────────────────────────────
// FEATURE FLAGS
// ─────────────────────────────────────────
const ENABLE_IMAP = true; // Tạo IMAP password
const ENABLE_CLEAN_ALIAS = true; // ★ MỚI: Xóa toàn bộ alias cũ sau IMAP
const ENABLE_2FA = true; // Setup 2FA

// ─────────────────────────────────────────
// FILE PATHS
// ─────────────────────────────────────────
const DATA_DIR = "./dataregimap1";
const INPUT_FILE = `${DATA_DIR}/input1.txt`;
const OUTPUT_FILE = `${DATA_DIR}/output1.txt`;
const FAILED_FILE = `${DATA_DIR}/failed1.txt`;

const IMAP_DONE_FILE = `${DATA_DIR}/imap_done1.txt`;
const FA2_DONE_FILE = `${DATA_DIR}/2fa_done1.txt`;
const TWOFA_FILE = `${DATA_DIR}/twofa_pending1.txt`;
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ─────────────────────────────────────────
// LOGGER
// ─────────────────────────────────────────
function log(msg) {
  console.log(`[${new Date().toLocaleTimeString()}] ${msg}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─────────────────────────────────────────
// RANDOM GENERATORS
// ─────────────────────────────────────────
function randomPassword() {
  const lower = "abcdefghijklmnopqrstuvwxyz";
  const upper = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const digits = "0123456789";
  const all = lower + upper + digits;
  const len = 14 + Math.floor(Math.random() * 5);
  let pass = "";
  const pick = (s) => s[Math.floor(Math.random() * s.length)];
  pass += pick(upper);
  pass += pick(upper);
  pass += pick(lower);
  pass += pick(lower);
  pass += pick(digits);
  pass += pick(digits);
  pass += "#";
  while (pass.length < len) pass += pick(all);
  return pass
    .split("")
    .sort(() => Math.random() - 0.5)
    .join("");
}

// ─────────────────────────────────────────
// FILE I/O
// ─────────────────────────────────────────
function loadInputAccounts() {
  try {
    return fs
      .readFileSync(INPUT_FILE, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.includes("|"))
      .map((l) => {
        const parts = l.split("|");
        return {
          email: parts[0]?.trim(),
          pass: parts[1]?.trim(),
          answerCode: parts[2]?.trim() ?? "",
          raw: l,
        };
      });
  } catch (e) {
    log(`❌ Không đọc được ${INPUT_FILE}: ${e.message}`);
    return [];
  }
}

function saveImapDone(email, pass, imapPass, answerCode) {
  const line = `${email}|${pass}|${imapPass}|${answerCode}\n`;
  fs.appendFileSync(IMAP_DONE_FILE, line);
  log(`💾 [IMAP OK] ${line.trim()}`);
}

function save2FADone(email, pass, twoFaSecret, imapPass, answerCode) {
  const line = `${email}|${pass}|${twoFaSecret}|${imapPass}|${answerCode}\n`;
  fs.appendFileSync(FA2_DONE_FILE, line);
  log(`💾 [2FA OK] ${line.trim()}`);
}

function removeFromInput(rawLine) {
  try {
    const lines = fs
      .readFileSync(INPUT_FILE, "utf8")
      .split("\n")
      .filter((l) => l.trim() && l.trim() !== rawLine.trim());
    fs.writeFileSync(INPUT_FILE, lines.join("\n") + "\n");
  } catch (_) {}
}

function saveOutput(email, pass, twoFaSecret, imapPass, answerCode) {
  const line = `${email}|${pass}|${twoFaSecret}|${imapPass}|${answerCode}\n`;
  fs.appendFileSync(OUTPUT_FILE, line);
  log(`✅ Output: ${line.trim()}`);
}

function saveFailed(rawLine) {
  fs.appendFileSync(FAILED_FILE, rawLine + "\n");
  log(`❌ Failed: ${rawLine}`);
}

function save2FAPending(email, password, secAnswer, imapPass, twoFaSecret) {
  fs.appendFileSync(
    TWOFA_FILE,
    `${email}|${password}|${secAnswer}|${imapPass}|${twoFaSecret}\n`,
  );
  log(`💾 [2FA-Pending] Đã lưu secret: ${email} | ${twoFaSecret}`);
}

function remove2FAPending(email) {
  try {
    const lines = fs
      .readFileSync(TWOFA_FILE, "utf8")
      .split("\n")
      .filter((l) => l.trim() && !l.startsWith(`${email}|`));
    fs.writeFileSync(TWOFA_FILE, lines.join("\n") + "\n");
  } catch (_) {}
}

// ─────────────────────────────────────────
// 2FA TOKEN
// ─────────────────────────────────────────
async function get2FAToken(secret) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("2FA timeout")), 10000);
    https
      .get(`https://2fa.live/tok/${secret}`, (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          clearTimeout(timer);
          try {
            resolve(JSON.parse(raw).token);
          } catch (e) {
            reject(new Error(`2FA parse lỗi: ${raw}`));
          }
        });
      })
      .on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
  });
}

// ─────────────────────────────────────────
// MAIL.TM
// ─────────────────────────────────────────
async function getMailTmAddress() {
  const domainRes = await axios.get("https://api.mail.tm/domains?page=1");
  const domain = domainRes.data["hydra:member"][0].domain;
  const randUser = "user_" + Math.random().toString(36).substring(2, 10);
  const address = `${randUser}@${domain}`;
  const password = "Pass" + Math.random().toString(36).substring(2, 10) + "!1";
  await axios.post("https://api.mail.tm/accounts", { address, password });
  const tokenRes = await axios.post("https://api.mail.tm/token", {
    address,
    password,
  });
  return { address, password, token: tokenRes.data.token };
}

async function waitForMailTmCode(tempMail, maxRetries = 20, intervalMs = 5000) {
  for (let i = 0; i < maxRetries; i++) {
    log(`   ⏳ Chờ email code... (${i + 1}/${maxRetries})`);
    await sleep(intervalMs);
    const res = await axios.get("https://api.mail.tm/messages?page=1", {
      headers: { Authorization: `Bearer ${tempMail.token}` },
    });
    for (const msg of res.data["hydra:member"] || []) {
      const msgRes = await axios.get(`https://api.mail.tm/messages/${msg.id}`, {
        headers: { Authorization: `Bearer ${tempMail.token}` },
      });
      const body = msgRes.data.text || msgRes.data.html || "";
      const match = body.match(/\b(\d{6})\b/);
      if (match) return match[1];
    }
  }
  throw new Error("Không nhận được code từ mail.tm");
}

// ─────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────
async function typeHuman(page, selector, text) {
  await page.waitForSelector(selector, { visible: true, timeout: 30000 });
  await page.click(selector, { clickCount: 3 });
  await sleep(300);
  for (const char of text)
    await page.type(selector, char, { delay: 70 + Math.random() * 80 });
}

async function clickByText(page, text) {
  await page.evaluate((txt) => {
    const all = document.querySelectorAll(
      "scale-button, button, a, span, scale-link",
    );
    for (const el of all) {
      if (el.textContent?.trim().includes(txt)) {
        el.click();
        return;
      }
    }
  }, text);
  await sleep(2000);
}

async function clickScaleButtonByText(page, text) {
  await page.evaluate((txt) => {
    for (const btn of document.querySelectorAll("scale-button")) {
      if (btn.textContent?.trim().includes(txt)) {
        const inner = btn.shadowRoot?.querySelector("button");
        if (inner) {
          inner.click();
          return;
        }
        btn.click();
        return;
      }
    }
  }, text);
  await sleep(2000);
}

async function waitForText(page, text, timeout = 15000) {
  await page.waitForFunction(
    (txt) => document.body.innerText.includes(txt),
    { timeout },
    text,
  );
}

async function waitForNewPage(browser, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Timeout tab mới")),
      timeout,
    );
    browser.once("targetcreated", async (target) => {
      clearTimeout(timer);
      resolve(await target.page());
    });
  });
}

async function handleCookieDialog(page) {
  try {
    await page.waitForSelector(
      ".sp_choice_type_13, .sp_choice_type_11, button[title='Nur erforderliche'], button[title='Allem zustimmen']",
      { visible: true, timeout: 6000 },
    );
    await page.evaluate(() => {
      const r = document.querySelector(
        ".sp_choice_type_13, button[title='Nur erforderliche']",
      );
      if (r) {
        r.click();
        return;
      }
      document
        .querySelector(".sp_choice_type_11, button[title='Allem zustimmen']")
        ?.click();
    });
    log(`   ✅ Cookie dialog OK`);
    await sleep(2000);
  } catch (_) {
    log(`   ℹ️ Không có cookie dialog`);
  }
}

// ═════════════════════════════════════════════════════════════════════
// ★ ALIAS DELETE — port từ t-online.js
// ═════════════════════════════════════════════════════════════════════
const ACCOUNT_DETAILS_URL = "https://email.t-online.de/pr?a=accountdetails";

async function gotoAliasPage(page) {
  log(`   ℹ️ Navigate đến trang alias`);
  await page.goto(ACCOUNT_DETAILS_URL, {
    waitUntil: "networkidle2",
    timeout: 30000,
  });
  await sleep(2000);

  const clicked = await page.evaluate(() => {
    for (const a of document.querySelectorAll("a")) {
      if (a.textContent && a.textContent.includes("Zusätzliche Adressen")) {
        a.click();
        return true;
      }
    }
    return false;
  });

  if (clicked) {
    log(`   ✅ Bấm Zusätzliche Adressen`);
  } else {
    log(`   ⚠️ Không tìm thấy link Zusätzliche Adressen`);
  }
  await sleep(2500);

  try {
    await page.waitForSelector("#additionalaliasesNormalContainer", {
      timeout: 15000,
    });
    log(`   ✅ Alias container loaded`);
  } catch {
    log(`   ⚠️ Alias container không xuất hiện`);
  }
  await sleep(1500);
}

async function listCurrentAliases(page) {
  return page.evaluate(() => {
    const rows = Array.from(
      document.querySelectorAll(
        "#email-address-additionalaliases-table tr.listTableRow",
      ),
    );
    return rows.map((r) => {
      const local = r.getAttribute("data-alias-row") || "";
      const domain = r.getAttribute("data-domainpart-row") || "";
      return { local, domain, full: `${local}${domain}` };
    });
  });
}

async function closeAllDialogs(page) {
  await page
    .evaluate(() => {
      const dialogs = Array.from(document.querySelectorAll(".masterdialog"));
      for (const d of dialogs) {
        if (d.offsetParent === null) continue;
        const closeBtn = d.querySelector("#closeBtn");
        if (closeBtn && closeBtn.offsetParent !== null) {
          closeBtn.click();
          continue;
        }
        const abbrechen = Array.from(d.querySelectorAll("scale-button")).find(
          (b) => b.getAttribute("label") === "Abbrechen",
        );
        if (abbrechen) {
          abbrechen.click();
          continue;
        }
      }
    })
    .catch(() => {});
  await sleep(800);
}

async function deleteSingleAlias(page, aliasLocal) {
  log(`   🗑 Xóa alias: ${aliasLocal}`);

  const clicked = await page.evaluate((alias) => {
    const link = document.querySelector(
      `a.action-delete[data-alias="${alias}"]`,
    );
    if (!link) return false;
    link.click();
    return true;
  }, aliasLocal);

  if (!clicked) {
    log(`   ⚠️ Không tìm thấy delete link cho ${aliasLocal}`);
    return { ok: false, reason: "not_found" };
  }
  await sleep(1200);

  // Dialog 1
  try {
    await page.waitForSelector(
      ".prefs-inboxsettings-address-deletealias-dialog",
      { timeout: 7000 },
    );
  } catch {
    log(`   ⚠️ Dialog xác nhận xóa không xuất hiện`);
    await closeAllDialogs(page);
    return { ok: false, reason: "no_confirm_dialog" };
  }
  await sleep(600);

  const confirmed = await page.evaluate(() => {
    const dlg = document.querySelector(
      ".prefs-inboxsettings-address-deletealias-dialog",
    );
    if (!dlg) return false;
    const btn = dlg.querySelector(
      'scale-button[data-iid="right-dialogbutton"]',
    );
    if (!btn) return false;
    btn.click();
    const inner = btn.shadowRoot?.querySelector("button");
    if (inner) inner.click();
    return true;
  });

  if (!confirmed) {
    log(`   ⚠️ Không bấm được Löschen ở dialog 1`);
    await closeAllDialogs(page);
    return { ok: false, reason: "confirm_click_failed" };
  }
  log(`   ✅ Bấm Löschen dialog 1`);
  await sleep(1200);

  // Dialog 2 (Ja)
  let hasDialog2 = false;
  try {
    await page.waitForSelector(".lockAliasDialog", { timeout: 7000 });
    hasDialog2 = true;
  } catch {
    log(`   ℹ️ Không có dialog xác nhận thứ 2`);
  }

  if (hasDialog2) {
    await sleep(600);
    const jaClicked = await page.evaluate(() => {
      const dlg = document.querySelector(".lockAliasDialog");
      if (!dlg) return false;
      const btn =
        dlg.querySelector('scale-button[aria-label="Ja"]') ||
        dlg.querySelector('scale-button[data-iid="right-dialogbutton"]');
      if (!btn) return false;
      btn.click();
      const inner = btn.shadowRoot?.querySelector("button");
      if (inner) inner.click();
      return true;
    });

    if (!jaClicked) {
      log(`   ⚠️ Không bấm được Ja ở dialog 2`);
      await closeAllDialogs(page);
      return { ok: false, reason: "ja_click_failed" };
    }
    log(`   ✅ Bấm Ja dialog 2`);
    await sleep(800);
  }

  await sleep(2000);
  log(`   ✅ Đã xóa: ${aliasLocal}`);
  return { ok: true };
}

/**
 * Xóa TOÀN BỘ alias hiện có trên acc.
 * Mỗi lần xóa xong, navigate lại để dialog "restart" không che mất link xóa con tiếp theo.
 */
async function cleanAllAliases(activePage) {
  log(`\n📋 CLEAN: Xóa toàn bộ alias cũ`);
  await gotoAliasPage(activePage);

  const aliases = await listCurrentAliases(activePage);
  if (aliases.length === 0) {
    log(`   ℹ️ Không có alias nào để xóa`);
    return { deleted: 0, failed: 0 };
  }

  log(`   📋 Tìm thấy ${aliases.length} alias cần xóa`);
  aliases.forEach((a, i) => log(`      [${i + 1}] ${a.full}`));

  let deleted = 0;
  let failed = 0;
  for (let i = 0; i < aliases.length; i++) {
    const alias = aliases[i];
    log(`   [${i + 1}/${aliases.length}] Đang xóa ${alias.full}`);

    if (i > 0) {
      await gotoAliasPage(activePage);
    }

    const r = await deleteSingleAlias(activePage, alias.local);
    if (r.ok) {
      deleted++;
    } else {
      failed++;
      log(`   ⚠️ Fail xóa ${alias.local}: ${r.reason}`);
    }
    await sleep(1500);
  }

  log(`   ✅ Clean done: ${deleted} deleted / ${failed} failed`);
  return { deleted, failed };
}

// ─────────────────────────────────────────
// LOGIN
// ─────────────────────────────────────────
async function doLogin(browser, page, email, pass) {
  log(`\n📋 Đăng nhập: ${email}`);

  const client = await page.target().createCDPSession();
  await client.send("Network.clearBrowserCookies");
  await client.send("Network.clearBrowserCache");

  await page.goto("https://www.t-online.de/", {
    waitUntil: "networkidle2",
    timeout: 30000,
  });
  await sleep(2000);

  const newPagePromise = waitForNewPage(browser, 15000);
  await page.evaluate(() => {
    document.querySelector("[data-testid='EMail.LoginButton']")?.click();
  });
  log(`   Bấm E-Mail Login`);

  let loginPage;
  try {
    loginPage = await newPagePromise;
    if (USE_PROXY)
      await loginPage.authenticate({
        username: PROXY_USER,
        password: PROXY_PASS,
      });
    await loginPage.waitForNavigation({
      waitUntil: "networkidle2",
      timeout: 30000,
    });
    log(`   ✅ Tab login: ${loginPage.url()}`);
  } catch (_) {
    log(`   ℹ️ Dùng trang hiện tại`);
    loginPage = page;
  }

  await loginPage.waitForSelector("input[name='pw_usr']", {
    visible: true,
    timeout: 20000,
  });
  await typeHuman(loginPage, "input[name='pw_usr']", email);
  await sleep(500);
  await loginPage.evaluate(() => {
    document.querySelector("button[name='pw_submit']")?.click();
  });
  log(`   Bấm submit email`);
  await sleep(2000);

  await loginPage.waitForSelector("input[name='pw_pwd']", {
    visible: true,
    timeout: 15000,
  });
  await typeHuman(loginPage, "input[name='pw_pwd']", pass);
  await sleep(500);
  await loginPage.evaluate(() => {
    document.querySelector("button[name='pw_submit']")?.click();
  });
  log(`   ✅ Submit login`);
  await sleep(5000);

  const allPages = await browser.pages();
  const activePage =
    allPages.find(
      (p) =>
        p.url().includes("t-online.de") && !p.url().includes("accounts.login"),
    ) || allPages[allPages.length - 1];

  await activePage
    .waitForNavigation({ waitUntil: "networkidle2", timeout: 15000 })
    .catch(() => {});
  log(`   ✅ Active: ${activePage.url()}`);
  await sleep(2000);

  return activePage;
}

// ─────────────────────────────────────────
// SETUP IMAP PASSWORD
// ─────────────────────────────────────────
async function setupImap(activePage, imapPass) {
  log(`\n📋 IMAP: Tạo password`);

  await activePage.goto("https://email.t-online.de/pr?a=accountdetails", {
    waitUntil: "networkidle2",
    timeout: 30000,
  });
  await sleep(5000);
  await handleCookieDialog(activePage);

  await activePage.goto(
    "https://email.t-online.de/pr?a=passwords.emailpassword",
    {
      waitUntil: "networkidle2",
      timeout: 40000,
    },
  );
  await sleep(2000);
  log(`   ✅ Trang passwords`);

  await activePage.evaluate(() => {
    document
      .querySelector(
        "scale-button[data-l_mouse_cl='PrefsContentHandler.Passwordsemailpassword::changePasswordLinkClick']",
      )
      ?.click();
  });
  log(`   Bấm Passwort anlegen`);
  await sleep(2000);

  await activePage.waitForFunction(
    () =>
      document.querySelector("h1")?.textContent?.includes("Passwort vergeben"),
    { timeout: 15000 },
  );
  log(`   ✅ Trang Passwort vergeben`);
  await sleep(1000);

  await typeHuman(activePage, "input[name='password']", imapPass);
  await sleep(500);
  await typeHuman(activePage, "input[name='passwordConfirmation']", imapPass);
  await sleep(500);

  await activePage.evaluate(() => {
    const btn = document.querySelector("scale-button#submit-change-pw");
    if (btn) {
      const inner = btn.shadowRoot?.querySelector("button");
      if (inner) {
        inner.click();
        return;
      }
      btn.click();
      return;
    }
    document.querySelector("button[part*='primary']")?.click();
  });
  log(`   Bấm Speichern`);
  await sleep(3000);

  await activePage
    .waitForFunction(
      () => window.location.href.includes("passwords.emailpassword"),
      { timeout: 10000 },
    )
    .catch(() => {});
  await sleep(2000);
  log(`   ✅ IMAP password xong`);
}

// ─────────────────────────────────────────
// HANDLE VERVOLLSTÄNDIGEN (ngoại lệ 2FA)
// ─────────────────────────────────────────
async function handleVervollstaendigenFlow(activePage) {
  await activePage.evaluate(() => {
    const btn = document.querySelector("scale-button#submit-abort");
    btn?.shadowRoot?.querySelector("button")?.click() ?? btn?.click();
  });
  log(`   Bấm "Daten ergänzen"`);
  await sleep(2000);

  await activePage.waitForFunction(
    () =>
      document.body.innerText.includes(
        "Mehr Sicherheit für Ihren Telekom Login",
      ),
    { timeout: 30000 },
  );
  await sleep(1500);

  await activePage.evaluate(() => {
    const btn = document.querySelector("scale-button#continue-button");
    btn?.shadowRoot?.querySelector("button")?.click() ?? btn?.click();
  });
  log(`   Bấm "Telekom Login ergänzen"`);
  await sleep(2000);

  await activePage.waitForFunction(
    () => document.body.innerText.includes("Benutzername hinzufügen"),
    { timeout: 30000 },
  );
  await sleep(1500);

  const tempMail = await getMailTmAddress();
  log(`   📧 Email tạm: ${tempMail.address}`);

  await activePage.evaluate((email) => {
    const input =
      document.querySelector("input#input-text-field-0") ||
      document.querySelector("scale-text-field#extmail input");
    if (input) {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      ).set;
      setter.call(input, email);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }, tempMail.address);
  await sleep(1000);

  await activePage.evaluate(() => {
    const btn = document.querySelector("scale-button#submitButton");
    btn?.shadowRoot?.querySelector("button")?.click() ?? btn?.click();
  });
  log(`   Bấm "Weiter"`);
  await sleep(3000);

  await activePage.waitForFunction(
    () => document.body.innerText.includes("E-Mail erhalten?"),
    { timeout: 30000 },
  );

  const verifyCode = await waitForMailTmCode(tempMail);
  log(`   📨 Code: ${verifyCode}`);

  await activePage.evaluate((code) => {
    const input =
      document.querySelector("input#input-text-field-1") ||
      document.querySelector("scale-text-field#pin input");
    if (input) {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      ).set;
      setter.call(input, code);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }, verifyCode);
  await sleep(1000);

  await activePage.evaluate(() => {
    for (const btn of document.querySelectorAll("scale-button")) {
      const inner = btn.shadowRoot?.querySelector("button");
      const text = inner?.textContent?.trim() || btn.textContent?.trim();
      if (text?.includes("Weiter") || text?.includes("Bestätigen")) {
        inner?.click() ?? btn.click();
        return;
      }
    }
  });
  await sleep(3000);

  await activePage.waitForFunction(
    () =>
      window.location.href.includes("account-completion/success") ||
      document.body.innerText.includes("Ihr Telekom Login ist eingerichtet"),
    { timeout: 30000 },
  );
  await sleep(1500);

  await activePage.evaluate(() => {
    const btn = document.querySelector("scale-button#continue");
    btn?.shadowRoot?.querySelector("button")?.click() ?? btn?.click();
  });
  log(`   Bấm Fortfahren`);
  await sleep(3000);

  await activePage.waitForFunction(
    () => window.location.href.includes("totp/setup"),
    { timeout: 30000 },
  );
  log(`   ✅ Redirect về totp/setup`);
  return tempMail;
}

// ─────────────────────────────────────────
// SETUP 2FA
// ─────────────────────────────────────────
async function setup2FA(email, password, secAnswer, imapPass, activePage) {
  log(`\n📋 2FA: Setup`);

  await activePage.goto("https://email.t-online.de/pr?a=accountdetails", {
    waitUntil: "networkidle2",
    timeout: 30000,
  });
  await sleep(2000);

  await activePage.evaluate(() => {
    for (const a of document.querySelectorAll("a"))
      if (a.textContent?.includes("Zusätzliche Adressen")) {
        a.click();
        return;
      }
  });
  log(`   Bấm Zusätzliche Adressen`);
  await sleep(2000);

  await activePage.evaluate(() => {
    document.querySelector(".add-alias-address-link-header")?.click();
  });
  log(`   Bấm Neue E-Mail-Adresse anlegen`);
  await sleep(2000);

  await clickByText(activePage, "Faktor bestätigen");
  log(`   Bấm Faktor bestätigen`);
  await sleep(3000);

  await activePage.waitForFunction(
    () => document.body.innerText.includes("Mehr-Faktor"),
    { timeout: 30000 },
  );
  log(`   ✅ Trang MFA`);
  await sleep(1500);

  await clickByText(activePage, "Jetzt einrichten");
  log(`   Bấm Jetzt einrichten`);
  await sleep(2000);

  await activePage.evaluate(() => {
    for (const card of document.querySelectorAll(".am_card__body"))
      if (card.textContent?.includes("Bestätigungscode per App")) {
        card.click();
        return;
      }
  });
  log(`   Chọn Bestätigungscode per App`);
  await sleep(2000);

  // Kiểm tra ngoại lệ Vervollständigen
  const isVervoll = await activePage.evaluate(() =>
    document.body.innerText.includes("Vervollständigen Sie Ihre Daten"),
  );
  if (isVervoll) {
    log(`   ⚠️ Ngoại lệ Vervollständigen → xử lý...`);
    await handleVervollstaendigenFlow(activePage);
    log(`   ✅ Xong ngoại lệ`);
    await sleep(2000);
  }

  await activePage.waitForFunction(
    () => window.location.href.includes("totp/setup"),
    { timeout: 30000 },
  );
  log(`   ✅ Trang TOTP setup`);
  await sleep(2000);

  await activePage.evaluate(() => {
    for (const el of document.querySelectorAll("scale-link, a, span, button"))
      if (el.textContent?.includes("manuell eingeben")) {
        el.click();
        return;
      }
  });
  log(`   Bấm manuell eingeben`);
  await sleep(2000);

  // Lấy 2FA secret
  const twoFaSecret = await activePage.evaluate(() => {
    for (const el of document.querySelectorAll("div, span, p, code")) {
      const text = el.textContent.trim().replace(/\s/g, "");
      if (/^[A-Z2-7]{32}$/.test(text)) return text;
    }
    return null;
  });
  if (!twoFaSecret) throw new Error("Không lấy được 2FA secret");
  log(`   🔑 Secret: ${twoFaSecret}`);
  save2FAPending(email, password, secAnswer, imapPass, twoFaSecret);

  const token = await get2FAToken(twoFaSecret);
  log(`   🔑 Token: ${token}`);

  await typeHuman(activePage, "input[name='pin']", token);
  await sleep(500);

  await clickScaleButtonByText(activePage, "Weiter");
  await sleep(3000);

  await activePage.evaluate(() => {
    const btn = document.querySelector("scale-button#submit-save");
    if (btn) {
      const inner = btn.shadowRoot?.querySelector("button");
      if (inner) {
        inner.click();
        return;
      }
      btn.click();
    }
  });
  log(`   Bấm Speichern`);
  await sleep(3000);

  await waitForText(
    activePage,
    "Mehr-Faktor-Authentifizierung eingerichtet",
    30000,
  );
  log(`   ✅ 2FA xong`);
  await sleep(3000);

  await activePage.evaluate(() => {
    const btn = document.querySelector("scale-button#submit-next");
    if (btn) {
      const inner = btn.shadowRoot?.querySelector("button");
      if (inner) {
        inner.click();
        return;
      }
      btn.click();
    }
  });
  log(`   Bấm Fortfahren`);
  await sleep(2000);

  return twoFaSecret;
}

// ─────────────────────────────────────────
// XỬ LÝ 1 ACC
// ─────────────────────────────────────────
async function processAccount(acc) {
  const { email, pass, answerCode, raw } = acc;
  const imapPass = randomPassword();

  log(`\n${"=".repeat(55)}`);
  log(`🚀 Xử lý: ${email}`);
  log(
    `   IMAP: ${ENABLE_IMAP} | CLEAN_ALIAS: ${ENABLE_CLEAN_ALIAS} | 2FA: ${ENABLE_2FA}`,
  );

  const browser = await puppeteer.launch({
    headless: BROWSER_HEADLESS,
    args: [
      ...(USE_PROXY
        ? [`--proxy-server=http://${PROXY_HOST}:${PROXY_PORT}`]
        : []),
      ...(USE_9PROXY ? [`--proxy-server=http://${PROXY_9PROXY}`] : []),
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-blink-features=AutomationControlled",
      "--disable-infobars",
      "--window-size=1366,768",
      "--lang=de-DE,de",
    ],
    defaultViewport: { width: 1366, height: 768 },
  });

  const page = await browser.newPage();
  if (USE_PROXY)
    await page.authenticate({ username: PROXY_USER, password: PROXY_PASS });
  await page.setExtraHTTPHeaders({ "Accept-Language": "de-DE,de;q=0.9" });
  await page.setUserAgent(
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
  );
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    Object.defineProperty(navigator, "languages", {
      get: () => ["de-DE", "de", "en-US", "en"],
    });
    Object.defineProperty(navigator, "platform", { get: () => "Win32" });
    window.chrome = { runtime: {} };
  });
  await page.emulateTimezone("Europe/Berlin");

  try {
    // ── Đăng nhập ─────────────────────────────────────
    const activePage = await doLogin(browser, page, email, pass);

    // ── IMAP ─────────────────────────────────────────
    let imapPassFinal = "N/A";
    if (ENABLE_IMAP) {
      await setupImap(activePage, imapPass);
      imapPassFinal = imapPass;
      saveImapDone(email, pass, imapPassFinal, answerCode);
      log(`   🔑 IMAP Pass: ${imapPass}`);
    }

    // ── ★ CLEAN ALIAS — xóa toàn bộ alias cũ ─────────
    if (ENABLE_CLEAN_ALIAS) {
      try {
        const cleanResult = await cleanAllAliases(activePage);
        log(
          `   ✅ Clean alias: ${cleanResult.deleted} deleted / ${cleanResult.failed} failed`,
        );
      } catch (e) {
        // Không throw để vẫn cho 2FA chạy tiếp — clean alias là "best effort"
        log(`   ⚠️ Clean alias error (continuing): ${e.message}`);
      }
    }

    // ── 2FA ──────────────────────────────────────────
    let twoFaSecret = "N/A";
    if (ENABLE_2FA) {
      twoFaSecret = await setup2FA(
        email,
        pass,
        answerCode,
        imapPassFinal,
        activePage,
      );
      save2FADone(email, pass, twoFaSecret, imapPassFinal, answerCode);
      remove2FAPending(email);
      log(`   🔑 2FA Secret: ${twoFaSecret}`);
    }

    // ── Output final ─────────────────────────────────
    saveOutput(email, pass, twoFaSecret, imapPassFinal, answerCode);
    removeFromInput(raw);

    log(`\n🎉 XONG: ${email}`);
    return true;
  } catch (e) {
    log(`❌ Lỗi ${email}: ${e.message}`);
    saveFailed(raw);
    removeFromInput(raw);
    return false;
  } finally {
    log(`🔒 Đóng browser`);
    await browser.close();
    await sleep(3000);
  }
}

// ─────────────────────────────────────────
// MAIN
// ─────────────────────────────────────────
async function main() {
  log(`🚀 Setup IMAP + Clean Alias + 2FA cho acc có sẵn`);
  log(`   Input  : ${INPUT_FILE}  (mail|pass|answerCode)`);
  log(`   Output : ${OUTPUT_FILE} (mail|pass|2fa|imapPass|answerCode)`);
  log(`   Failed : ${FAILED_FILE}`);
  log(
    `   IMAP: ${ENABLE_IMAP} | CLEAN_ALIAS: ${ENABLE_CLEAN_ALIAS} | 2FA: ${ENABLE_2FA}`,
  );
  log(`${"=".repeat(55)}`);

  const accounts = loadInputAccounts();
  if (accounts.length === 0) {
    log(`❌ Không có acc nào trong ${INPUT_FILE}`);
    log(`   Format: mail|pass|answerCode`);
    log(`   VD: weber.max7713@t-online.de|XJVOrwm1WQeq7y#H98|647477`);
    return;
  }

  log(`📋 Có ${accounts.length} acc cần xử lý`);

  let success = 0,
    fail = 0;
  for (const acc of accounts) {
    const ok = await processAccount(acc);
    ok ? success++ : fail++;
    log(
      `\n📊 Thành công: ${success} | Thất bại: ${fail} | Còn lại: ${accounts.length - success - fail}`,
    );
    if (accounts.indexOf(acc) < accounts.length - 1) {
      log(`⏸️ Nghỉ 10 giây...`);
      await sleep(10000);
    }
  }

  log(`\n🏁 HOÀN TẤT! Thành công: ${success} | Thất bại: ${fail}`);
}

main().catch(console.error);
