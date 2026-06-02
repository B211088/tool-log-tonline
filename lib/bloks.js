"use strict";

const {
  delay,
  randomDelay,
  log,
  PhoneOnlyError,
  AccountNotFoundError,
  BotDetectedError,
} = require("./utils");

const INPUT_LABELS = [
  "Mobile number",
  "Phone number",
  "Email",
  "Username",
  "Mobilnummer",
  "Số di động",
];

const SUBMIT_LABELS = [
  "Continue",
  "Further",
  "Next",
  "Weiter",
  "Tiếp tục",
  "Continuar",
  "Continuer",
  "Continua",
  "Avançar",
];

const PHONE_PATTERNS = [
  "We have sent a code to +",
  "We've sent a code to +",
  "We sent a code to +",
  "code to +",
  "Wir haben einen Code an +",
  "Hemos enviado un código al +",
  "Nous avons envoyé un code au +",
  "Đã gửi mã đến +",
];

const EMAIL_CONFIRM_PATTERNS = [
  "Check your emails",
  "Check your email",
  "We sent you an email",
  "We've sent you an email",
  "We sent you a link",
  "We've sent you a link",
  "Wir haben dir eine E-Mail",
  "Kiểm tra email",
  "Revisa tu correo",
  "Vérifie ton e-mail",
  "Confirm your profile",
];

async function submitEmailViaBloks(page, email, typeDelay = 50) {
  log.mobile("Submitting email via Bloks UI");

  const inputSelector = await findInputSelector(page);
  if (!inputSelector) {
    await dumpInputs(page);
    throw new Error("Bloks input field not found");
  }

  await typeIntoInput(page, inputSelector, email, typeDelay);
  log.ok(`Typed email: ${email}`);

  await clickSubmitButton(page);

  log.info("Waiting for confirm page or choose-login screen...");

  const result = await page
    .waitForFunction(
      () => {
        const phonePattern = /\+\s*\d|\*{2,}.*\d{2}|\+\d{1,3}\s/;

        const spans = Array.from(document.querySelectorAll("span"));
        for (const s of spans) {
          const txt = (s.textContent || "").trim();

          if (phonePattern.test(txt) && txt.length < 60) {
            if (!txt.includes("@")) {
              return { type: "phone", target: txt };
            }
          }

          if (
            txt === "Check your email" ||
            txt.startsWith("Check your email") ||
            txt.startsWith("We sent ")
          ) {
            const allText = document.body.innerText || "";
            const phoneMatch = allText.match(/\+\d[\d\s\*]+\d/);
            const emailMatch = allText.match(/[\w\.\*]+@[\w\.\-]+/);

            if (phoneMatch && !emailMatch) {
              return { type: "phone", target: phoneMatch[0].trim() };
            }
            return {
              type: "confirm_page",
              target: emailMatch ? emailMatch[0].trim() : "",
            };
          }

          if (txt === "Choose a way to log in") {
            return { type: "choose_login" };
          }
        }
        return false;
      },
      { timeout: 20000, polling: 500 },
    )
    .then((h) => h.jsonValue())
    .catch(() => ({ type: "timeout" }));

  if (result.type === "phone") {
    log.warn(`Phone detected on confirm page: ${result.target}`);
    return { ok: false, case: "A", reason: "phone", target: result.target };
  }

  if (result.type === "confirm_page") {
    log.ok(`Confirmation page detected (Case A) → ${result.target}`);
    return { ok: true, case: "A", target: result.target };
  }

  if (result.type === "choose_login") {
    log.ok("'Choose a way to log in' screen detected (Case B)");
    return { ok: true, case: "B" };
  }

  throw new Error(
    "submit_timeout: neither confirm page nor choose-login screen appeared",
  );
}

// ════════════════════════════════════════════════════════════════════
async function findInputSelector(page) {
  for (const lbl of INPUT_LABELS) {
    const sel = `input[aria-label="${lbl}"]`;
    if (await page.$(sel)) {
      log.ok(`Bloks input found: aria-label="${lbl}"`);
      return sel;
    }
  }

  // Fallback via data-bloks-name
  const found = await page.evaluate(() => {
    const inp = document.querySelector(
      'input[data-bloks-name="bk.components.TextInput"]',
    );
    if (inp) {
      inp.setAttribute("data-tagged", "1");
      return true;
    }
    return false;
  });
  if (found) {
    log.ok("Bloks input found via data-bloks-name");
    return 'input[data-tagged="1"]';
  }
  return null;
}

async function dumpInputs(page) {
  const all = await page.evaluate(() =>
    Array.from(document.querySelectorAll("input"))
      .map((i) => ({
        name: i.name || "",
        ariaLabel: i.getAttribute("aria-label") || "",
        type: i.type || "",
        placeholder: i.placeholder || "",
      }))
      .filter((x) => x.name || x.ariaLabel || x.placeholder),
  );
  log.warn("Available inputs on page:");
  all.forEach((inp, i) => console.log(`   [${i}] ${JSON.stringify(inp)}`));
}

