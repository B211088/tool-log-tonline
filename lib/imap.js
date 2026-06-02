"use strict";

const Imap = require("imap");
const { simpleParser } = require("mailparser");
const {
  delay,
  log,
  extractUsernameFromGreeting,
  extractVerificationCode,
} = require("./utils");

function createImapClient(config) {
  function connectImap(email, passimap) {
    return new Promise((resolve, reject) => {
      const imap = new Imap({
        user: email,
        password: passimap,
        host: config.IMAP.host,
        port: config.IMAP.port,
        tls: config.IMAP.tls,
        tlsOptions: config.IMAP.tlsOptions,
        connTimeout: config.IMAP.connTimeout || 20000,
        authTimeout: config.IMAP.authTimeout || 15000,
      });
      imap.once("ready", () => resolve(imap));
      imap.once("error", reject);
      imap.connect();
    });
  }

  function fetchInboxMessages(imap, count = 50) {
    return new Promise((resolve, reject) => {
      imap.openBox("INBOX", true, (err, box) => {
        if (err) return reject(err);
        if (!box.messages.total) return resolve([]);

        const total = box.messages.total;
        const start = Math.max(1, total - (count - 1));
        const f = imap.seq.fetch(`${start}:${total}`, {
          bodies: "",
          struct: true,
        });

        const promises = [];
        f.on("message", (msg) => {
          promises.push(
            new Promise((res) => {
              let buf = "";
              msg.on("body", (stream) => {
                stream.on("data", (c) => (buf += c.toString("utf8")));
              });
              msg.once("end", async () => {
                try {
                  res(await simpleParser(buf));
                } catch {
                  res(null);
                }
              });
            }),
          );
        });
        f.once("error", reject);
        f.once("end", async () =>
          resolve((await Promise.all(promises)).filter(Boolean)),
        );
      });
    });
  }

  async function findInIG(searchFn, label) {
    const { MAX_RETRIES, RETRY_DELAY } = config.MAIL_RETRY;
    const searchStart = new Date();

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      log.mail(`${label} attempt ${attempt}/${MAX_RETRIES}`);
      let imap = null;

      try {
        imap = await connectImap(searchFn._email, searchFn._passimap);
        const messages = await fetchInboxMessages(imap);
        log.mail(`Found ${messages.length} emails`);

        const bufferTime = new Date(searchStart.getTime() - 30000);
        const result = searchFn(messages, bufferTime);

        imap.end();

        if (result) return result;
        log.warn(`Nothing matched yet (${label})`);
      } catch (err) {
        log.warn(`IMAP error: ${err.message}`);
        if (imap)
          try {
            imap.destroy();
          } catch {}
      }

      if (attempt < MAX_RETRIES) {
        log.info(`Wait ${RETRY_DELAY / 1000}s...`);
        await delay(RETRY_DELAY);
      }
    }
    throw new Error(`${label}: not found after ${MAX_RETRIES} retries`);
  }

  async function getPasswordResetLink(mainEmail, passimap) {
    log.mail(`Getting reset link from ${config.IMAP.host}: ${mainEmail}`);

    const fn = (messages, bufferTime) => {
      const candidates = [];
      for (const m of messages) {
        if (!m) continue;
        const fromText = (m.from?.text || "").toLowerCase();
        const subject = (m.subject || "").toLowerCase();
        const isFromIG =
          fromText.includes("instagram") ||
          fromText.includes("facebookmail") ||
          subject.includes("instagram");
        if (!isFromIG) continue;

        const date = new Date(m.date);
        if (date < bufferTime) continue;

        const content = (m.text || "") + " " + (m.html || "");
        const linkMatch = content.match(
          /https?:\/\/(?:www\.)?instagram\.com\/accounts\/password\/reset[^\s\]\)"<>']+/i,
        );
        if (linkMatch) {
          candidates.push({
            date,
            link: linkMatch[0],
            username: extractUsernameFromGreeting(content),
          });
        }
      }
      candidates.sort((a, b) => b.date - a.date);
      if (candidates.length === 0) return null;
      log.ok(`Found reset link for: ${candidates[0].username}`);
      return {
        resetLink: candidates[0].link,
        username: candidates[0].username,
      };
    };
    fn._email = mainEmail;
    fn._passimap = passimap;

    return findInIG(fn, "reset-link");
  }

  async function get6DigitCode(mainEmail, passimap) {
    log.mail(`Getting 6-digit code from ${config.IMAP.host}: ${mainEmail}`);

    const fn = (messages, bufferTime) => {
      const candidates = [];
      for (const m of messages) {
        if (!m) continue;
        const date = new Date(m.date);
        if (date < bufferTime) continue;
        const content = m.text || m.html || "";
        const code = extractVerificationCode(content, 6);
        if (code) candidates.push({ date, code });
      }
      candidates.sort((a, b) => b.date - a.date);
      if (candidates.length === 0) return null;
      log.ok(`Found code: ${candidates[0].code}`);
      return candidates[0].code;
    };
    fn._email = mainEmail;
    fn._passimap = passimap;

    return findInIG(fn, "6-digit-code");
  }

  return { getPasswordResetLink, get6DigitCode };
}

module.exports = { createImapClient };
