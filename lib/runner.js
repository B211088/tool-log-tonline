"use strict";

const { createFileIO } = require("./file-io");
const { createImapClient } = require("./imap");
const {
  launchBrowser,
  safeGoto,
  clearBrowserData,
  checkCurrentIP,
  hasLoginForm,
  getRandomDesktopUA,
  MOBILE_USER_AGENT,
} = require("./browser");
const { submitEmailViaBloks } = require("./bloks");
const {
  handleInstagramCookiePopup,
  handleBirthdayChallenge,
  detectLoginIncorrect,
} = require("./ig-flows");
const { monitorAndHandleUrls } = require("./ig-extract");
const {
  loginTOnline,
  gotoAliasPage,
  reconcileAliases,
  aliasBatch,
  deleteAliases,
  localPart,
  MAX_ALIASES_PER_ACCOUNT,
} = require("./t-online");
const { delay, generateRandomPassword, log } = require("./utils");
const { createProxyManager } = require("./proxy-manager");

// ════════════════════════════════════════════════════════════════════
// GLOBAL ERROR HANDLERS
// ════════════════════════════════════════════════════════════════════
let handlersInstalled = false;
function installErrorHandlers() {
  if (handlersInstalled) return;
  handlersInstalled = true;

  process.on("uncaughtException", (err) => {
    if (err.code === "ECONNRESET" || err.source === "socket") {
      log.warn("uncaughtException ECONNRESET, continuing");
    } else {
      log.err(`Uncaught: ${err.message}`);
      process.exit(1);
    }
  });

  process.on("unhandledRejection", (reason) => {
    if (reason?.code === "ECONNRESET") {
      log.warn("unhandledRejection ECONNRESET, continuing");
    } else {
      log.err(`Unhandled: ${reason}`);
    }
  });
}

// ════════════════════════════════════════════════════════════════════
// CONSTANTS
// ════════════════════════════════════════════════════════════════════
const RESET_URL = "https://www.instagram.com/accounts/password/reset/";
const POST_RESET_TIMEOUT_MS = 25000;
const MAX_BATCH_LOOPS = 10;
const MAX_PROXY_RETRIES = 3;
const MAX_PHASE1_RETRIES = 2;
const IG_ROTATE_EVERY_N_ACCOUNTS = 10;

// ════════════════════════════════════════════════════════════════════
// SMALL HELPERS
// ════════════════════════════════════════════════════════════════════
async function safeClose(browser, label) {
  if (!browser) return;
  try {
    await browser.close();
    log.info(`${label} closed`);
  } catch (e) {
    log.warn(`Close ${label} error: ${e.message}`);
  }
}

function tonlineWindow(config) {
  return {
    size: config.BROWSER.TONLINE_WINDOW_SIZE || config.BROWSER.WINDOW_SIZE,
    position:
      config.BROWSER.TONLINE_WINDOW_POSITION || config.BROWSER.WINDOW_POSITION,
  };
}

function igWindow(config) {
  return {
    size: config.BROWSER.IG_WINDOW_SIZE || config.BROWSER.WINDOW_SIZE,
    position:
      config.BROWSER.IG_WINDOW_POSITION || config.BROWSER.WINDOW_POSITION,
  };
}

async function isCookiePopupCleared(page) {
  return await page
    .evaluate(() => {
      const texts = [
        "Allow all cookies",
        "Allow essential and optional cookies",
        "Decline optional cookies",
        "Accept cookies",
        "Cookies & similar technologies",
        "Accept All",
        "Alle Cookies akzeptieren",
      ];
      const allElements = document.querySelectorAll(
        'div[role="dialog"], div[role="button"], button',
      );
      for (const el of allElements) {
        const txt = (el.innerText || el.textContent || "").trim();
        for (const t of texts) {
          if (txt.includes(t)) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) return false;
          }
        }
      }
      return true;
    })
    .catch(() => true);
}

async function isInputReady(page, selector) {
  return await page
    .evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const top = document.elementFromPoint(cx, cy);
      if (!top) return false;
      return top === el || el.contains(top);
    }, selector)
    .catch(() => false);
}

/**
 * Sau khi submit reset, IG hiện confirm page:
 *   "We sent a code to xxx@email.com"        → email (OK, mail làm sẽ nhận)
 *   "We sent a code to +49 *** *****62"      → SMS (skip acc, mail không tới)
 *
 * Returns: { type: "phone" | "email" | "unknown", target: string }
 */
async function detectResetCodeDestination(page) {
  await delay(2000);

  const result = await page
    .evaluate(() => {
      const bodyText = document.body.innerText || "";

      const patterns = [
        /We sent (?:a code|an email|a link) to ([^\.\n]+?)[\.\n]/i,
        /sent (?:a code|an email|a link) to ([^\.\n]+?)[\.\n]/i,
        /code (?:was )?sent to ([^\.\n]+?)[\.\n]/i,
        /Enter (?:that|the) code (?:we sent )?to ([^\.\n]+?)[\.\n]/i,
      ];

      let target = null;
      for (const re of patterns) {
        const m = bodyText.match(re);
        if (m) {
          target = m[1].trim();
          break;
        }
      }

      if (!target) {
        return {
          type: "unknown",
          target: "",
          bodySnippet: bodyText.slice(0, 200),
        };
      }

      const isPhone =
        /^\+\d/.test(target) ||
        /\*{2,}/.test(target) ||
        /^\(\+?\d/.test(target);
      const isEmail = target.includes("@");

      if (isPhone && !isEmail) return { type: "phone", target };
      if (isEmail) return { type: "email", target };
      return { type: "unknown", target };
    })
    .catch(() => ({ type: "unknown", target: "", error: true }));

  log.info(
    `Confirm page destination: type=${result.type} target="${result.target}"`,
  );
  return result;
}

/**
 * Detect screen "Choose a way to log in" (chỉ xuất hiện với ~10% acc).
 * Nếu có → ensure radio email checked → click Continue MỘT LẦN.
 * Nếu không có → KHÔNG làm gì (mail đã được gửi rồi từ submit trước).
 *
 * ★ Không click Continue khi không thấy screen này — sẽ submit form lần 2 = phí mail.
 */
async function handleChooseLoginMethodIfPresent(page, config) {
  // Detect screen
  const hasChooseLogin = await page
    .evaluate(() => {
      // Match span chứa exact "Choose a way to log in"
      return Array.from(document.querySelectorAll("span")).some((s) => {
        const txt = (s.textContent || "").trim();
        return txt === "Choose a way to log in";
      });
    })
    .catch(() => false);

  if (!hasChooseLogin) {
    log.info(
      "No 'Choose a way to log in' screen → assume mail đã gửi, skip click",
    );
    return false;
  }

  log.info("Detected 'Choose a way to log in' screen → handle Case B");

  // Step 1: Ensure radio email đang được chọn (thường đã aria-checked=true sẵn)
  const radioState = await page
    .evaluate(() => {
      const emailRadio = Array.from(
        document.querySelectorAll('[role="radio"]'),
      ).find((r) => {
        const label = r.getAttribute("aria-label") || "";
        return label.toLowerCase().includes("email");
      });
      if (!emailRadio) return "no_email_radio";

      if (emailRadio.getAttribute("aria-checked") === "true") {
        return "already_checked";
      }
      emailRadio.click();
      return "clicked_to_check";
    })
    .catch(() => "error");

  log.info(`Email radio state: ${radioState}`);
  await delay(800);

  // Step 2: Click Continue ĐÚNG MỘT LẦN
  const clicked = await page
    .evaluate(() => {
      // Tìm Continue button visible
      const candidates = [
        ...document.querySelectorAll('[role="button"]'),
        ...document.querySelectorAll("button"),
        ...document.querySelectorAll('div[tabindex="0"]'),
      ];
      for (const b of candidates) {
        const txt = (b.innerText || b.textContent || "").trim();
        if (txt === "Continue") {
          const r = b.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            b.click();
            return true;
          }
        }
      }
      // Fallback: span "Continue" → click ancestor
      const span = Array.from(document.querySelectorAll("span")).find(
        (s) => s.textContent?.trim() === "Continue",
      );
      if (span) {
        const btn =
          span.closest('[role="button"]') ||
          span.closest("button") ||
          span.closest('div[tabindex="0"]');
        if (btn) {
          btn.click();
          return true;
        }
      }
      return false;
    })
    .catch(() => false);

  if (clicked) {
    log.ok("Continue clicked on 'Choose a way to log in' — mail đang gửi");
    await delay(config.DELAYS.AFTER_SUBMIT || 3000);
    return true;
  } else {
    log.warn("Continue button không thấy trên screen này");
    return false;
  }
}