async function typeIntoInput(page, selector, value, baseDelay) {
  await page.click(selector);
  await randomDelay(300, 600);

  // Clear
  await page.evaluate((sel) => {
    const inp = document.querySelector(sel);
    if (inp) {
      inp.focus();
      inp.value = "";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      inp.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }, selector);
  await randomDelay(200, 400);

  // Type with random per-char delay
  for (const char of value) {
    await page.keyboard.type(char, {
      delay: baseDelay + Math.floor(Math.random() * 80),
    });
  }

  // Final dispatch để Bloks validate
  await page.evaluate((sel) => {
    const inp = document.querySelector(sel);
    if (inp) {
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      inp.dispatchEvent(new Event("change", { bubbles: true }));
      inp.dispatchEvent(new Event("blur", { bubbles: true }));
    }
  }, selector);
  await randomDelay(700, 1100);
}

async function clickSubmitButton(page) {
  // STEP 1: Force pointer-events đúng
  await page.evaluate((labels) => {
    function findButton() {
      for (const lbl of labels) {
        const btn = document.querySelector(
          `[role="button"][aria-label="${lbl}"]`,
        );
        if (btn) return btn;
      }
      const all = Array.from(document.querySelectorAll('[role="button"]'));
      for (const lbl of labels) {
        const btn = all.find((b) => b.textContent.trim() === lbl);
        if (btn) return btn;
      }
      // Fallback: button có background IG blue
      for (const b of all) {
        const inner = b.querySelector('[style*="rgb(0, 100, 224)"]');
        if (inner) return b;
      }
      return null;
    }

    const btn = findButton();
    if (!btn) return;

    let cur = btn;
    while (cur && cur !== document.body) {
      cur.style.setProperty("pointer-events", "auto", "important");
      cur = cur.parentElement;
    }
    btn
      .querySelectorAll("*")
      .forEach((el) =>
        el.style.setProperty("pointer-events", "none", "important"),
      );
    btn.setAttribute("data-clickme", "1");
  }, SUBMIT_LABELS);

  await randomDelay(250, 450);

  // STEP 2: Get button info
  const info = await page.evaluate(() => {
    const btn = document.querySelector('[data-clickme="1"]');
    if (!btn) return { ok: false, reason: "not_found" };
    if (btn.getAttribute("aria-disabled") === "true") {
      return { ok: false, reason: "disabled" };
    }
    const r = btn.getBoundingClientRect();
    return {
      ok: true,
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
      label:
        btn.getAttribute("aria-label") ||
        btn.textContent.trim().substring(0, 30),
    };
  });

  if (!info.ok) {
    if (info.reason === "disabled") {
      throw new BotDetectedError(
        "Submit button disabled — input may be invalid or rate-limited",
      );
    }
    throw new Error("Submit button not found");
  }

  // STEP 3: Real mouse click (IG Bloks chỉ accept isTrusted=true)
  await humanLikeMouseClick(page, info.x, info.y);
  log.ok(
    `Mouse click on "${info.label}" at (${Math.round(info.x)}, ${Math.round(info.y)})`,
  );

  // Cleanup
  await page.evaluate(() => {
    document
      .querySelectorAll('[data-clickme="1"]')
      .forEach((el) => el.removeAttribute("data-clickme"));
  });

  await delay(2500);
}

async function humanLikeMouseClick(page, x, y) {
  const offsetX = Math.floor(Math.random() * 60) - 30;
  const offsetY = Math.floor(Math.random() * 60) - 30;
  await page.mouse.move(x + offsetX, y + offsetY, { steps: 8 });
  await randomDelay(120, 250);
  await page.mouse.move(x, y, { steps: 6 });
  await randomDelay(80, 180);
  await page.mouse.down();
  await randomDelay(50, 120);
  await page.mouse.up();
}

async function waitForConfirmation(page) {
  log.info("Waiting for confirmation page...");

  try {
    const handle = await page.waitForFunction(
      ({ phone, email }) => {
        const body = document.body.innerText;
        for (const p of phone)
          if (body.includes(p)) return { type: "phone", matched: p };
        for (const p of email)
          if (body.includes(p)) return { type: "email", matched: p };
        return null;
      },
      { timeout: 20000 },
      { phone: PHONE_PATTERNS, email: EMAIL_CONFIRM_PATTERNS },
    );

    const detected = await handle.jsonValue();

    if (detected.type === "phone") {
      log.warn(`Phone confirmation: "${detected.matched}"`);
      throw new PhoneOnlyError();
    }

    log.ok(`Email confirmation: "${detected.matched}"`);
    return true;
  } catch (e) {
    if (e instanceof PhoneOnlyError) throw e;

    const pageText = await page
      .evaluate(() => document.body.innerText.toLowerCase())
      .catch(() => "");

    if (
      pageText.includes("couldn't find your account") ||
      pageText.includes("no users found") ||
      pageText.includes("we can't find an account") ||
      pageText.includes("no se ha encontrado")
    ) {
      throw new AccountNotFoundError("Account not found on Instagram");
    }

    if (pageText.includes("try again later")) {
      throw new BotDetectedError("Rate limited by Instagram");
    }

    for (const p of PHONE_PATTERNS) {
      if (pageText.toLowerCase().includes(p.toLowerCase())) {
        throw new PhoneOnlyError();
      }
    }

    throw new Error("Did not redirect to confirmation page");
  }
}

module.exports = { submitEmailViaBloks };
