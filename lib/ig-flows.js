"use strict";

const { delay, log } = require("./utils");
const { safeGoto } = require("./browser");

// ════════════════════════════════════════════════════════════════════
// COOKIE POPUP
// ════════════════════════════════════════════════════════════════════
async function handleInstagramCookiePopup(page) {
  try {
    await page.waitForFunction(
      () =>
        Array.from(document.querySelectorAll("h2")).some(
          (h2) =>
            h2.innerText.includes("Allow the use of cookies") ||
            h2.innerText.includes("Die Verwendung von Cookies"),
        ),
      { timeout: 5000 },
    );
    await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll("button")).find(
        (b) =>
          b.innerText.includes("Allow all cookies") ||
          b.innerText.includes("Alle Cookies erlauben"),
      );
      btn?.click();
    });
    log.info("Cookie popup accepted");
  } catch {}
}

async function clickButtonByText(
  page,
  text,
  role = '[role="button"]',
  timeout = 8000,
) {
  try {
    await page.waitForFunction(
      (t, r) =>
        Array.from(document.querySelectorAll(r)).some(
          (el) => el.textContent.trim() === t,
        ),
      { timeout },
      text,
      role,
    );
    await page.evaluate(
      (t, r) => {
        const el = Array.from(document.querySelectorAll(r)).find(
          (el) => el.textContent.trim() === t,
        );
        el?.click();
      },
      text,
      role,
    );
    log.ok(`Clicked "${text}"`);
    return true;
  } catch {
    return false;
  }
}

// ════════════════════════════════════════════════════════════════════
// CONSENT FLOW
// ════════════════════════════════════════════════════════════════════
const CONSENT_BUTTON_PRIORITY = [
  "Agree",
  "OK",
  "Get started",
  "Continue (not disabled)",
  "Continue with personalized ads",
  "Decline optional cookies",
  "Not now",
];

async function handleConsent(page, config) {
  log.info("Handling consent page");

  for (const label of CONSENT_BUTTON_PRIORITY) {
    const clicked = await clickConsentButton(page, label);
    if (!clicked) continue;

    log.ok(`Clicked "${label}"`);
    await delay(2000);

    if (label === "Not now") await handlePostNotNow(page);
    if (label === "Get started") await selectFreeAdsRadio(page);

    return;
  }

  // Fallback: confirm_linking radio
  if (await tryConfirmLinkingRadio(page, config)) return;

  log.warn("No consent button found — skipping");
  await delay(config.DELAYS.PAGE_LOAD);
}

async function clickConsentButton(page, labelStr) {
  return page
    .evaluate((label) => {
      const buttons = Array.from(document.querySelectorAll('[role="button"]'));
      const btn = buttons.find((el) => {
        const t = el.textContent;
        if (label === "Agree") return t.trim() === "Agree";
        if (label === "OK") return t.trim() === "OK";
        if (label === "Get started") return t.trim() === "Get started";
        if (label === "Continue (not disabled)")
          return (
            t.trim() === "Continue" &&
            el.getAttribute("aria-disabled") !== "true"
          );
        if (label === "Continue with personalized ads")
          return t.includes("Continue with personalized ads");
        if (label === "Decline optional cookies")
          return t.includes("Decline optional cookies");
        if (label === "Not now") return t.trim() === "Not now";
        return false;
      });
      if (btn) {
        btn.click();
        return true;
      }
      return false;
    }, labelStr)
    .catch(() => false);
}

async function handlePostNotNow(page) {
  await page
    .waitForFunction(
      () =>
        Array.from(document.querySelectorAll('[role="button"]')).some((el) =>
          el.textContent.includes("Decline optional cookies"),
        ),
      { timeout: 6000 },
    )
    .catch(() => {});

  const declined = await page
    .evaluate(() => {
      const btn = Array.from(document.querySelectorAll('[role="button"]')).find(
        (el) => el.textContent.includes("Decline optional cookies"),
      );
      if (btn) {
        btn.click();
        return true;
      }
      return false;
    })
    .catch(() => false);

  if (declined) {
    log.ok('Clicked "Decline optional cookies"');
    await delay(2000);
  }
}

