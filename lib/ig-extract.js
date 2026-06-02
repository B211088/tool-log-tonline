"use strict";

const { delay, log } = require("./utils");
const { safeGoto } = require("./browser");
const {
  handleTermsAndConditions,
  handleCodeEntry,
  handleConsent,
  handleBirthdayChallenge,
  handleChallengeAction,
} = require("./ig-flows");

async function isLoggedIn(page) {
  const cookies = await page.cookies();
  const sessionId = cookies.find((c) => c.name === "sessionid");
  return !!(sessionId && sessionId.value);
}

// ════════════════════════════════════════════════════════════════════
// EXTRACT PROFILE INFO + COOKIES
// ════════════════════════════════════════════════════════════════════
const SAME_SITE_REVERSE_MAP = {
  None: "no_restriction",
  Lax: "lax",
  Strict: "strict",
};

async function extractProfileInfo(page, username, config) {
  const loggedIn = await isLoggedIn(page);
  if (!loggedIn) {
    throw new Error("Not logged in — sessionid missing");
  }

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (page.url().includes("/terms/unblock/")) {
      await handleTermsAndConditions(page, username, config);
    }

    await page
      .waitForFunction(
        () => {
          const ul = document.querySelector("ul.x78zum5.x1q0g3np.xieb3on");
          if (ul && ul.querySelectorAll("li").length >= 3) return true;
          return Array.from(document.querySelectorAll("h1, h2")).some((h) =>
            h.querySelector(
              "span.x1lliihq.x193iq5w.x6ikm8r.x10wlt62.xlyipyv.xuxw1ft",
            ),
          );
        },
        { timeout: 8000 },
      )
      .catch(() => {});

    const profileData = await page.evaluate(extractProfileFromDOM);

    const ok =
      profileData.username &&
      (profileData.domReady ||
        (profileData.posts !== null &&
          profileData.followers !== null &&
          profileData.following !== null));

    if (ok) {
      const cookies = await getSimplifiedCookies(page);
      log.ok(
        `Profile extracted (own, attempt ${attempt}): ${profileData.username} | ${profileData.posts ?? 0} | ${profileData.followers ?? 0} | ${profileData.following ?? 0}`,
      );
      return {
        username: profileData.username || username,
        posts: profileData.posts ?? "0",
        followers: profileData.followers ?? "0",
        following: profileData.following ?? "0",
        cookie: JSON.stringify(cookies),
      };
    }

    log.warn(`Own profile attempt ${attempt}: DOM not ready, reloading...`);
    await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
    await delay(3000);
  }

  // ── Fallback: lấy cookies từ page hiện tại + extract stats qua viewer ─
  log.warn("Own profile DOM never ready — fallback to viewer browser");

  const cookies = await getSimplifiedCookies(page);

  // Username từ URL nếu không có
  const urlFallback = await page
    .evaluate(() => ({
      username: window.location.pathname.split("/").filter(Boolean)[0] || "",
    }))
    .catch(() => ({ username: "" }));

  const finalUsername = urlFallback.username || username;

  // Launch viewer browser riêng
  const stats = await extractProfileViaViewer(finalUsername, config).catch(
    (e) => {
      log.warn(`viewer extract failed: ${e.message}`);
      return null;
    },
  );

  return {
    username: finalUsername,
    posts: stats?.posts || "0",
    followers: stats?.followers || "0",
    following: stats?.following || "0",
    cookie: JSON.stringify(cookies),
  };
}

const { launchBrowser } = require("./browser");

/**
 * Extract stats bằng "viewer account" — launch BROWSER RIÊNG (thứ 3),
 * không share gì với IG browser hiện tại. Dùng config.COOKIES.INITIAL.
 *
 * @param {string} username - username target cần xem stats
 * @param {object} config - phải có COOKIES.INITIAL + PROXY config
 * @param {object} opts - { useProxy, proxy } (optional, default từ config)
 */