// ════════════════════════════════════════════════════════════════════
// PHASE 1: MOBILE — request reset (with verify & retry to avoid wasted emails)
// ════════════════════════════════════════════════════════════════════
async function phase1MobileRequestReset(page, email, config) {
  log.divider("PHASE 1: MOBILE — request reset");

  await page.setUserAgent(MOBILE_USER_AGENT);
  await page.setViewport({
    width: 390,
    height: 844,
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 3,
  });
  await page.setExtraHTTPHeaders({ "Accept-Language": "en-US,en;q=0.9" });

  // ── Step 1: Load page + dismiss cookie popup VERIFIED ──────────────
  let loaded = false;
  for (let i = 1; i <= 5; i++) {
    log.info(`Loading reset page (mobile) ${i}/5`);
    await safeGoto(page, RESET_URL);
    await delay(config.DELAYS.PAGE_LOAD);

    let cookieCleared = false;
    for (let cookieAttempt = 1; cookieAttempt <= 3; cookieAttempt++) {
      await handleInstagramCookiePopup(page);
      await delay(1000);
      if (await isCookiePopupCleared(page)) {
        cookieCleared = true;
        if (cookieAttempt > 1)
          log.ok(`Cookie popup cleared (attempt ${cookieAttempt})`);
        break;
      }
      log.warn(`Cookie popup vẫn còn (attempt ${cookieAttempt}/3) — retry`);
    }

    if (!cookieCleared) {
      log.warn("Cookie popup không dismiss được → reload page");
      await clearBrowserData(page);
      await delay(2000);
      continue;
    }

    if (await page.$('input[aria-label="Mobile number"]')) {
      log.ok("Bloks reset page loaded + cookies cleared");
      loaded = true;
      break;
    }
    log.warn("Mobile input not found → reload");
    await clearBrowserData(page);
    await delay(2000);
  }
  if (!loaded) throw new Error("NEED_PROXY_ROTATION: PHASE1_LOAD_FAIL");

  // ── Step 2: Submit email với retry ─────────────────────────────────
  let submitted = false;
  let lastErr = null;

  for (let attempt = 1; attempt <= MAX_PHASE1_RETRIES; attempt++) {
    log.info(`Submit email attempt ${attempt}/${MAX_PHASE1_RETRIES}`);

    const inputReady = await isInputReady(
      page,
      'input[aria-label="Mobile number"]',
    );

    if (!inputReady) {
      log.warn(`Input not ready → dismiss cookie/overlay`);
      await handleInstagramCookiePopup(page);
      await delay(1500);

      if (!(await isInputReady(page, 'input[aria-label="Mobile number"]'))) {
        log.warn("Input vẫn không ready → reload page");
        await safeGoto(page, RESET_URL);
        await delay(config.DELAYS.PAGE_LOAD);
        await handleInstagramCookiePopup(page);
        await delay(1500);

        if (!(await isInputReady(page, 'input[aria-label="Mobile number"]'))) {
          lastErr = new Error("input_never_ready");
          continue;
        }
      }
    }

    try {
      const submitResult = await submitEmailViaBloks(
        page,
        email,
        config.DELAYS.TYPING,
      );
      const detectedCase = submitResult?.case || "A";
      log.info(`Submit result: case=${detectedCase}`);

      // ★ Phone detected từ submitEmailViaBloks → skip acc luôn
      if (submitResult?.reason === "phone") {
        log.err(`Code sent to PHONE: ${submitResult.target} — skip acc`);
        throw new Error(`PHASE1_CODE_TO_PHONE: ${submitResult.target}`);
      }

      if (detectedCase === "A") {
        log.ok(
          `Email submitted OK (attempt ${attempt}, Case A, target=${submitResult.target || "?"})`,
        );

        const dest = await detectResetCodeDestination(page);
        if (dest.type === "phone") {
          log.err(`Code sent to PHONE: ${dest.target} — skip acc`);
          throw new Error(`PHASE1_CODE_TO_PHONE: ${dest.target}`);
        }

        submitted = true;
        break;
      }

      if (detectedCase === "B") {
        log.warn(
          `Case B detected (attempt ${attempt}) — Continue không gửi mail → reload + retry`,
        );

        if (attempt < MAX_PHASE1_RETRIES) {
          await safeGoto(page, RESET_URL);
          await delay(config.DELAYS.PAGE_LOAD);
          await handleInstagramCookiePopup(page);
          await delay(2000);
          continue;
        } else {
          lastErr = new Error("CASE_B_NO_MAIL_AFTER_RETRIES");
          break;
        }
      }

      lastErr = new Error(`unknown_case: ${detectedCase}`);
    } catch (e) {
      // ★ Phone code error — KHÔNG retry, throw thẳng ra outer
      if (e.message.includes("PHASE1_CODE_TO_PHONE")) {
        throw e;
      }

      lastErr = e;
      log.warn(`Submit fail (${attempt}/${MAX_PHASE1_RETRIES}): ${e.message}`);
      if (attempt < MAX_PHASE1_RETRIES) {
        await safeGoto(page, RESET_URL);
        await delay(config.DELAYS.PAGE_LOAD);
        await handleInstagramCookiePopup(page);
        await delay(2000);
      }
    }
  }

  if (!submitted) {
    throw new Error(`PHASE1_SUBMIT_FAIL: ${lastErr?.message || "unknown"}`);
  }

  log.ok("Phase 1 done — sang Phase 2 lấy link");
  await delay(config.DELAYS.AFTER_SUBMIT);
}

// async function phase1MobileRequestReset(page, email, config) {
//   log.divider("PHASE 1: request reset via cookie");

//   // Desktop UA (không cần mobile cho flow này)
//   await page.setUserAgent(getRandomDesktopUA());
//   await page.setViewport({
//     width: 1280,
//     height: 800,
//     isMobile: false,
//     hasTouch: false,
//     deviceScaleFactor: 1,
//   });

//   // ── Step 1: Validate COOKIES.INITIAL ──────────────────────────────
//   const cookies = config?.COOKIES?.INITIAL;
//   if (!Array.isArray(cookies) || cookies.length === 0) {
//     throw new Error("PHASE1_NO_INITIAL_COOKIES: config.COOKIES.INITIAL trống");
//   }