async function selectFreeAdsRadio(page) {
  await page
    .waitForFunction(
      () =>
        document.querySelector('input[value="PA"]') !== null ||
        Array.from(document.querySelectorAll('[role="radio"]')).some((el) =>
          el.textContent.includes("Use free of charge with ads"),
        ),
      { timeout: 8000 },
    )
    .catch(() => {});

  await page
    .evaluate(() => {
      const radio = document.querySelector('input[value="PA"]');
      if (radio) {
        const roleBtn = radio.closest('[role="radio"]');
        if (roleBtn) {
          roleBtn.click();
          return;
        }
        radio.checked = true;
        ["click", "change", "input"].forEach((e) =>
          radio.dispatchEvent(new Event(e, { bubbles: true })),
        );
        return;
      }
      const radioDiv = Array.from(
        document.querySelectorAll('[role="radio"]'),
      ).find((el) => el.textContent.includes("Use free of charge with ads"));
      radioDiv?.click();
    })
    .catch(() => {});

  log.ok('Selected "Use free of charge with ads"');
  await delay(1000);
}

async function tryConfirmLinkingRadio(page, config) {
  const clicked = await page
    .evaluate(() => {
      const radio = document.querySelector('input[value="confirm_linking"]');
      if (radio) {
        const roleBtn = radio.closest('[role="radio"]');
        if (roleBtn) {
          roleBtn.click();
          return true;
        }
        radio.checked = true;
        ["click", "change", "input"].forEach((e) =>
          radio.dispatchEvent(new Event(e, { bubbles: true })),
        );
        return true;
      }
      const radioDiv = Array.from(
        document.querySelectorAll('[role="radio"]'),
      ).find((el) => el.textContent.includes("Use data across accounts"));
      if (radioDiv) {
        radioDiv.click();
        return true;
      }
      return false;
    })
    .catch(() => false);

  if (!clicked) return false;

  log.ok("Selected radio option");
  await delay(1000);
  await page
    .evaluate(() => {
      const btn = Array.from(document.querySelectorAll('[role="button"]')).find(
        (b) =>
          (b.textContent.includes("Next") ||
            b.textContent.includes("Get started")) &&
          b.getAttribute("aria-disabled") !== "true",
      );
      btn?.click();
    })
    .catch(() => {});
  await delay(config.DELAYS.PAGE_LOAD);
  return true;
}

// ════════════════════════════════════════════════════════════════════
// BIRTHDAY CHALLENGE
// ════════════════════════════════════════════════════════════════════
async function handleBirthdayChallenge(page, config) {
  log.info("Handling birthday challenge");
  try {
    await page.waitForSelector('select[title="Month:"]', { timeout: 15000 });
  } catch {}

  await page.evaluate(() => {
    const monthSelect = document.querySelector('select[title="Month:"]');
    const daySelect = document.querySelector('select[title="Day:"]');
    const yearSelect = document.querySelector('select[title="Year:"]');
    if (!monthSelect || !daySelect || !yearSelect)
      throw new Error("Birthday fields not found");

    const setVal = (el, val) =>
      new Promise((res) => {
        el.focus();
        el.value = val.toString();
        ["input", "change", "blur"].forEach((e) =>
          el.dispatchEvent(new Event(e, { bubbles: true })),
        );
        setTimeout(res, 500);
      });

    const m = Math.floor(Math.random() * 12) + 1;
    const d = Math.floor(Math.random() * 28) + 1;
    const y = Math.floor(Math.random() * 31) + 1960;

    return setVal(monthSelect, m)
      .then(() => setVal(daySelect, d))
      .then(() => setVal(yearSelect, y))
      .then(
        () =>
          new Promise((res) =>
            setTimeout(() => {
              Array.from(document.querySelectorAll('[role="button"]'))
                .find((b) => b.textContent.trim() === "Next")
                ?.click();
              res();
            }, 1000),
          ),
      )
      .then(
        () =>
          new Promise((res) =>
            setTimeout(() => {
              Array.from(document.querySelectorAll("button"))
                .find((b) => b.textContent.trim() === "Yes")
                ?.click();
              res();
            }, 1500),
          ),
      );
  });

  log.ok("Birthday challenge completed");
  await delay(config.DELAYS.PAGE_LOAD);
}