async function extractProfileViaViewer(username, config, opts = {}) {
  log.info(`Extract via viewer browser: /${username}/`);

  const viewerCookies = config?.COOKIES?.INITIAL;
  if (!Array.isArray(viewerCookies) || viewerCookies.length === 0) {
    log.warn("COOKIES.INITIAL không có hoặc rỗng — skip viewer extract");
    return null;
  }

  const useProxy = opts.useProxy ?? config?.PROXY?.enabled ?? false;
  const proxy = opts.proxy ?? config?.PROXY?.address ?? null;

  let viewerBrowser = null;
  let viewerPage = null;

  try {
    log.info("Launching viewer browser (3rd browser)...");
    viewerBrowser = await launchBrowser(config, useProxy, proxy, {
      size: config.BROWSER.VIEWER_WINDOW_SIZE || config.BROWSER.WINDOW_SIZE,
      position:
        config.BROWSER.VIEWER_WINDOW_POSITION || config.BROWSER.WINDOW_POSITION,
    });
    viewerPage = await viewerBrowser.newPage();

    // Auth proxy nếu cần
    if (useProxy && proxy) {
      const parts = proxy.split(":");
      if (parts.length >= 4) {
        await viewerPage
          .authenticate({ username: parts[2], password: parts[3] })
          .catch(() => {});
      }
    }

    // 1. Vào homepage để có domain context
    await viewerPage.goto("https://www.instagram.com/", {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });
    await delay(1500);

    // 2. Clear cookies hiện tại
    try {
      const client = await viewerPage.target().createCDPSession();
      await client.send("Network.clearBrowserCookies");
    } catch (_) {}

    // 3. Import viewer cookies
    const cookiesToSet = viewerCookies
      .filter((c) => c && c.name && c.value !== undefined)
      .map((c) => {
        const out = {
          name: c.name,
          value: String(c.value),
          domain: c.domain || ".instagram.com",
          path: c.path || "/",
          httpOnly: !!c.httpOnly,
          secure: c.secure !== false,
        };
        if (c.expirationDate && isFinite(c.expirationDate)) {
          out.expires = Math.floor(c.expirationDate);
        }
        if (c.sameSite) {
          const map = {
            no_restriction: "None",
            lax: "Lax",
            strict: "Strict",
          };
          out.sameSite =
            map[String(c.sameSite).toLowerCase()] ||
            c.sameSite[0].toUpperCase() + c.sameSite.slice(1).toLowerCase();
        }
        return out;
      });

    await viewerPage.setCookie(...cookiesToSet);
    log.ok(`Viewer cookies imported: ${cookiesToSet.length}`);

    // 4. Goto profile target
    await viewerPage.goto(`https://www.instagram.com/${username}/`, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });
    await delay(3000);

    // 5. Đợi DOM stats render
    await viewerPage
      .waitForFunction(
        () => {
          for (const ul of document.querySelectorAll("ul")) {
            const lis = ul.querySelectorAll("li");
            if (lis.length >= 3) {
              const txt = ul.innerText.toLowerCase();
              if (
                txt.includes("post") &&
                txt.includes("follower") &&
                txt.includes("following")
              )
                return true;
            }
          }
          const header = document.querySelector("header");
          if (header) {
            const txt = header.innerText.toLowerCase();
            if (
              txt.includes("post") &&
              txt.includes("follower") &&
              txt.includes("following")
            )
              return true;
          }
          return false;
        },
        { timeout: 15000 },
      )
      .catch(() => log.warn("viewer stats DOM timeout"));

    await delay(1500);

    // 6. Extract
    const data = await viewerPage
      .evaluate(() => {
        const parseNum = (text) => {
          let n = text.replace(/,/g, "").replace(/\./g, "");
          if (/[KMBkmb]$/i.test(n)) {
            const u = n.slice(-1).toUpperCase();
            n =
              parseFloat(n.slice(0, -1)) *
              (u === "K" ? 1e3 : u === "M" ? 1e6 : 1e9);
          }
          return Math.floor(parseFloat(n)).toString();
        };

        let statsContainer = null;
        let containerType = "NONE";

        for (const ul of document.querySelectorAll("ul")) {
          const lis = ul.querySelectorAll("li");
          if (lis.length >= 3) {
            const txt = ul.innerText.toLowerCase();
            if (
              txt.includes("post") &&
              txt.includes("follower") &&
              txt.includes("following")
            ) {
              statsContainer = ul;
              containerType = "UL";
              break;
            }
          }
        }
        if (!statsContainer) {
          for (const div of document.querySelectorAll("div")) {
            const children = Array.from(div.children).filter(
              (c) => c.tagName === "DIV",
            );
            if (children.length < 3) continue;
            const txt = div.innerText.toLowerCase();
            if (
              txt.includes("post") &&
              txt.includes("follower") &&
              txt.includes("following") &&
              txt.length < 200
            ) {
              statsContainer = div;
              containerType = "DIV";
              break;
            }
          }
        }

        let posts = null,
          followers = null,
          following = null;

        if (statsContainer) {
          const numbers = [];
          for (const span of statsContainer.querySelectorAll(
            "span.html-span",
          )) {
            const t = span.textContent.trim();
            if (/^[\d,\.KMBkmb]+$/.test(t)) numbers.push(parseNum(t));
          }
          if (numbers.length >= 3) {
            posts = numbers[0];
            followers = numbers[1];
            following = numbers[2];
          } else {
            const fb = [];
            for (const span of statsContainer.querySelectorAll("span")) {
              const t = span.textContent.trim();
              if (/^[\d,\.KMBkmb]+$/.test(t) && t.length <= 12)
                fb.push(parseNum(t));
            }
            if (fb.length >= 3) {
              posts = fb[0];
              followers = fb[1];
              following = fb[2];
            }
          }
        }

        if (posts === null || followers === null || following === null) {
          const headerText = document.querySelector("header")?.innerText || "";
          if (posts === null)
            posts =
              headerText
                .match(/([\d,\.KMB]+)\s*posts?/i)?.[1]
                ?.replace(/,/g, "") || null;
          if (followers === null)
            followers =
              headerText
                .match(/([\d,\.KMB]+)\s*followers?/i)?.[1]
                ?.replace(/,/g, "") || null;
          if (following === null)
            following =
              headerText
                .match(/([\d,\.KMB]+)\s*following/i)?.[1]
                ?.replace(/,/g, "") || null;
        }

        return {
          posts: posts || "0",
          followers: followers || "0",
          following: following || "0",
          containerType,
        };
      })
      .catch(() => null);

    if (data) {
      log.ok(
        `viewer stats: ${username} | ${data.posts} | ${data.followers} | ${data.following} | container=${data.containerType}`,
      );
      return data;
    }

    log.warn("Viewer extract failed");
    return null;
  } catch (e) {
    log.warn(`Viewer extract error: ${e.message}`);
    return null;
  } finally {
    // Đóng browser thứ 3 hoàn toàn
    if (viewerPage) {
      try {
        await viewerPage.close();
      } catch (_) {}
    }
    if (viewerBrowser) {
      try {
        await viewerBrowser.close();
        log.info("Viewer browser closed");
      } catch (_) {}
    }
  }
}