//   // ── Step 2: Goto IG homepage để có domain context ─────────────────
//   log.info("Goto IG homepage");
//   await safeGoto(page, "https://www.instagram.com/");
//   await delay(1500);

//   // ── Step 3: Import cookies ────────────────────────────────────────
//   await setCookiesOnPage(page, cookies);
//   log.ok(`Imported ${cookies.length} initial cookies`);

//   // ── Step 4: Load reset page + verify heading ──────────────────────
//   const RESET_URL = "https://www.instagram.com/accounts/password/reset/";
//   let found = false;

//   for (let attempt = 1; attempt <= 10; attempt++) {
//     log.info(`Loading reset page (${attempt}/10)`);
//     await safeGoto(page, RESET_URL);
//     await delay(config.DELAYS.PAGE_LOAD);

//     const hasText = await page
//       .evaluate(() => document.body.innerText.includes("Trouble logging in?"))
//       .catch(() => false);

//     if (hasText) {
//       log.ok("Reset page loaded — 'Trouble logging in?' found");
//       found = true;
//       break;
//     }

//     log.warn(`'Trouble logging in?' not found — clear + re-import cookies`);
//     await clearBrowserData(page);
//     await setCookiesOnPage(page, cookies);
//     await delay(1500);
//   }

//   if (!found) {
//     throw new Error("PHASE1_RESET_PAGE_FAIL: Cannot load reset page");
//   }

//   // ── Step 5: Type email vào input cppEmailOrUsername ───────────────
//   log.info(`Type email: ${email}`);
//   await page.waitForSelector('input[name="cppEmailOrUsername"]', {
//     timeout: 10000,
//   });

//   // Puppeteer không có .fill() như Playwright → dùng evaluate + native setter
//   await page.evaluate((val) => {
//     const el = document.querySelector('input[name="cppEmailOrUsername"]');
//     if (!el) return;
//     const setter = Object.getOwnPropertyDescriptor(
//       window.HTMLInputElement.prototype,
//       "value",
//     ).set;
//     setter.call(el, val);
//     el.dispatchEvent(new Event("input", { bubbles: true }));
//     el.dispatchEvent(new Event("change", { bubbles: true }));
//   }, email);
//   await delay(300);

//   // ── Step 6: Click submit button ───────────────────────────────────
//   log.info("Click submit (Send registration link)");
//   const clicked = await page.evaluate(() => {
//     // Strategy 1: button type=submit
//     const submitBtn = document.querySelector('button[type="submit"]');
//     if (submitBtn) {
//       submitBtn.click();
//       return "submit_btn";
//     }

//     // Strategy 2: role=button đầu tiên có chứa text "Send"
//     const roleBtns = Array.from(
//       document.querySelectorAll('div[role="button"]'),
//     );
//     const sendBtn = roleBtns.find((b) => {
//       const txt = (b.textContent || "").trim();
//       return (
//         txt.includes("Send registration link") ||
//         txt.includes("Send login link") ||
//         txt.includes("Send reset link")
//       );
//     });
//     if (sendBtn) {
//       sendBtn.click();
//       return "send_text";
//     }

//     // Strategy 3: fallback — role=button đầu tiên trên page (như code tham khảo)
//     if (roleBtns[0]) {
//       roleBtns[0].click();
//       return "first_role_btn";
//     }

//     return null;
//   });

//   if (!clicked) {
//     throw new Error("PHASE1_SEND_FAIL: Cannot click submit button");
//   }
//   log.ok(`Reset request submitted (${clicked})`);

//   await delay(config.DELAYS.AFTER_SUBMIT || 5000);
//   log.ok("Phase 1 done — sang Phase 2 lấy link");
// }

/**
 * Import cookies vào page hiện tại (puppeteer page.setCookie).
 * Format input: Cookie-Editor JSON export.
 */
async function setCookiesOnPage(page, cookies) {
  if (!Array.isArray(cookies) || cookies.length === 0) return;

  const cookiesToSet = cookies
    .filter((c) => c && c.name && c.value !== undefined && c.value !== null)
    .map((c) => {
      const out = {
        name: c.name,
        value: String(c.value),
        domain: c.domain || ".instagram.com",
        path: c.path || "/",
        httpOnly: Boolean(c.httpOnly),
        secure: c.secure !== false,
      };
      if (
        c.expirationDate &&
        isFinite(c.expirationDate) &&
        c.expirationDate > 0
      ) {
        out.expires = Math.floor(c.expirationDate);
      }
      if (c.sameSite) {
        const map = {
          no_restriction: "None",
          lax: "Lax",
          strict: "Strict",
          none: "None",
        };
        const key = String(c.sameSite).toLowerCase();
        out.sameSite =
          map[key] ||
          c.sameSite[0].toUpperCase() + c.sameSite.slice(1).toLowerCase();
      }
      return out;
    });

  await page.setCookie(...cookiesToSet);
}

async function switchMobileToDesktop(page) {
  log.divider("SWITCH: mobile → desktop");
  await page.setUserAgent(getRandomDesktopUA());
  await page.setViewport({
    width: 1280,
    height: 800,
    isMobile: false,
    hasTouch: false,
    deviceScaleFactor: 1,
  });
  await delay(1500);
}

// ════════════════════════════════════════════════════════════════════
// PHASE 2: DESKTOP — open reset link (KHÔNG goto RESET_URL để tránh re-submit)
// ════════════════════════════════════════════════════════════════════
async function phase2DesktopOpenResetLink(page, mainAccount, imap, config) {
  log.divider("PHASE 2: DESKTOP — reset link flow");

  await clearBrowserData(page);
  const imapPass = mainAccount.passimap || mainAccount.password;
  const { resetLink, username } = await imap.getPasswordResetLink(
    mainAccount.email,
    imapPass,
  );
  log.ok(`Username: ${username}`);
  log.info(`Reset link fetched`);

  let foundResetPage = false;
  for (let i = 1; i <= 10; i++) {
    log.info(`Opening reset link ${i}/10`);

    // ★ CHỈ goto reset link, KHÔNG goto RESET_URL
    await safeGoto(page, resetLink);
    await delay(config.DELAYS.PAGE_LOAD);
    await handleInstagramCookiePopup(page);

    if (page.url().includes("deref-gmx.net")) {
      try {
        await page.waitForSelector(
          'a[data-webdriver="executeManualRedirect"]',
          { timeout: 5000 },
        );
        await page.click('a[data-webdriver="executeManualRedirect"]');
        await page
          .waitForNavigation({ waitUntil: "domcontentloaded", timeout: 15000 })
          .catch(() => {});
      } catch {}
    }

    const hasResetPage = await page
      .evaluate(() => document.body.innerText.includes("Reset your password"))
      .catch(() => false);

    if (hasResetPage) {
      foundResetPage = true;
      break;
    }

    log.warn(`Reset page not loaded (${i}/10) — clear & retry`);
    await clearBrowserData(page);
    await delay(2000);
  }
  if (!foundResetPage)
    throw new Error("NEED_PROXY_ROTATION: PHASE2_RESET_PAGE_FAIL");

  return username;
}