// ════════════════════════════════════════════════════════════════════
// CHALLENGE ACTION (security code)
// ════════════════════════════════════════════════════════════════════
async function handleChallengeAction(page, mainAccount, get6DigitCode, config) {
  log.info("Handling challenge action");

  const isSuspicious = await page
    .evaluate(() =>
      Array.from(document.querySelectorAll("p")).some((p) =>
        p.innerText.includes("Suspicious Login Attempt"),
      ),
    )
    .catch(() => false);
  if (isSuspicious) throw new Error("ACCOUNT_FLAGGED_SUSPICIOUS_LOGIN");

  await page.evaluate(() => {
    Array.from(document.querySelectorAll('div[role="button"]'))
      .find((d) => d.textContent.includes("Continue"))
      ?.click();
  });
  await delay(5000);

  if (page.url().includes("challenge/action")) {
    const code = await get6DigitCode(mainAccount.email, mainAccount.password);
    await page.waitForSelector(
      'input[name="security_code"], input[id="security_code"]',
      { timeout: 10000 },
    );
    const codeInput = await page.$(
      'input[name="security_code"], input[id="security_code"]',
    );
    if (!codeInput) throw new Error("Security code input not found");
    await codeInput.type(code, { delay: config.DELAYS.TYPING });
    await delay(500);
    await page.evaluate(() => {
      Array.from(document.querySelectorAll('[role="button"]'))
        .find((b) => b.textContent.includes("Submit"))
        ?.click();
    });
    await delay(3000);
  }
}

// ════════════════════════════════════════════════════════════════════
// CODE ENTRY (auth_platform/codeentry)
// ════════════════════════════════════════════════════════════════════
async function handleCodeEntry(page, mainAccount, get6DigitCode, config) {
  log.info("Handling code entry");
  const code = await get6DigitCode(mainAccount.email, mainAccount.password);

  await page.waitForSelector('input[name="email"], input[type="text"]', {
    timeout: 10000,
  });
  const codeInput = await page.$('input[name="email"], input[type="text"]');
  if (!codeInput) throw new Error("Code input not found");

  await codeInput.type(code, { delay: config.DELAYS.TYPING });
  await delay(500);
  await page.evaluate(() => {
    Array.from(document.querySelectorAll('[role="button"]'))
      .find((b) => b.textContent.includes("Continue"))
      ?.click();
  });
  await delay(3000);
}

// ════════════════════════════════════════════════════════════════════
// AGE 18 RADIO + TERMS
// ════════════════════════════════════════════════════════════════════
async function selectAge18(page) {
  try {
    if (!(await page.$("#IGDSRadioButtonabove_18"))) return false;

    await page.evaluate(() => {
      const r = document.getElementById("IGDSRadioButtonabove_18");
      if (!r) return;
      const btn = r.closest('[role="button"]');
      if (btn) {
        btn.click();
        return;
      }
      r.checked = true;
      ["click", "change", "input"].forEach((e) =>
        r.dispatchEvent(new Event(e, { bubbles: true })),
      );
    });

    await page
      .waitForFunction(
        () => {
          const r = document.getElementById("IGDSRadioButtonabove_18");
          return r && r.getAttribute("aria-checked") === "true";
        },
        { timeout: 3000 },
      )
      .catch(() => {});
    return true;
  } catch {
    return false;
  }
}

