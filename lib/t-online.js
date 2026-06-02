"use strict";

const https = require("https");
const { delay, randomDelay, log } = require("./utils");

// ════════════════════════════════════════════════════════════════════
// CONSTANTS
// ════════════════════════════════════════════════════════════════════
const ACCOUNT_DETAILS_URL = "https://email.t-online.de/pr?a=accountdetails";
const MAX_ALIASES_PER_ACCOUNT = 10;
// Số lần fail liên tiếp tối đa trước khi tuyên bố rate-limit / acc bị block alias
const RATE_LIMIT_THRESHOLD = 5;
const IG_ROTATE_EVERY_N_ACCOUNTS = 5;
// ════════════════════════════════════════════════════════════════════
// CUSTOM ERROR
// ════════════════════════════════════════════════════════════════════
class AliasRateLimitError extends Error {
  constructor(consecutiveFails) {
    super(
      `Alias rate-limited / blocked after ${consecutiveFails} consecutive failures`,
    );
    this.name = "AliasRateLimitError";
    this.consecutiveFails = consecutiveFails;
  }
}

// ════════════════════════════════════════════════════════════════════
// 2FA TOKEN
// ════════════════════════════════════════════════════════════════════
function get2FAToken(secret, apiUrl = "https://2fa.live/tok") {
  const cleanSecret = (secret || "").replace(/\s+/g, "");
  const url = `${apiUrl}/${cleanSecret}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("2FA API timeout")), 10000);
    https
      .get(url, (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          clearTimeout(timer);
          try {
            const token = JSON.parse(data).token;
            if (!token) return reject(new Error(`No token: ${data}`));
            resolve(token);
          } catch (e) {
            reject(new Error(`Invalid 2FA: ${data}`));
          }
        });
      })
      .on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
  });
}

// ════════════════════════════════════════════════════════════════════
// HELPERS
// ════════════════════════════════════════════════════════════════════
async function typeHumanT(page, selector, text, baseDelay = 60) {
  await page.click(selector);
  await randomDelay(150, 350);
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (el) {
      el.focus();
      el.value = "";
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }, selector);
  await randomDelay(120, 250);
  for (const ch of text) {
    await page.keyboard.type(ch, {
      delay: baseDelay + Math.floor(Math.random() * 60),
    });
  }
}

function waitForNewPage(browser, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Timeout waiting for new tab")),
      timeout,
    );
    browser.once("targetcreated", async (target) => {
      clearTimeout(timer);
      try {
        const p = await target.page();
        resolve(p);
      } catch (e) {
        reject(e);
      }
    });
  });
}

function localPart(email) {
  return String(email || "")
    .split("@")[0]
    .trim();
}

function buildAlias(local, domain = "t-online.de") {
  return `${local}@${domain}`;
}

// ════════════════════════════════════════════════════════════════════
// LOGIN T-ONLINE
// ════════════════════════════════════════════════════════════════════
async function loginTOnline(
  browser,
  page,
  mainEmail,
  mainPass,
  totpSecret,
  config,
) {
  log.divider(`T-Online Login: ${mainEmail}`);

  try {
    const client = await page.target().createCDPSession();
    await client.send("Network.clearBrowserCookies");
    await client.send("Network.clearBrowserCache");
  } catch {}

  await page.goto("https://www.t-online.de/", {
    waitUntil: "networkidle2",
    timeout: 30000,
  });
  await delay(2000);

  // Dismiss consent banner trên trang chủ T-Online (nếu có)
  await dismissTOnlineConsent(page).catch(() => {});

  const newPagePromise = waitForNewPage(browser, 15000);
  await page.evaluate(() => {
    document.querySelector("[data-testid='EMail.LoginButton']")?.click();
  });
  log.info("Clicked E-Mail Login");

  let loginPage;
  try {
    loginPage = await newPagePromise;
    if (config?.PROXY?.enabled && config?.PROXY?.address) {
      const parts = config.PROXY.address.split(":");
      if (parts.length === 4) {
        await loginPage
          .authenticate({ username: parts[2], password: parts[3] })
          .catch(() => {});
      }
    }
    await loginPage
      .waitForNavigation({ waitUntil: "networkidle2", timeout: 30000 })
      .catch(() => {});
    log.ok(`Login tab: ${loginPage.url()}`);
  } catch {
    log.info("Using current tab for login");
    loginPage = page;
  }

  // ── KEY FIX 1: Force tab to front + viewport active ──────────────────
  try {
    await loginPage.bringToFront();
  } catch {}
  await delay(500);

  // ── KEY FIX 2: Dismiss consent on login page nếu có ──────────────────
  await dismissTOnlineConsent(loginPage).catch(() => {});

  // ── EMAIL: chờ visible + focus + type, retry nếu rỗng ────────────────
  await typeIntoStableInput(
    loginPage,
    "input[name='pw_usr']",
    mainEmail,
    "email",
  );
  await delay(500);

  await loginPage.evaluate(() => {
    document.querySelector("button[name='pw_submit']")?.click();
  });
  log.info("Submitted email");
  await delay(2500);

  // Tab có thể bị mất focus sau navigation
  try {
    await loginPage.bringToFront();
  } catch {}

  // ── PASSWORD ─────────────────────────────────────────────────────────
  await typeIntoStableInput(
    loginPage,
    "input[name='pw_pwd']",
    mainPass,
    "password",
  );
  await delay(500);

  await loginPage.evaluate(() => {
    document.querySelector("button[name='pw_submit']")?.click();
  });
  log.ok("Submitted password");
  await delay(5000);

  await handle2FAIfNeeded(loginPage, totpSecret, config);

  // ★ Tìm email page — đợi tới 20s nếu chưa load xong
  let activePage = null;
  const startWait = Date.now();
  while (Date.now() - startWait < 20000) {
    const allPages = await browser.pages();

    // Ưu tiên 1: page có URL email.t-online.de
    activePage = allPages.find((p) => {
      const u = p.url();
      return (
        u.includes("email.t-online.de/pr") ||
        u.includes("email.t-online.de/em") ||
        u.includes("email.t-online.de/?folder=")
      );
    });

    if (activePage) {
      log.ok(`Email page found: ${activePage.url().slice(0, 80)}`);
      break;
    }

    // Ưu tiên 2: page nào có "email.t-online.de" trong URL (đang load)
    activePage = allPages.find((p) => p.url().includes("email.t-online.de"));
    if (activePage) {
      log.info(`Email page loading: ${activePage.url().slice(0, 80)} — wait`);
      await activePage
        .waitForNavigation({ waitUntil: "networkidle2", timeout: 10000 })
        .catch(() => {});
      // Re-check sau navigation
      const finalUrl = activePage.url();
      if (
        finalUrl.includes("email.t-online.de/pr") ||
        finalUrl.includes("email.t-online.de/em") ||
        finalUrl.includes("email.t-online.de/?folder=")
      ) {
        log.ok(`Email page loaded: ${finalUrl.slice(0, 80)}`);
        break;
      }
    }

    // Chưa có email page → click vào "E-Mail" link từ homepage nếu có
    const homepage = allPages.find((p) =>
      p.url().startsWith("https://www.t-online.de"),
    );
    if (homepage) {
      log.info("Trying to click E-Mail link from homepage");
      try {
        await homepage.bringToFront();
        const clicked = await homepage.evaluate(() => {
          // Tìm link tới email page
          const links = Array.from(document.querySelectorAll("a"));
          for (const a of links) {
            const href = a.href || "";
            if (
              href.includes("email.t-online.de") ||
              a.getAttribute("data-testid") === "EMail.LoginButton"
            ) {
              a.click();
              return true;
            }
          }
          // Fallback: tìm button có data-testid email
          const btn = document.querySelector(
            "[data-testid='EMail.LoginButton']",
          );
          if (btn) {
            btn.click();
            return true;
          }
          return false;
        });
        if (clicked) {
          log.info("Clicked E-Mail link — wait for page");
          await delay(3000);
        }
      } catch (_) {}
    }

    await delay(2000);
  }

  if (!activePage || !activePage.url().includes("email.t-online.de")) {
    // Final fallback: log all pages
    const allPages = await browser.pages();
    const urls = allPages.map((p) => p.url()).join(" | ");
    log.err(`Cannot find email page. All tabs: ${urls}`);
    // Trả về page cuối (sẽ fail verify ở caller)
    activePage = allPages[allPages.length - 1];
  }

  try {
    await activePage.bringToFront();
  } catch {}
  log.ok(`Active page: ${activePage.url().slice(0, 80)}`);
  await delay(2000);

  return activePage;
}

/**
 * Type vào input ổn định: focus → clear → type → verify → retry nếu rỗng.
 * Fallback set value qua evaluate nếu type fail 3 lần.
 */
async function typeIntoStableInput(page, selector, value, label) {
  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    log.info(`type ${label} (attempt ${attempt}/${MAX_ATTEMPTS})`);

    // 1. Đợi input visible
    try {
      await page.waitForSelector(selector, {
        visible: true,
        timeout: 15000,
      });
    } catch (e) {
      throw new Error(`${label} input not visible: ${e.message}`);
    }

    // 2. Đợi input thật sự interactable (không bị overlay đè)
    await page
      .waitForFunction(
        (sel) => {
          const el = document.querySelector(sel);
          if (!el) return false;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
          // Check overlay đè
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const top = document.elementFromPoint(cx, cy);
          if (!top) return false;
          // Top element phải là input hoặc nằm trong input (label wrapper)
          return top === el || el.contains(top) || top.contains(el);
        },
        { timeout: 8000 },
        selector,
      )
      .catch(() => {});

    // 3. Click vào input để focus (3 lần để select all nếu có giá trị cũ)
    try {
      await page.click(selector, { clickCount: 3 });
    } catch (e) {
      log.warn(`click ${label} fail: ${e.message}`);
    }
    await delay(150);

    // 4. Clear value cũ (key Backspace + clear via evaluate)
    await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (el) {
        el.value = "";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }, selector);
    await delay(100);

    // 5. Type với delay (human-like, đảm bảo từng phím)
    try {
      await page.type(selector, value, { delay: 80 });
    } catch (e) {
      log.warn(`type ${label} threw: ${e.message}`);
    }
    await delay(300);

    // 6. Verify giá trị đã vào
    const actual = await page.$eval(selector, (el) => el.value).catch(() => "");

    if (actual === value) {
      log.ok(`${label} entered OK (length=${actual.length})`);
      return true;
    }

    log.warn(
      `${label} value mismatch: expected="${value.slice(0, 3)}..." got="${actual.slice(0, 10)}" len=${actual.length}`,
    );

    if (attempt < MAX_ATTEMPTS) {
      // Bring to front lần nữa (focus có thể bị mất)
      try {
        await page.bringToFront();
      } catch {}
      await delay(800);
    }
  }

  // Fallback cuối: set value qua evaluate + dispatch events
  log.warn(`${label} type retry exhausted, fallback set value via evaluate`);
  const fallbackOk = await page
    .evaluate(
      (sel, val) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        // React/Angular cần native setter để trigger update
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          "value",
        ).set;
        setter.call(el, val);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        el.dispatchEvent(new Event("blur", { bubbles: true }));
        return el.value === val;
      },
      selector,
      value,
    )
    .catch(() => false);

  if (!fallbackOk) {
    throw new Error(`Cannot type ${label} into ${selector}`);
  }
  log.ok(`${label} entered via fallback`);
  return true;
}

/**
 * Dismiss T-Online consent banner (nếu có).
 * Banner thường có nút "Akzeptieren" / "Alle akzeptieren" / "Zustimmen".
 */
async function dismissTOnlineConsent(page) {
  return await page
    .evaluate(() => {
      const TEXTS = [
        "Akzeptieren",
        "Alle akzeptieren",
        "Alle Cookies akzeptieren",
        "Zustimmen",
        "Accept all",
        "Accept All",
        "Einverstanden",
      ];
      const candidates = [
        ...document.querySelectorAll("button"),
        ...document.querySelectorAll('[role="button"]'),
        ...document.querySelectorAll("a"),
      ];
      for (const el of candidates) {
        const txt = (el.innerText || el.textContent || "").trim();
        if (!TEXTS.some((t) => txt === t || txt.includes(t))) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        el.click();
        return txt;
      }
      // Iframe consent (TCF)
      const iframe = document.querySelector(
        'iframe[id*="sp_message"], iframe[id*="consent"], iframe[title*="onsent" i]',
      );
      if (iframe) return "iframe-detected";
      return null;
    })
    .catch(() => null);
}

/**
 * Dismiss T-Online Sourcepoint cookie dialog (#notice với "Allem zustimmen").
 * Dialog này hay xuất hiện ~8s sau khi vào /pr?a=accountdetails và che mất form add mail.
 * Có thể nằm trong iframe hoặc main page.
 */
async function dismissTOnlineCookieNotice(page, maxWaitMs = 8000) {
  log.info("Waiting for cookie notice (max 8s)...");
  const start = Date.now();

  while (Date.now() - start < maxWaitMs) {
    // Try main page trước
    const mainResult = await page
      .evaluate(() => {
        // Method 1: button class sp_choice_type_11 (accept all)
        let btn = document.querySelector("button.sp_choice_type_11");
        if (btn) {
          btn.click();
          return "main:sp_choice_type_11";
        }
        // Method 2: aria-label / title "Allem zustimmen"
        btn =
          document.querySelector('button[aria-label="Allem zustimmen"]') ||
          document.querySelector('button[title="Allem zustimmen"]');
        if (btn) {
          btn.click();
          return "main:Allem zustimmen";
        }
        // Method 3: text content
        for (const b of document.querySelectorAll("button")) {
          const txt = (b.innerText || b.textContent || "").trim();
          if (
            txt === "Allem zustimmen" ||
            txt === "Accept all" ||
            txt === "Akzeptieren"
          ) {
            b.click();
            return "main:" + txt;
          }
        }
        return null;
      })
      .catch(() => null);

    if (mainResult) {
      log.ok(`Cookie notice clicked (${mainResult})`);
      await delay(2500);
      return true;
    }

    // Try iframes (Sourcepoint thường render trong iframe)
    for (const frame of page.frames()) {
      const url = frame.url() || "";
      const name = frame.name() || "";
      // Heuristic: iframe của Sourcepoint hoặc privacy-mgmt
      if (
        !url.includes("privacy") &&
        !url.includes("sourcepoint") &&
        !url.includes("consent") &&
        !name.includes("sp_message")
      ) {
        // Vẫn thử nếu là iframe nhỏ — không skip cứng
      }
      try {
        const result = await frame
          .evaluate(() => {
            let btn = document.querySelector("button.sp_choice_type_11");
            if (btn) {
              btn.click();
              return "iframe:sp_choice_type_11";
            }
            btn =
              document.querySelector('button[aria-label="Allem zustimmen"]') ||
              document.querySelector('button[title="Allem zustimmen"]');
            if (btn) {
              btn.click();
              return "iframe:Allem zustimmen";
            }
            for (const b of document.querySelectorAll("button")) {
              const txt = (b.innerText || b.textContent || "").trim();
              if (txt === "Allem zustimmen") {
                b.click();
                return "iframe:" + txt;
              }
            }
            return null;
          })
          .catch(() => null);
        if (result) {
          log.ok(`Cookie notice clicked in iframe (${result})`);
          await delay(2500);
          return true;
        }
      } catch (_) {}
    }

    await delay(1000);
  }

  log.warn("Cookie notice không xuất hiện hoặc đã bị dismiss trước");
  return false;
}

async function handle2FAIfNeeded(page, totpSecret, config) {
  const need2FA = await page
    .evaluate(() => {
      const h1 = Array.from(document.querySelectorAll("h1")).find((h) =>
        h.textContent.includes("Bestätigungscode aus App"),
      );
      const totpInput = document.querySelector('input[name="totp"]');
      return !!(h1 || totpInput);
    })
    .catch(() => false);

  if (!need2FA) {
    log.info("No 2FA challenge");
    return;
  }

  log.warn("2FA challenge detected");
  if (!totpSecret) throw new Error("2FA required but no TOTP secret provided");

  const apiUrl = config?.TOTP?.apiUrl || "https://2fa.live/tok";
  const token = await get2FAToken(totpSecret, apiUrl);
  log.ok(`Got 2FA token: ${token}`);

  await page.waitForSelector('input[name="totp"]', {
    visible: true,
    timeout: 10000,
  });
  await typeHumanT(page, 'input[name="totp"]', token);
  await delay(500);

  await page.evaluate(() => {
    const btn = document.querySelector('button[name="next"]');
    btn?.click();
  });
  log.ok("Submitted 2FA token");
  await delay(5000);
}

// ════════════════════════════════════════════════════════════════════
// NAVIGATE TO ALIAS PAGE
// ════════════════════════════════════════════════════════════════════
async function gotoAliasPage(page) {
  log.info("Navigating to alias management page");
  await page.goto(ACCOUNT_DETAILS_URL, {
    waitUntil: "networkidle2",
    timeout: 30000,
  });
  await delay(2000);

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
    log.ok("Clicked 'Zusätzliche Adressen'");
  } else {
    log.warn("Could not find 'Zusätzliche Adressen' link");
  }
  await delay(2500);

  try {
    await page.waitForSelector("#additionalaliasesNormalContainer", {
      timeout: 15000,
    });
    log.ok("Alias container loaded");
  } catch {
    log.warn("Alias container did not appear in time");
  }
  await delay(1500);
}

// ════════════════════════════════════════════════════════════════════
// LIST CURRENT ALIASES
// ════════════════════════════════════════════════════════════════════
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

// ════════════════════════════════════════════════════════════════════
// RECONCILE
// ════════════════════════════════════════════════════════════════════
async function reconcileAliases(
  page,
  successSet,
  failedSet,
  is681Set,
  captchaSet, // ★ thêm param
  mainEmail,
) {
  log.divider("RECONCILE ALIASES with history");

  await gotoAliasPage(page);
  await dismissTOnlineCookieNotice(page, 12000);
  const existing = await listCurrentAliases(page);
  log.info(`Found ${existing.length} alias(es) on account`);

  if (existing.length === 0) {
    return { kept: [], deleted: [], orphans: [] };
  }

  const mainLower = (mainEmail || "").trim().toLowerCase();
  const mainLocalLower = mainLower.split("@")[0];

  const kept = [];
  const toDelete = [];
  const orphans = [];
  let skippedMain = 0;

  for (const alias of existing) {
    const fullLower = alias.full.toLowerCase();
    const localLower = (alias.local || "").toLowerCase();

    // SKIP mail chính
    if (
      mainLower &&
      (fullLower === mainLower || localLower === mainLocalLower)
    ) {
      log.warn(`⛔ SKIP MAIN: ${alias.full} (mail chính, không xóa)`);
      skippedMain++;
      continue;
    }

    // Priority: success > 681 > captcha > failed > orphan
    if (successSet.has(fullLower)) {
      kept.push(alias);
      log.ok(`KEEP: ${alias.full} (already success)`);
    } else if (is681Set && is681Set.has(fullLower)) {
      kept.push(alias);
      log.ok(`KEEP: ${alias.full} (681 — treat as success)`);
    } else if (captchaSet && captchaSet.has(fullLower)) {
      kept.push(alias);
      log.ok(`KEEP: ${alias.full} (captcha — treat as success)`);
    } else if (failedSet.has(fullLower)) {
      toDelete.push(alias);
      log.warn(`DELETE: ${alias.full} (in failed history)`);
    } else {
      orphans.push(alias.full);
      log.info(`ORPHAN: ${alias.full} (not yet processed)`);
    }
  }

  log.info(
    `Reconcile: ${kept.length} kept, ${toDelete.length} to delete, ${orphans.length} orphans, ${skippedMain} skipped main`,
  );

  const deleted = [];
  for (let i = 0; i < toDelete.length; i++) {
    const alias = toDelete[i];
    log.info(`[Reconcile delete ${i + 1}/${toDelete.length}] ${alias.local}`);

    if (i > 0) {
      await gotoAliasPage(page);
    }

    const r = await deleteSingleAlias(page, alias.local);
    if (r.ok) {
      deleted.push(alias);
    } else {
      log.warn(`Failed to delete ${alias.local}: ${r.reason}`);
    }
    await delay(1500);
  }

  await gotoAliasPage(page);

  log.ok(
    `Reconcile done: ${kept.length} kept, ${deleted.length} deleted, ${orphans.length} orphans`,
  );
  return { kept, deleted, orphans };
}

// ════════════════════════════════════════════════════════════════════
// ADD SINGLE ALIAS
// ════════════════════════════════════════════════════════════════════
async function addSingleAlias(page, aliasLocal) {
  log.info(`Adding alias: ${aliasLocal}@t-online.de`);

  const opened = await page.evaluate(() => {
    const link = document.querySelector(".add-alias-address-link-header");
    if (!link) return false;
    link.click();
    return true;
  });

  if (!opened) {
    log.warn("Cannot find 'Neue E-Mail-Adresse anlegen' link");
    return { ok: false, reason: "no_button" };
  }

  try {
    await page.waitForFunction(
      () => {
        const h1s = document.querySelectorAll("h1.screenreader");
        return Array.from(h1s).some(
          (h) => h.textContent.trim() === "Neue E-Mail-Adresse",
        );
      },
      { timeout: 10000 },
    );
    log.ok("Add-alias dialog opened");
  } catch {
    log.warn("Add-alias dialog did not open");
    return { ok: false, reason: "dialog_failed" };
  }
  await delay(1000);

  const inputSelector =
    'scale-text-field#emailAddress input[name="emailAddress"]';
  try {
    await page.waitForSelector(inputSelector, {
      visible: true,
      timeout: 8000,
    });
  } catch {
    log.warn("Email input not visible, trying anyway");
  }

  await page.evaluate((sel) => {
    const inp = document.querySelector(sel);
    if (inp) {
      inp.focus();
      inp.value = "";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }, inputSelector);
  await delay(200);

  await page.click(inputSelector).catch(() => {});
  for (const ch of aliasLocal) {
    await page.keyboard.type(ch, {
      delay: 60 + Math.floor(Math.random() * 60),
    });
  }
  await page.evaluate((sel) => {
    const inp = document.querySelector(sel);
    if (inp) {
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      inp.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }, inputSelector);
  await delay(800);

  const checkClicked = await page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll("button.mediumBtn")).find(
      (b) =>
        b.getAttribute("data-l_mouse_cl") === "Newalias::checkEmailAddress",
    );
    if (!btn) return false;
    btn.click();
    return true;
  });

  if (!checkClicked) {
    log.warn("Cannot find 'E-Mail-Adresse prüfen' button");
    await closeAliasDialog(page);
    return { ok: false, reason: "no_check_button" };
  }
  log.info("Clicked 'E-Mail-Adresse prüfen'");

  // Wait validation: đợi loading icon biến mất TRƯỚC khi đọc state Speichern
  await delay(1500);

  let validationResult = "unknown";
  try {
    validationResult = await page
      .waitForFunction(
        () => {
          const executingImg = document.querySelector(
            "#emailAddressValidationActiveIconContainer img",
          );
          const stillExecuting =
            executingImg && executingImg.offsetParent !== null;
          if (stillExecuting) return false;

          const successIcon = document.querySelector(
            "#emailAddressValidationSuccessIconContainer .execution_done_positive",
          );
          const hasSuccessIcon =
            successIcon && successIcon.offsetParent !== null;

          const btns = Array.from(document.querySelectorAll("scale-button"));
          const save = btns.find(
            (b) => b.getAttribute("label") === "Speichern" && b.offsetParent,
          );
          if (!save) return false;

          const cls = save.className || "";
          const isEnabled = !cls.includes("disabled");

          if (isEnabled) return "valid";
          if (hasSuccessIcon) return "valid_no_btn";
          return "invalid";
        },
        { timeout: 15000, polling: 400 },
      )
      .then((h) => h.jsonValue())
      .catch(() => "timeout");
  } catch (e) {
    log.warn(`Validation wait error: ${e.message}`);
    validationResult = "error";
  }

  log.info(`Validation result: ${validationResult}`);

  if (validationResult !== "valid" && validationResult !== "valid_no_btn") {
    const errorText = await page
      .evaluate(() => {
        const dlg = document.querySelector(
          ".prefs-inboxsettings-address-addalias-dialog",
        );
        if (!dlg) return "";
        const text = dlg.innerText || "";
        const errMatches = text.match(
          /(bereits|schon vergeben|nicht verfügbar|ungültig|already|invalid|taken)/gi,
        );
        return errMatches ? errMatches.join(", ") : text.substring(0, 200);
      })
      .catch(() => "");
    if (errorText) {
      log.warn(`Dialog text: ${errorText.substring(0, 150)}`);
    }
    log.warn(`Alias '${aliasLocal}' invalid (${validationResult})`);
    await closeAliasDialog(page);
    return { ok: false, reason: validationResult };
  }

  await delay(500);
  const saveClicked = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll("scale-button"));
    const save = btns.find(
      (b) =>
        b.getAttribute("label") === "Speichern" &&
        b.getAttribute("data-iid") === "right-dialogbutton" &&
        !b.className.includes("disabled"),
    );
    if (!save) return false;
    save.click();
    const inner = save.shadowRoot?.querySelector("button");
    if (inner) inner.click();
    return true;
  });

  if (!saveClicked) {
    log.warn("Cannot click Speichern");
    await closeAliasDialog(page);
    return { ok: false, reason: "save_click_failed" };
  }
  log.ok("Clicked Speichern");

  try {
    await page.waitForFunction(
      () => {
        const h1s = Array.from(document.querySelectorAll("h1.screenreader"));
        const hasAddDialog = h1s.some((h) => {
          if (h.textContent.trim() !== "Neue E-Mail-Adresse") return false;
          const dlg = h.closest(".masterdialog");
          return dlg && dlg.offsetParent !== null;
        });
        return !hasAddDialog;
      },
      { timeout: 10000 },
    );
    log.ok(`Alias added: ${aliasLocal}@t-online.de`);
  } catch {
    log.warn("Add dialog did not close — assuming success");
  }
  await delay(1500);
  return { ok: true };
}

async function closeAliasDialog(page) {
  await page
    .evaluate(() => {
      const dialogs = Array.from(document.querySelectorAll(".masterdialog"));
      for (const d of dialogs) {
        const h1 = d.querySelector("h1.screenreader");
        if (h1 && h1.textContent.trim() === "Neue E-Mail-Adresse") {
          const closeBtn = d.querySelector("#closeBtn");
          if (closeBtn) {
            closeBtn.click();
            return;
          }
          const cancel = Array.from(d.querySelectorAll("scale-button")).find(
            (b) => b.getAttribute("label") === "Abbrechen",
          );
          cancel?.click();
        }
      }
    })
    .catch(() => {});
  await delay(1000);
}

// ════════════════════════════════════════════════════════════════════
// ★ ALIAS BATCH — throw AliasRateLimitError nếu fail liên tiếp >= 10
// ════════════════════════════════════════════════════════════════════
async function aliasBatch(page, pool, target = MAX_ALIASES_PER_ACCOUNT) {
  log.divider(`ALIAS BATCH — target ${target}`);

  const existing = await listCurrentAliases(page);
  log.info(`Currently ${existing.length} alias(es) on account`);

  const slotsAvailable = Math.max(0, MAX_ALIASES_PER_ACCOUNT - existing.length);
  const wanted = Math.min(target, slotsAvailable);
  if (wanted <= 0) {
    log.warn("No alias slots available");
    return { added: [], pool, stopReason: "no_slots" };
  }
  log.info(
    `Will try to add up to ${wanted} alias(es) (pool: ${pool.length}, rate-limit threshold: ${RATE_LIMIT_THRESHOLD})`,
  );

  const added = [];
  let attempts = 0;
  let consecutiveFails = 0;
  const existingLocals = new Set(existing.map((e) => e.local.toLowerCase()));
  const skipLocals = new Set();
  let stopReason = "target_reached";

  while (added.length < wanted && pool.length > 0) {
    attempts++;
    const candidate = pool.shift();
    const local = localPart(candidate).toLowerCase();
    if (!local) {
      log.warn(`Skip empty candidate at attempt ${attempts}`);
      continue;
    }
    if (existingLocals.has(local) || skipLocals.has(local)) {
      log.warn(`Skip duplicate/invalid: ${local}`);
      continue;
    }

    log.info(
      `[Alias attempt ${attempts}] ${candidate} (added: ${added.length}/${wanted}, fails: ${consecutiveFails}/${RATE_LIMIT_THRESHOLD})`,
    );

    let result;
    try {
      result = await addSingleAlias(page, local);
    } catch (e) {
      log.err(`Add alias error: ${e.message}`);
      result = { ok: false, reason: "exception" };
    }

    if (result.ok) {
      added.push(buildAlias(local));
      existingLocals.add(local);
      consecutiveFails = 0;
      log.ok(`✅ Added (${added.length}/${wanted}): ${local}@t-online.de`);
    } else {
      skipLocals.add(local);
      consecutiveFails++;
      log.warn(
        `❌ Skipped: ${local} (${result.reason}) — consecutive fails: ${consecutiveFails}/${RATE_LIMIT_THRESHOLD}`,
      );

      try {
        const stillOnAliasPage = await page
          .evaluate(
            () => !!document.querySelector("#additionalaliasesNormalContainer"),
          )
          .catch(() => false);
        if (!stillOnAliasPage) {
          log.info("Not on alias page anymore — re-navigating");
          await gotoAliasPage(page);
        }
      } catch {}

      // ★ Nếu fail liên tiếp đạt threshold → throw để runner đổi main
      if (consecutiveFails >= RATE_LIMIT_THRESHOLD) {
        log.err(
          `❌ ${consecutiveFails} consecutive fails — main account likely rate-limited or blocked`,
        );
        log.info(`Returning ${added.length} alias đã add để runner xử lý`);
        // Không throw — return để runner vẫn xài được những con đã add được trước đó
        return {
          added,
          pool,
          stopReason: "rate_limited",
        };
      }
    }

    await delay(1500);
  }

  if (added.length >= wanted) {
    stopReason = "target_reached";
  } else if (pool.length === 0) {
    stopReason = "pool_empty";
  }

  log.ok(
    `Alias batch done: ${added.length}/${wanted} added (${attempts} attempts, stop: ${stopReason})`,
  );

  return { added, pool, stopReason };
}

// ════════════════════════════════════════════════════════════════════
// DELETE ALIAS
// ════════════════════════════════════════════════════════════════════
async function deleteSingleAlias(page, aliasLocal) {
  log.info(`Deleting alias: ${aliasLocal}`);

  const clicked = await page.evaluate((alias) => {
    const link = document.querySelector(
      `a.action-delete[data-alias="${alias}"]`,
    );
    if (!link) return false;
    link.click();
    return true;
  }, aliasLocal);

  if (!clicked) {
    log.warn(`Delete link not found for ${aliasLocal}`);
    return { ok: false, reason: "not_found" };
  }
  await delay(1200);

  try {
    await page.waitForSelector(
      ".prefs-inboxsettings-address-deletealias-dialog",
      { timeout: 7000 },
    );
  } catch {
    log.warn("First delete-confirm dialog did not appear");
    await closeAllDialogs(page);
    return { ok: false, reason: "no_confirm_dialog" };
  }
  await delay(600);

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
    log.warn("Cannot click Löschen in dialog 1");
    await closeAllDialogs(page);
    return { ok: false, reason: "confirm_click_failed" };
  }
  log.info("Clicked Löschen in dialog 1");
  await delay(1200);

  let hasDialog2 = false;
  try {
    await page.waitForSelector(".lockAliasDialog", { timeout: 7000 });
    hasDialog2 = true;
  } catch {
    log.info("No second confirmation dialog");
  }

  if (hasDialog2) {
    await delay(600);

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
      log.warn("Cannot click 'Ja' in dialog 2");
      await closeAllDialogs(page);
      return { ok: false, reason: "ja_click_failed" };
    }
    log.info("Clicked Ja in dialog 2");
    await delay(800);
  }

  await delay(2000);
  log.ok(`Deleted: ${aliasLocal}@t-online.de`);
  return { ok: true };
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
  await delay(800);
}

async function deleteAliases(page, aliasLocals, mainEmail) {
  log.divider(`DELETE ALIASES — ${aliasLocals.length} item(s)`);

  // ★ Filter ra mail chính TRƯỚC khi xóa — xóa nhầm là bay tài khoản
  const mainLower = (mainEmail || "").trim().toLowerCase();
  const mainLocalLower = mainLower.split("@")[0];

  const safeList = [];
  let skippedMain = 0;
  for (const raw of aliasLocals) {
    const local = localPart(raw).toLowerCase();
    const fullLower = raw.toLowerCase();
    if (mainLower && (fullLower === mainLower || local === mainLocalLower)) {
      log.warn(`⛔ SKIP MAIN khi delete: ${raw} (mail chính, không xóa)`);
      skippedMain++;
      continue;
    }
    safeList.push(raw);
  }

  if (skippedMain > 0) {
    log.info(`Bỏ ${skippedMain} mail chính khỏi danh sách xóa`);
  }

  await gotoAliasPage(page);

  const results = { deleted: [], failed: [], skippedMain };
  for (let i = 0; i < safeList.length; i++) {
    const raw = safeList[i];
    const local = localPart(raw);
    if (!local) continue;

    log.info(`[Delete ${i + 1}/${safeList.length}] ${local}`);

    if (i > 0) {
      await gotoAliasPage(page);
    }

    const r = await deleteSingleAlias(page, local);
    if (r.ok) {
      results.deleted.push(local);
    } else {
      results.failed.push({ local, reason: r.reason });
    }
    await delay(1500);
  }

  log.ok(
    `Delete done: ${results.deleted.length} deleted, ${results.failed.length} failed, ${skippedMain} skipped main`,
  );
  return results;
}

module.exports = {
  loginTOnline,
  gotoAliasPage,
  listCurrentAliases,
  reconcileAliases,
  aliasBatch,
  addSingleAlias,
  deleteAliases,
  deleteSingleAlias,
  closeAllDialogs,
  get2FAToken,
  localPart,
  buildAlias,
  AliasRateLimitError,
  MAX_ALIASES_PER_ACCOUNT,
  RATE_LIMIT_THRESHOLD,
};