async function setNewPassword(page, newPassword, config) {
  await page.waitForSelector('input[id^="_r_"][type="password"]', {
    timeout: 15000,
  });
  await delay(500);
  const inputs = await page.$$('input[id^="_r_"][type="password"]');
  if (!inputs.length) throw new Error("Password input not found");
  await inputs[0].type(newPassword, { delay: config.DELAYS.TYPING });
  await delay(300);
  await page.evaluate(() => {
    Array.from(document.querySelectorAll('[role="button"]'))
      .find((b) => b.textContent.includes("Continue"))
      ?.click();
  });
  log.ok("Password submitted");
  await handleInstagramCookiePopup(page);
}

async function postResetMonitor(page, username, config) {
  const start = Date.now();
  while (Date.now() - start < POST_RESET_TIMEOUT_MS) {
    await delay(1500);
    const url = page.url();
    log.info(`[post-reset] URL: ${url}`);

    if (url.includes("auth_platform/no_challenge"))
      throw new Error("bị lỗi 681 no_challenge");
    if (url.includes("two_factor"))
      throw new Error("Two-factor authentication required");
    if (url.includes("auth_platform/challengepicker")) {
      throw new Error("auth_platform/challengepicker detected");
    }
    if (url.includes("auth_platform/lrr_limbo")) {
      throw new Error("auth_platform/lrr_limbo detected");
    }

    if (url.includes("/auth_platform/afad")) {
      throw new Error("AFAD challenge detected");
    }

    if (
      url.includes("recaptcha") ||
      url.includes("captcha") ||
      url.includes("/challenge/RecaptchaChallenge") ||
      url.includes("auth_platform/captcha")
    ) {
      throw new Error(`CAPTCHA_DETECTED: ${url}`);
    }

    if (
      await page
        .evaluate(() =>
          Array.from(document.querySelectorAll("span")).some((s) =>
            s.textContent.toLowerCase().includes("whatsapp"),
          ),
        )
        .catch(() => false)
    ) {
      throw new Error("WhatsApp verification required");
    }

    if (
      url.includes("challenge/?next=") ||
      url.includes("challenge/birthday") ||
      url.includes("birthday")
    ) {
      log.info("Birthday challenge detected");
      await handleBirthdayChallenge(page, config);
      await delay(8000);
      return true;
    }

    const isAtUserProfile =
      username && url.includes(`instagram.com/${username}`);
    const isAtHomepage =
      url === "https://www.instagram.com/" ||
      url === "https://www.instagram.com";
    const isAtClearPath =
      url.includes("onetap") ||
      url.includes("__coig_challenged") ||
      url.includes("consent");

    if (isAtUserProfile || isAtHomepage || isAtClearPath) {
      await delay(1000);
      if (await hasLoginForm(page)) {
        log.warn(`URL=${url.substring(0, 60)} but login form present`);
        continue;
      }
      log.ok(`URL=${url.substring(0, 60)} → logged in`);
      return true;
    }
  }
  return false;
}

async function loginFallback(page, email, newPassword, config) {
  log.divider("LOGIN FALLBACK");

  await clearBrowserData(page);
  await delay(1500);
  await safeGoto(page, "https://www.instagram.com/");
  await delay(config.DELAYS.PAGE_LOAD);
  await handleInstagramCookiePopup(page);

  // ★ Force English UI (tránh tiếng Đức) qua cookie ig_lang
  try {
    await page.setCookie({
      name: "ig_lang",
      value: "en",
      domain: ".instagram.com",
      path: "/",
    });
  } catch (_) {}

  // ★ Click "Use another profile" nếu có (case account picker)
  await page
    .evaluate(() => {
      const span = Array.from(document.querySelectorAll("span")).find((s) =>
        s.textContent.includes("Use another profile"),
      );
      if (span) {
        const el =
          span.closest('[role="none"]') ||
          span.closest('div[role="button"]') ||
          span.closest("div");
        el?.click();
      }
    })
    .catch(() => {});
  await delay(1500);

  // ★ Nếu page là mobile-screen với "Open Instagram" + button Log In
  // → click button "Log In" (or Anmelden / Connexion) để hiện form
  const clickedLogIn = await page
    .evaluate(() => {
      // Tất cả text variants "Log In" theo ngôn ngữ
      const LOGIN_TEXTS = [
        "Log in",
        "Log In",
        "Anmelden", // German
        "Connexion", // French
        "Iniciar sesión", // Spanish
        "Accedi", // Italian
        "Entrar", // Portuguese
        "Войти", // Russian
        "ログイン", // Japanese
        "登录", // Chinese
        "تسجيل الدخول", // Arabic
      ];

      // Tìm button (không phải link href="/accounts/emailsignup")
      const allBtns = [
        ...document.querySelectorAll("button"),
        ...document.querySelectorAll('[role="button"]'),
      ];

      for (const b of allBtns) {
        // Skip nếu là link Register/Sign up
        const href = b.getAttribute("href") || "";
        if (href.includes("emailsignup") || href.includes("signup")) continue;

        const txt = (b.innerText || b.textContent || "").trim();
        if (LOGIN_TEXTS.some((t) => txt === t || txt.includes(t))) {
          const r = b.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            b.click();
            return txt;
          }
        }
      }

      return null;
    })
    .catch(() => null);

  if (clickedLogIn) {
    log.ok(`Clicked Log In button (text="${clickedLogIn}") → wait form`);
    await delay(3000);
  } else {
    log.info("Không thấy 'Log In' button — assume form đã có sẵn");
  }

  // Đợi form input xuất hiện
  await page.waitForSelector('input[name="email"], input[type="text"]', {
    timeout: 10000,
  });

  const emailInput =
    (await page.$('input[name="email"]')) ||
    (await page.$('input[name="username"]')) ||
    (await page.$('input[aria-label="Phone number, username, or email"]')) ||
    (await page.$('input[type="text"]'));
  if (!emailInput) throw new Error("Email input not found");
  await emailInput.click({ clickCount: 3 });
  await emailInput.type(email, { delay: config.DELAYS.TYPING });
  await delay(300);

  const passInput =
    (await page.$('input[name="pass"]')) ||
    (await page.$('input[name="password"]')) ||
    (await page.$('input[aria-label="Password"]')) ||
    (await page.$('input[type="password"]'));
  if (!passInput) throw new Error("Password input not found");
  await passInput.click({ clickCount: 3 });
  await passInput.type(newPassword, { delay: config.DELAYS.TYPING });
  await delay(500);

  // ★ Click submit — match cả text tiếng Đức
  await page.evaluate(() => {
    const LOGIN_SUBMIT_TEXTS = [
      "log in",
      "anmelden",
      "connexion",
      "iniciar sesión",
      "accedi",
      "entrar",
    ];
    const btn =
      document.querySelector('button[type="submit"]') ||
      Array.from(document.querySelectorAll("button")).find((b) => {
        const t = (b.innerText || b.textContent || "").toLowerCase();
        return LOGIN_SUBMIT_TEXTS.some((s) => t.includes(s));
      }) ||
      Array.from(document.querySelectorAll('[role="button"]')).find((b) => {
        const t = (b.innerText || b.textContent || "").toLowerCase();
        return LOGIN_SUBMIT_TEXTS.some((s) => t.includes(s));
      });
    btn?.click();
  });
  log.ok("Login submitted");
  await delay(8000);

  if (await detectLoginIncorrect(page)) {
    throw new Error("Login failed after reset");
  }
}