// Run trong page context
function extractProfileFromDOM() {
  let username = "";
  for (const tag of ["h1", "h2"]) {
    for (const h of document.querySelectorAll(tag)) {
      const span = h.querySelector(
        "span.x1lliihq.x193iq5w.x6ikm8r.x10wlt62.xlyipyv.xuxw1ft",
      );
      if (span?.textContent.trim()) {
        username = span.textContent.trim();
        break;
      }
    }
    if (username) break;
  }
  if (!username)
    username = window.location.pathname.split("/").filter(Boolean)[0] || "";

  function extractNumber(el) {
    for (const span of el.querySelectorAll("span.html-span")) {
      const text = span.textContent.trim();
      if (/^[\d,\.KMBkmb]+$/.test(text)) {
        let n = text.replace(/,/g, "").replace(/\./g, "");
        if (/[KMBkmb]$/i.test(n)) {
          const unit = n.slice(-1).toUpperCase();
          n =
            parseFloat(n.slice(0, -1)) *
            (unit === "K" ? 1e3 : unit === "M" ? 1e6 : 1e9);
        }
        return Math.floor(parseFloat(n)).toString();
      }
    }
    return null;
  }

  let posts = null,
    followers = null,
    following = null;
  const ul = document.querySelector("ul.x78zum5.x1q0g3np.xieb3on");
  if (ul && ul.querySelectorAll("li").length >= 3) {
    const items = ul.querySelectorAll("li");
    posts = extractNumber(items[0]);
    followers = extractNumber(items[1]);
    following = extractNumber(items[2]);
  } else {
    const headerText = document.querySelector("header")?.innerText || "";
    posts =
      headerText
        .match(/(\d+[\d,\.KMB]*)\s*(post|bài viết)/i)?.[1]
        ?.replace(/,/g, "") || null;
    followers =
      headerText
        .match(/(\d+[\d,\.KMB]*)\s*(follower|người theo dõi)/i)?.[1]
        ?.replace(/,/g, "") || null;
    following =
      headerText
        .match(/(\d+[\d,\.KMB]*)\s*(following|đang theo dõi|theo dõi)/i)?.[1]
        ?.replace(/,/g, "") || null;
  }

  return { username, posts, followers, following, domReady: !!ul };
}