async function handleTermsAndConditions(page, username, config) {
  log.info("Handling Terms & Conditions");
  await delay(1500);

  if (await selectAge18(page)) await delay(500);

  const hasNext = await page
    .evaluate(() =>
      Array.from(document.querySelectorAll('[role="button"]')).some(
        (el) =>
          el.textContent.trim() === "Next" &&
          el.getAttribute("aria-disabled") !== "true",
      ),
    )
    .catch(() => false);

  if (hasNext) {
    await clickButtonByText(page, "Next", '[role="button"]', 5000);
    await delay(2000);
    await selectAge18(page);
    await delay(500);
  }

  const agreed = await clickButtonByText(
    page,
    "Agree to Terms",
    '[role="button"]',
    10000,
  );
  if (!agreed) {
    await safeGoto(page, `https://www.instagram.com/${username}`);
    await delay(config.DELAYS.PAGE_LOAD);
    return;
  }

  await waitForTermsRedirect(page, username, config);
}

async function waitForTermsRedirect(page, username, config) {
  const start = Date.now();
  let retried = false;

  while (Date.now() - start < 20000) {
    await delay(1500);
    const url = page.url();

    if (url.includes("/terms/unblock/")) {
      if (!retried && Date.now() - start > 4000) {
        retried = true;
        await selectAge18(page);
        await delay(500);
        await clickButtonByText(
          page,
          "Agree to Terms",
          '[role="button"]',
          5000,
        ).catch(() => {});
      }
      continue;
    }

    if (
      url.includes("chrome-error://") ||
      url.includes("chromewebdata/") ||
      url.includes("/api/v1/")
    ) {
      await safeGoto(page, `https://www.instagram.com/${username}`);
      await delay(config.DELAYS.PAGE_LOAD);
      return;
    }

    if (
      url.includes("discover/ayml") ||
      url.includes("ig_sso_users") ||
      url === "https://www.instagram.com/" ||
      url === "https://www.instagram.com" ||
      url.includes(`instagram.com/${username}`)
    ) {
      await safeGoto(page, `https://www.instagram.com/${username}`);
      await delay(config.DELAYS.PAGE_LOAD);
      return;
    }
  }

  await safeGoto(page, `https://www.instagram.com/${username}`);
  await delay(config.DELAYS.PAGE_LOAD);
}

// ════════════════════════════════════════════════════════════════════
// LOGIN INCORRECT DETECTOR
// ════════════════════════════════════════════════════════════════════
async function detectLoginIncorrect(page) {
  return page.evaluate(() => {
    const incorrectPhrases = [
      "the login information you entered is incorrect",
      "sorry, your password was incorrect",
      "the password you entered is incorrect",
      "incorrect password",
    ];
    const spans = Array.from(document.querySelectorAll("span"));
    if (
      spans.some((s) =>
        incorrectPhrases.some((p) => s.textContent.toLowerCase().includes(p)),
      )
    )
      return true;

    const resetLink = document.querySelector(
      'a[href*="accounts/password/reset"]',
    );
    if (resetLink) {
      const parent = resetLink.closest("div.x1n2onr6");
      if (parent) {
        const t = parent.textContent.toLowerCase();
        if (t.includes("incorrect") || t.includes("find your account"))
          return true;
      }
    }

    const svgs = document.querySelectorAll('svg[viewBox="0 0 24 24"]');
    for (const svg of svgs) {
      const c = svg.closest("div.x1n2onr6.x1ja2u2z");
      if (c && c.textContent.toLowerCase().includes("incorrect")) return true;
    }
    return false;
  });
}

module.exports = {
  handleInstagramCookiePopup,
  clickButtonByText,
  handleConsent,
  handleBirthdayChallenge,
  handleChallengeAction,
  handleCodeEntry,
  handleTermsAndConditions,
  detectLoginIncorrect,
};