// ════════════════════════════════════════════════════════════════════
// PROCESS 1 IG ACCOUNT
// ════════════════════════════════════════════════════════════════════
async function processIgAccount(
  igPage,
  email,
  mainAccount,
  fileIO,
  imap,
  config,
) {
  console.log(`\n${"=".repeat(60)}`);
  log.info(`Processing: ${email}`);
  log.info(`Main: ${mainAccount.email}`);
  console.log("=".repeat(60));

  const newPassword = generateRandomPassword();
  log.info(`Generated password: ${newPassword}`);

  const imapPass = mainAccount.passimap || mainAccount.password;
  const get6DigitCodeWithImapPass = (mainEmail) =>
    imap.get6DigitCode(mainEmail, imapPass);

  try {
    await clearBrowserData(igPage);
    await checkCurrentIP(igPage);

    await phase1MobileRequestReset(igPage, email, config);

    await switchMobileToDesktop(igPage);

    // await clearBrowserData(igPage);
    // await safeGoto(
    //   igPage,
    //   "https://www.instagram.com/accounts/password/reset/",
    // );

    const username = await phase2DesktopOpenResetLink(
      igPage,
      mainAccount,
      imap,
      config,
    );
    await setNewPassword(igPage, newPassword, config);

    const skipLogin = await postResetMonitor(igPage, username, config);
    if (!skipLogin) {
      await loginFallback(igPage, email, newPassword, config);
    }
    await delay(config.DELAYS.PAGE_LOAD);

    const result = await monitorAndHandleUrls(
      igPage,
      mainAccount,
      username,
      config,
      get6DigitCodeWithImapPass,
    );

    if (result.success && result.profileData) {
      await fileIO.writeSuccess(
        email,
        newPassword,
        mainAccount,
        result.profileData,
      );
      log.ok(`SUCCESS ${email} → ${result.profileData.username}`);
      return { success: true, email };
    }
    throw new Error("Failed to extract profile data");
  } catch (error) {
    if (error.message.includes("NEED_PROXY_ROTATION")) {
      log.warn(`NEED_PROXY_ROTATION: ${email} — không tính fail, sẽ retry`);
      return {
        success: false,
        error: "NEED_PROXY_ROTATION",
        rotationReason: error.message,
        email,
        needRotate: true,
      };
    }
    if (
      error.message.includes("681") ||
      error.message.includes("no_challenge")
    ) {
      log.ok(`681 ACCOUNT: ${email} (treated as success)`);
      await fileIO.write681(email, newPassword, mainAccount);
      return { success: true, email, is681: true };
    }

    if (error.message.includes("CAPTCHA_DETECTED")) {
      const captchaUrl = error.message.replace("CAPTCHA_DETECTED: ", "").trim();
      log.ok(`CAPTCHA: ${email} → ${captchaUrl}`);
      log.info(`Saved to captcha.txt for manual processing`);
      await fileIO.writeCaptcha(email, newPassword, mainAccount, captchaUrl);
      return { success: true, email, isCaptcha: true };
    }

    if (error.message.includes("PHASE1_CODE_TO_PHONE")) {
      const phone = error.message.replace("PHASE1_CODE_TO_PHONE: ", "").trim();
      log.err(`PHONE-CODE: ${email} → ${phone} (skip, mail sẽ không tới)`);
      await fileIO.writeFailed(
        email,
        newPassword,
        mainAccount,
        `code_to_phone: ${phone}`,
      );
      return { success: false, error: "code_to_phone", email };
    }

    log.err(`FAILED: ${email} — ${error.message}`);
    await fileIO.writeFailed(email, newPassword, mainAccount, error.message);
    return { success: false, error: error.message, email };
  }
}

// ════════════════════════════════════════════════════════════════════
// AUTH PROXY
// ════════════════════════════════════════════════════════════════════
async function authProxyOnPage(page, useProxy, proxy) {
  if (!useProxy || !proxy) return;
  const parts = proxy.split(":");
  if (parts.length >= 4) {
    await page
      .authenticate({ username: parts[2], password: parts[3] })
      .catch(() => {});
  }
}

// ════════════════════════════════════════════════════════════════════
// SETUP T-ONLINE — proxy rotation retry
// ════════════════════════════════════════════════════════════════════
async function setupTOnlineWithRetry(mainAccount, proxyMgr, config) {
  let currentProxy = proxyMgr.getProxyForMain(mainAccount.email);
  const useProxy = proxyMgr.enabled && !!currentProxy;

  let tOnlineBrowser = null;
  let tOnlinePage = null;
  let tOnlineActivePage = null;

  for (let attempt = 1; attempt <= MAX_PROXY_RETRIES; attempt++) {
    log.divider(
      `Launch T-Online browser (attempt ${attempt}/${MAX_PROXY_RETRIES})`,
    );
    tOnlineBrowser = await launchBrowser(
      config,
      useProxy,
      currentProxy,
      tonlineWindow(config),
    );
    tOnlinePage = await tOnlineBrowser.newPage();
    await authProxyOnPage(tOnlinePage, useProxy, currentProxy);
    await checkCurrentIP(tOnlinePage);

    try {
      tOnlineActivePage = await loginTOnline(
        tOnlineBrowser,
        tOnlinePage,
        mainAccount.email,
        mainAccount.password,
        mainAccount.totp,
        config,
      );

      await delay(2000);
      const finalUrl = tOnlineActivePage.url();
      const isLoggedIn =
        finalUrl.includes("email.t-online.de/pr") ||
        finalUrl.includes("email.t-online.de/em") ||
        finalUrl.includes("email.t-online.de/?folder=");

      if (!isLoggedIn) {
        log.err(`T-Online URL không phải email page: ${finalUrl}`);
        throw new Error(`tonline_not_logged_in: ${finalUrl}`);
      }

      log.ok(`T-Online login verified — ${finalUrl.slice(0, 80)}`);
      return { tOnlineBrowser, tOnlinePage, tOnlineActivePage, currentProxy };
    } catch (e) {
      log.err(
        `T-Online login fail (attempt ${attempt}/${MAX_PROXY_RETRIES}): ${e.message}`,
      );

      await safeClose(tOnlineBrowser, "T-Online browser (failed)");
      tOnlineBrowser = null;
      tOnlinePage = null;

      if (attempt >= MAX_PROXY_RETRIES) {
        throw new Error(
          `T-Online login failed after ${MAX_PROXY_RETRIES} attempts`,
        );
      }

      if (!proxyMgr.enabled || proxyMgr.mode !== "proxy_file") {
        throw e;
      }

      log.warn(`Rotating proxy...`);
      currentProxy = proxyMgr.rotateProxyForMain(
        mainAccount.email,
        "tonline_login_fail",
      );
      await delay(3000);
    }
  }

  throw new Error("T-Online setup failed (unreachable)");
}

// ════════════════════════════════════════════════════════════════════
// ROTATE IG BROWSER — đóng cũ + lấy proxy mới + launch lại
// (KHÔNG động vào T-Online browser/session)
// ════════════════════════════════════════════════════════════════════
async function rotateIgBrowser(
  oldBrowser,
  mainAccount,
  proxyMgr,
  config,
  reason,
) {
  log.divider(`ROTATE IG BROWSER — reason: ${reason}`);
  await safeClose(oldBrowser, "IG browser (old)");

  // Force rotate sang proxy mới
  if (proxyMgr.enabled && proxyMgr.mode === "proxy_file") {
    proxyMgr.rotateProxyForMain(mainAccount.email, reason);
  } else {
    log.warn("Proxy mgr không hỗ trợ rotate — dùng lại proxy cũ");
  }

  const newProxy = proxyMgr.getProxyForMain(mainAccount.email);
  const useProxy = proxyMgr.enabled && !!newProxy;

  const newBrowser = await launchBrowser(
    config,
    useProxy,
    newProxy,
    igWindow(config),
  );
  const newPage = await newBrowser.newPage();
  await authProxyOnPage(newPage, useProxy, newProxy);
  await checkCurrentIP(newPage);

  log.ok(`IG browser rotated`);
  return { igBrowser: newBrowser, igPage: newPage, currentProxy: newProxy };
}