async function getSimplifiedCookies(page) {
  const cookies = await page.cookies();
  return cookies.map((c) => ({
    domain: c.domain,
    hostOnly: !c.domain.startsWith("."),
    httpOnly: c.httpOnly || false,
    name: c.name,
    path: c.path || "/",
    secure: c.secure || false,
    session: c.expires === -1 || !c.expires,
    storeId: "0",
    value: c.value,
    ...(c.expires && c.expires !== -1 ? { expirationDate: c.expires } : {}),
    sameSite: SAME_SITE_REVERSE_MAP[c.sameSite] || "no_restriction",
  }));
}

/**
 * Handle popup "Save your login information?" xuất hiện ở onetap.
 * Click "Not now" để skip, rồi đợi page nhảy sang consent/terms.
 */
async function handleSaveLoginInfoPopup(page) {
  // Detect popup
  const detected = await page
    .evaluate(() => {
      // Method 1: heading h1 chứa "Save your login information"
      const headings = document.querySelectorAll("h1, h2");
      for (const h of headings) {
        const t = h.textContent.toLowerCase();
        if (
          t.includes("save your login information") ||
          t.includes("anmeldedaten speichern") || // German
          t.includes("save login info")
        )
          return true;
      }
      // Method 2: button "Store information" / "Not now" pair
      const allText = document.body.innerText.toLowerCase();
      if (
        (allText.includes("save your login") ||
          allText.includes("store information")) &&
        allText.includes("not now")
      )
        return true;
      return false;
    })
    .catch(() => false);

  if (!detected) return false;

  log.warn('save login info popup — clicking "Not now"');

  const clicked = await page
    .evaluate(() => {
      const NOT_NOW_TEXTS = [
        "Not now",
        "Not Now",
        "Nicht jetzt", // German
        "Để sau", // Vietnamese
        "Không phải bây giờ",
      ];
      const candidates = [
        ...document.querySelectorAll('div[role="button"]'),
        ...document.querySelectorAll("button"),
      ];
      for (const el of candidates) {
        const txt = (el.innerText || el.textContent || "").trim();
        if (!NOT_NOW_TEXTS.includes(txt)) continue;
        if (el.getAttribute("aria-disabled") === "true") continue;
        if (el.disabled) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        el.click();
        return txt;
      }
      return null;
    })
    .catch(() => null);

  if (clicked) {
    log.info(`clicked "${clicked}"`);
    await delay(3000); // đợi page tự nhảy
    return true;
  }
  log.warn("save login popup detected nhưng không click được");
  return false;
}