// ════════════════════════════════════════════════════════════════════
// PROCESS BATCH — loop tới khi đủ batchSize success cho 1 main
// ════════════════════════════════════════════════════════════════════
async function processBatchForMain(
  mainAccount,
  pool,
  proxyMgr,
  fileIO,
  imap,
  config,
) {
  log.divider(`MAIN ACCOUNT: ${mainAccount.email}`);

  const batchSize = config.TONLINE?.BATCH_SIZE ?? MAX_ALIASES_PER_ACCOUNT;
  let tOnlineBrowser = null;
  let tOnlinePage = null;
  let tOnlineActivePage = null;
  let igBrowser = null;
  let igPage = null;
  let currentProxy = null;
  let updatedPool = [...pool];
  let totalSuccess = 0;
  let totalFailed = 0;
  let totalProcessed = 0;
  let rateLimited = false;
  const allFailedEmails = [];

  // Đếm IG accounts đã chạy với proxy hiện tại (để rotate sau N acc)
  let igAccountsOnCurrentProxy = 0;
  let consecutivePhaseFails = 0;

  try {
    // STEP A: Setup T-Online
    const tonlineSetup = await setupTOnlineWithRetry(
      mainAccount,
      proxyMgr,
      config,
    );
    tOnlineBrowser = tonlineSetup.tOnlineBrowser;
    tOnlinePage = tonlineSetup.tOnlinePage;
    tOnlineActivePage = tonlineSetup.tOnlineActivePage;
    currentProxy = tonlineSetup.currentProxy;

    const useProxy = proxyMgr.enabled && !!currentProxy;

    // STEP B: Launch IG browser (dùng cùng proxy với T-Online ban đầu)
    log.divider("Launch IG browser");
    igBrowser = await launchBrowser(
      config,
      useProxy,
      currentProxy,
      igWindow(config),
    );
    igPage = await igBrowser.newPage();
    await authProxyOnPage(igPage, useProxy, currentProxy);
    await checkCurrentIP(igPage);

    // STEP C: Main batch loop
    let batchLoop = 0;
    while (totalSuccess < batchSize && batchLoop < MAX_BATCH_LOOPS) {
      batchLoop++;
      log.divider(
        `BATCH LOOP ${batchLoop}/${MAX_BATCH_LOOPS} — ${totalSuccess}/${batchSize} success so far`,
      );

      // STEP 1: Reconcile (verify T-Online session trước)
      log.divider("STEP 1: Reconcile aliases");

      // ★ Verify T-Online session còn sống
      const tonlineUrl = tOnlineActivePage.url();
      const sessionAlive =
        tonlineUrl.includes("email.t-online.de") &&
        !tonlineUrl.includes("accounts.login") &&
        !tonlineUrl.includes("login.idm.telekom.com");

      if (!sessionAlive) {
        log.err(
          `T-Online session DEAD (url=${tonlineUrl.slice(0, 80)}) — bỏ main này`,
        );
        return {
          processedCount: totalProcessed,
          successCount: totalSuccess,
          failedEmails: allFailedEmails,
          remainingPool: updatedPool,
          fullyDone: false,
          rateLimited: false,
          validationStuck: false,
          tonlineDead: true, // ★ NEW
        };
      }

      const successSet = await fileIO.readSuccessEmails();
      const failedSet = await fileIO.readFailedEmails();
      const is681Set = await fileIO.read681Emails();
      const captchaSet = await fileIO.readCaptchaEmails();

      for (const e of is681Set) failedSet.delete(e);
      for (const e of successSet) failedSet.delete(e);
      for (const e of captchaSet) failedSet.delete(e);

      let kept = [],
        deleted = [],
        orphans = [];
      try {
        const reconcileResult = await reconcileAliases(
          tOnlineActivePage,
          successSet,
          failedSet,
          is681Set,
          captchaSet,
          mainAccount.email,
        );
        kept = reconcileResult.kept;
        deleted = reconcileResult.deleted;
        orphans = reconcileResult.orphans;
      } catch (e) {
        log.err(`Reconcile fail: ${e.message} — có thể T-Online logout`);

        // Re-verify URL
        const urlAfter = tOnlineActivePage.url();
        if (
          !urlAfter.includes("email.t-online.de") ||
          urlAfter.includes("accounts.login")
        ) {
          log.err(`T-Online session DEAD sau reconcile fail — bỏ main`);
          return {
            processedCount: totalProcessed,
            successCount: totalSuccess,
            failedEmails: allFailedEmails,
            remainingPool: updatedPool,
            fullyDone: false,
            rateLimited: false,
            validationStuck: false,
            tonlineDead: true,
          };
        }
        // URL OK nhưng reconcile fail → throw để outer catch
        throw e;
      }
      log.ok(
        `Reconcile: ${kept.length} kept, ${deleted.length} deleted, ${orphans.length} orphans`,
      );

      const successForThisMain = await fileIO.countSuccessForMain(
        mainAccount.email,
      );
      const count681ForThisMain = await fileIO.count681ForMain(
        mainAccount.email,
      );
      const captchaForThisMain = await fileIO.countCaptchaForMain(
        mainAccount.email,
      ); // ★ NEW
      const totalSuccessAndGold =
        successForThisMain + count681ForThisMain + captchaForThisMain;

      if (totalSuccessAndGold > totalSuccess) {
        log.info(
          `Sync totalSuccess: ${totalSuccess} → ${totalSuccessAndGold} ` +
            `(${successForThisMain} success + ${count681ForThisMain} 681 + ${captchaForThisMain} captcha)`,
        );
        totalSuccess = totalSuccessAndGold;
      }

      if (totalSuccess >= batchSize) {
        log.ok(
          `Already reached ${batchSize} success (incl. 681) — done with this main`,
        );
        break;
      }

      // STEP 2: Alias bù
      log.divider("STEP 2: Alias batch");
      const newAliasTarget = batchSize - kept.length - orphans.length;

      let aliasedNew = [];
      if (newAliasTarget <= 0) {
        log.info(
          `Đã đủ slot: kept=${kept.length} + orphans=${orphans.length} ≥ ${batchSize}, skip alias`,
        );
      } else if (updatedPool.length === 0 && orphans.length === 0) {
        log.err("🔴 POOL EMAIL CẠN + không còn orphan — dừng worker");
        // Return special flag để runMain dừng luôn
        return {
          processedCount: totalProcessed,
          successCount: totalSuccess,
          failedEmails: allFailedEmails,
          remainingPool: updatedPool,
          fullyDone: false,
          rateLimited: false,
          validationStuck: false,
          poolExhausted: true, // ★ NEW
        };
      } else if (updatedPool.length === 0) {
        log.info(`Pool rỗng nhưng có ${orphans.length} orphan`);
      } else {
        log.info(
          `Need ${newAliasTarget} new alias(es) (${batchSize} - kept ${kept.length} - orphans ${orphans.length})`,
        );

        let safetyLoop = 0;
        let aliasStopReason = null;
        while (
          aliasedNew.length < newAliasTarget &&
          updatedPool.length > 0 &&
          safetyLoop < 3
        ) {
          safetyLoop++;
          const remainingTarget = newAliasTarget - aliasedNew.length;
          log.info(
            `Alias inner-loop ${safetyLoop}: need ${remainingTarget} more, pool has ${updatedPool.length}`,
          );

          const {
            added,
            pool: newPool,
            stopReason,
          } = await aliasBatch(tOnlineActivePage, updatedPool, remainingTarget);
          aliasedNew.push(...added);
          updatedPool = newPool;
          aliasStopReason = stopReason;

          await fileIO.saveWorkingEmailPool(updatedPool);

          if (stopReason === "validation_stuck") {
            log.err(`🔴 Main validation stuck — bỏ main này, xoay lại sau`);
            return {
              processedCount: totalProcessed,
              successCount: totalSuccess,
              failedEmails: allFailedEmails,
              remainingPool: updatedPool,
              fullyDone: false,
              rateLimited: false,
              validationStuck: true,
            };
          }

          if (stopReason === "rate_limited") {
            log.err(`❌ Main rate-limited — bỏ main này, qua main khác`);
            rateLimited = true;
            break;
          }

          if (added.length === 0 && stopReason !== "target_reached") {
            log.warn(`Inner-loop: 0 alias added (stop: ${stopReason}) — break`);
            break;
          }
        }

        log.ok(
          `Aliased this round: ${aliasedNew.length}/${newAliasTarget} (last stop: ${aliasStopReason})`,
        );
        await fileIO.saveWorkingEmailPool(updatedPool);
      }

      const emailsToProcess = [...orphans, ...aliasedNew];

      if (emailsToProcess.length === 0) {
        if (rateLimited) {
          log.warn(
            `Loop ${batchLoop}: rate-limited và không alias được con nào — out`,
          );
        } else {
          log.warn(
            `Loop ${batchLoop}: không có email nào để chạy IG — dừng main`,
          );
        }
        log.warn(
          `(success=${totalSuccess}/${batchSize}, pool=${updatedPool.length})`,
        );
        break;
      }

      log.info(
        `Loop ${batchLoop} sẽ chạy IG cho ${emailsToProcess.length} email (${orphans.length} orphans + ${aliasedNew.length} new)`,
      );

      // STEP 3: IG flow
      log.divider(`STEP 3: IG FLOW — ${emailsToProcess.length} email(s)`);

      const loopFailedEmails = [];
      for (let i = 0; i < emailsToProcess.length; i++) {
        if (totalSuccess >= batchSize) {
          log.ok(`Đủ ${batchSize} success — bỏ qua các email còn lại`);
          break;
        }

        // ★★ ROTATE IG PROXY mỗi N acc ★★
        if (
          igAccountsOnCurrentProxy > 0 &&
          igAccountsOnCurrentProxy % IG_ROTATE_EVERY_N_ACCOUNTS === 0
        ) {
          log.info(
            `🔄 Đã chạy ${igAccountsOnCurrentProxy} acc với proxy hiện tại — rotate`,
          );
          try {
            const rotated = await rotateIgBrowser(
              igBrowser,
              mainAccount,
              proxyMgr,
              config,
              `rotate_every_${IG_ROTATE_EVERY_N_ACCOUNTS}`,
            );
            igBrowser = rotated.igBrowser;
            igPage = rotated.igPage;
            igAccountsOnCurrentProxy = 0;
          } catch (e) {
            log.err(`Rotate IG fail: ${e.message} — tiếp tục với proxy cũ`);
          }
        }

        const email = emailsToProcess[i];
        log.info(
          `[Loop ${batchLoop} | IG ${i + 1}/${emailsToProcess.length}] ${email} (success: ${totalSuccess}/${batchSize}, ig_acc_on_proxy: ${igAccountsOnCurrentProxy + 1}/${IG_ROTATE_EVERY_N_ACCOUNTS})`,
        );
        // ★ Retry tối đa 3 lần nếu NEED_PROXY_ROTATION
        let result;
        let rotationRetries = 0;
        const MAX_ROTATION_RETRIES = 3;

        while (true) {
          result = await processIgAccount(
            igPage,
            email,
            mainAccount,
            fileIO,
            imap,
            config,
          );

          if (!result.needRotate) break;

          rotationRetries++;
          if (rotationRetries > MAX_ROTATION_RETRIES) {
            log.err(
              `${email} — đã rotate ${MAX_ROTATION_RETRIES} lần vẫn fail load page, mark as failed`,
            );
            // Write fail thật sau khi exhaust retry
            await fileIO.writeFailed(
              email,
              "<no_password>",
              mainAccount,
              `${result.rotationReason} (exhausted ${MAX_ROTATION_RETRIES} rotations)`,
            );
            result = {
              success: false,
              error: result.rotationReason,
              email,
            };
            break;
          }

          log.warn(
            `🔄 ${email}: ${result.rotationReason} — rotate proxy (retry ${rotationRetries}/${MAX_ROTATION_RETRIES})`,
          );

          try {
            const rotated = await rotateIgBrowser(
              igBrowser,
              mainAccount,
              proxyMgr,
              config,
              `need_rotation_${rotationRetries}`,
            );
            igBrowser = rotated.igBrowser;
            igPage = rotated.igPage;
            igAccountsOnCurrentProxy = 0;
          } catch (e) {
            log.err(`Rotate fail: ${e.message} — abort retry, mark as failed`);
            await fileIO.writeFailed(
              email,
              "<no_password>",
              mainAccount,
              `${result.rotationReason} (rotate fail: ${e.message})`,
            );
            result = {
              success: false,
              error: result.rotationReason,
              email,
            };
            break;
          }

          await delay(3000); // chờ proxy mới settle
        }

        totalProcessed++;
        igAccountsOnCurrentProxy++;

        if (result.success) {
          totalSuccess++;
          consecutivePhaseFails = 0; // reset counter khi có success
        } else {
          totalFailed++;
          loopFailedEmails.push(email);
          allFailedEmails.push(email);

          // ★ Detect lỗi liên quan tới IP/proxy
          const isProxyRelatedFail =
            result.error &&
            (result.error.includes("PHASE1_LOAD_FAIL") ||
              result.error.includes("PHASE1_SUBMIT_FAIL") ||
              result.error.includes("PHASE2_RESET_PAGE_FAIL") ||
              result.error.includes("timeout") ||
              result.error.includes("net::ERR_") ||
              result.error.includes("ECONNRESET"));

          if (isProxyRelatedFail) {
            consecutivePhaseFails++;
            log.warn(
              `Proxy-related fail (${consecutivePhaseFails} consecutive) → rotate IG`,
            );
            try {
              const rotated = await rotateIgBrowser(
                igBrowser,
                mainAccount,
                proxyMgr,
                config,
                `proxy_fail_${result.error?.split(":")[0] || "unknown"}`,
              );
              igBrowser = rotated.igBrowser;
              igPage = rotated.igPage;
              igAccountsOnCurrentProxy = 0;
              consecutivePhaseFails = 0;
            } catch (e) {
              log.err(`Rotate IG fail: ${e.message}`);
            }
          } else {
            consecutivePhaseFails = 0; // không phải proxy fail → reset
          }
        }

        if (i < emailsToProcess.length - 1) {
          log.info("Waiting 2s before next account...");
          await delay(2000);
        }
      }

      log.ok(
        `Loop ${batchLoop} done: ${totalSuccess}/${batchSize} success (incl. 681), ${loopFailedEmails.length} failed this round`,
      );

      // STEP 4: Cleanup failed aliases
      if (loopFailedEmails.length > 0) {
        log.divider(
          `STEP 4: CLEANUP — delete ${loopFailedEmails.length} failed alias(es)`,
        );
        try {
          await gotoAliasPage(tOnlineActivePage);
          const failedLocals = loopFailedEmails.map((e) => localPart(e));
          const result = await deleteAliases(
            tOnlineActivePage,
            failedLocals,
            mainAccount.email,
          );
          log.ok(
            `Cleanup: ${result.deleted.length} deleted / ${result.failed.length} failed`,
          );
        } catch (e) {
          log.err(`Cleanup error: ${e.message}`);
        }
      }

      if (rateLimited) {
        log.warn(`Main rate-limited — không loop thêm, qua main khác`);
        break;
      }

      if (
        loopFailedEmails.length === emailsToProcess.length &&
        updatedPool.length === 0
      ) {
        log.warn(
          `Loop ${batchLoop}: tất cả đều fail và pool rỗng — không loop thêm`,
        );
        break;
      }
    }

    if (batchLoop >= MAX_BATCH_LOOPS) {
      log.warn(
        `Hit MAX_BATCH_LOOPS (${MAX_BATCH_LOOPS}) — dừng main dù chưa đủ ${batchSize} success`,
      );
    } else if (totalSuccess >= batchSize) {
      log.ok(`✅ Đạt mục tiêu ${batchSize} success cho ${mainAccount.email}`);
    }
  } catch (e) {
    log.err(`Batch error: ${e.message}`);
  } finally {
    await safeClose(igBrowser, "IG browser");
    await safeClose(tOnlineBrowser, "T-Online browser");
  }

  return {
    processedCount: totalProcessed,
    successCount: totalSuccess,
    failedEmails: allFailedEmails,
    remainingPool: updatedPool,
    fullyDone: totalSuccess >= batchSize,
    rateLimited,
    validationStuck: false,
  };
}