// ════════════════════════════════════════════════════════════════════
// MONITOR URLS — handle dialog flow, eventually extract profile
// ════════════════════════════════════════════════════════════════════
async function monitorAndHandleUrls(
  page,
  mainAccount,
  username,
  config,
  get6DigitCode,
) {
  log.info("Starting URL monitoring...");
  const maxAttempts = 30;
  let lastHandled = "";

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await delay(config.DELAYS.URL_CHECK);
    const url = page.url();
    log.info(`[${attempt}/${maxAttempts}] URL: ${url}`);
    if (url === lastHandled) continue;

    // Errors
    if (url.includes("no_challenge"))
      throw new Error("Error 681: no_challenge");
    if (url.includes("accounts/login/"))
      throw new Error("Not registered successfully");
    if (url.includes("lrr_limbo")) throw new Error("auth_platform/lrr_limbo");
    if (url.includes("afad")) throw new Error("auth_platform/afad");
    if (url.includes("auth_platform/challengepicker"))
      throw new Error("auth_platform/challengepicker");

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

    // Chrome error
    if (url.includes("chrome-error://") || url.includes("chromewebdata/")) {
      await safeGoto(page, `https://www.instagram.com/${username}`);
      await delay(config.DELAYS.PAGE_LOAD);
      lastHandled = url;
      continue;
    }

    // Dispatch handler theo URL
    if (url.includes("/terms/unblock/")) {
      await handleTermsAndConditions(page, username, config);
      lastHandled = url;
    } else if (
      url.includes("codeentry") ||
      url.includes("auth_platform/codeentry")
    ) {
      await handleCodeEntry(page, mainAccount, get6DigitCode, config);
      lastHandled = url;
    } else if (url.includes("consent")) {
      await handleConsent(page, config);
      log.info("Consent page handled");
      lastHandled = "";
    } else if (url.includes("challenge/?next=")) {
      await handleBirthdayChallenge(page, config);
      lastHandled = url;
    } else if (url.includes("challenge/action")) {
      await handleChallengeAction(page, mainAccount, get6DigitCode, config);
      lastHandled = url;
    } else if (url.includes("onetap") || url.includes("__coig_challenged")) {
      const dismissed = await handleSaveLoginInfoPopup(page);
      if (dismissed) {
        for (let i = 0; i < 10; i++) {
          await delay(1000);
          if (page.url() !== url) {
            log.info(`onetap nhảy sau dismiss save-login → ${page.url()}`);
            break;
          }
        }
        lastHandled = "";
        continue;
      }

      log.info("onetap detected — đợi 10s auto-redirect");
      const startUrl = url;
      let redirected = false;
      for (let i = 0; i < 10; i++) {
        await delay(1000);
        if (page.url() !== startUrl) {
          log.info(`onetap redirected sau ${i + 1}s → ${page.url()}`);
          redirected = true;
          break;
        }
      }
      if (redirected) {
        lastHandled = "";
        continue;
      }

      log.info(`onetap kẹt — goto profile: ${username}`);
      await safeGoto(page, `https://www.instagram.com/${username}/`);
      await delay(2500);
      lastHandled = url;
      continue;
    } else if (
      url === "https://www.instagram.com/" ||
      url === "https://www.instagram.com"
    ) {
      await safeGoto(page, `https://www.instagram.com/${username}`);
      await delay(config.DELAYS.PAGE_LOAD);
      const after = page.url();
      if (after.includes("/terms/unblock/")) {
        await handleTermsAndConditions(page, username, config);
        lastHandled = "";
      }
      continue;
    } else if (url.includes(`instagram.com/${username}`)) {
      if (!(await isLoggedIn(page))) {
        log.warn(
          "On profile URL but sessionid missing — treating as logged out",
        );
        throw new Error("Not registered successfully");
      }
      let profile = await extractProfileInfo(page, username, config);
      if (profile.username && profile.username !== "0") {
        return { success: true, profileData: profile };
      }
      await safeGoto(page, `https://www.instagram.com/${username}`);
      await delay(config.DELAYS.PAGE_LOAD);
      profile = await extractProfileInfo(page, username, config, browser);
      if (profile.username && profile.username !== "0") {
        return { success: true, profileData: profile };
      }
    }
  }
  throw new Error("URL monitoring timeout");
}

module.exports = {
  extractProfileInfo,
  extractProfileViaViewer,
  monitorAndHandleUrls,
};