// ════════════════════════════════════════════════════════════════════
// MAIN ENTRY
// ════════════════════════════════════════════════════════════════════
async function runMain(config) {
  installErrorHandlers();

  console.log(`
╔═══════════════════════════════════════════════╗
║   Instagram Password Reset Automation        ║
║   + T-Online Auto Alias / Cleanup            ║
║         IMAP: ${config.IMAP.host.padEnd(28)}║
║         Data: ${config.PATHS.MAIN_ACCOUNTS.padEnd(28)}║
╚═══════════════════════════════════════════════╝
  `);

  const fileIO = createFileIO(config);
  const imap = createImapClient(config);

  const mainAccounts = await fileIO.readMainAccounts();
  if (!mainAccounts.length) {
    log.err("No main accounts found");
    return;
  }

  const proxyMgr = createProxyManager(config);
  const initStats = proxyMgr.getStats();
  log.proxy(`Mode: ${proxyMgr.mode}, enabled: ${proxyMgr.enabled}`);

  if (proxyMgr.mode === "proxy_file") {
    log.proxy(
      `Pool: ${initStats.total} proxies loaded, ${initStats.alive} alive`,
    );
  } else if (proxyMgr.mode === "http_static") {
    const addr = config.PROXY?.address || "(none)";
    log.proxy(`Static: ${addr}`);
  } else if (proxyMgr.mode === "api_socks5") {
    log.proxy(`API: ${config.PROXY?.apiUrl || "(none)"}`);
  } else {
    log.proxy(`Mode "${proxyMgr.mode}" — no extra info`);
  }

  log.proxy(`IG rotate every: ${IG_ROTATE_EVERY_N_ACCOUNTS} accounts`);

  let pool = await fileIO.readWorkingEmailPool();

  let totalSuccess = 0;
  let totalFailed = 0;
  let totalProcessed = 0;

  let accountsQueue = [...mainAccounts];
  const stuckAccounts = new Set();

  while (accountsQueue.length > 0) {
    if (pool.length === 0) {
      log.err(
        `🔴 POOL EMAIL CẠN trước khi xử lý ${accountsQueue.length} main còn lại — dừng worker`,
      );
      break;
    }

    const mainAccount = accountsQueue.shift();

    if (stuckAccounts.has(mainAccount.email)) {
      log.warn(
        `⏭️  Skipping ${mainAccount.email} (already had validation stuck)`,
      );
      continue;
    }

    const result = await processBatchForMain(
      mainAccount,
      pool,
      proxyMgr,
      fileIO,
      imap,
      config,
    );

    const stats = proxyMgr.getStats();
    log.proxy(
      `Stats: ${stats.alive}/${stats.total} alive, ${stats.dead} dead, ${stats.assignedMains} mains assigned`,
    );

    totalSuccess += result.successCount;
    totalFailed += result.failedEmails.length;
    totalProcessed += result.processedCount;
    pool = result.remainingPool;

    await fileIO.saveWorkingEmailPool(pool);

    log.divider(`BATCH SUMMARY — ${mainAccount.email}`);
    log.info(`Processed: ${result.processedCount}`);
    log.info(`Success:   ${result.successCount}`);
    log.info(`Failed:    ${result.failedEmails.length}`);
    log.info(`Pool left: ${pool.length}`);
    log.info(
      `Status:    ${result.fullyDone ? "FULLY_DONE" : result.rateLimited ? "RATE_LIMITED" : result.validationStuck ? "VALIDATION_STUCK" : "PARTIAL"}`,
    );

    if (result.poolExhausted) {
      log.err(`🔴 POOL EMAIL CẠN — dừng worker, không chạy main tiếp theo`);
      log.err(
        `Còn ${accountsQueue.length} main chưa xử lý trong queue — sẽ chạy ở lần sau khi pool có mail`,
      );
      break; // ★ Out khỏi while loop
    }

    if (result.validationStuck) {
      log.err(
        `🔴 ${mainAccount.email} had validation stuck — re-queueing to end`,
      );
      stuckAccounts.add(mainAccount.email);
      accountsQueue.push(mainAccount);
      log.info(
        `Accounts left in queue: ${accountsQueue.length}, trying others first...`,
      );
    } else if (result.fullyDone) {
      try {
        await fileIO.moveMainAccountToDone(mainAccount.email);
      } catch (e) {
        log.err(`Cannot move main to done: ${e.message}`);
      }
    } else if (result.rateLimited) {
      log.warn(
        `Main ${mainAccount.email} bị rate-limit — KHÔNG move sang done, sẽ thử lại lần chạy sau`,
      );
    }

    log.info("Waiting 5s before next main account...");
    await delay(5000);
  }

  console.log(`
╔═══════════════════════════════════════════════╗
║              Processing Complete              ║
║  📊 Processed: ${totalProcessed.toString().padEnd(30)}║
║  ✅ Successful: ${totalSuccess.toString().padEnd(29)}║
║  ❌ Failed:     ${totalFailed.toString().padEnd(29)}║
║  📦 Pool left:  ${pool.length.toString().padEnd(29)}║
╚═══════════════════════════════════════════════╝
  `);
}

module.exports = { runMain, processBatchForMain };
