"use strict";

const fs = require("fs").promises;
const path = require("path");
const { log } = require("./utils");

/**
 * File I/O cho main accounts, working email pool, success/failed output.
 *
 * Layout:
 *   PATHS.MAIN_ACCOUNTS       — file: mailchinh|passchinh|2fa|passimap
 *   PATHS.MAIN_ACCOUNTS_DONE  — file: main đã làm xong (auto-derive nếu không có)
 *   PATHS.WORKING_EMAILS      — list mail làm chung
 *   PATHS.OUTPUT_SUCCESS      — output thành công
 *   PATHS.OUTPUT_FAILED       — output thất bại
 *   PATHS.EMAIL_FOLDER        — (legacy)
 */
function createFileIO(config) {
  // Auto-derive done-file path nếu config không cung cấp
  function getDonePath() {
    if (config.PATHS.MAIN_ACCOUNTS_DONE) return config.PATHS.MAIN_ACCOUNTS_DONE;
    const main = config.PATHS.MAIN_ACCOUNTS;
    const dir = path.dirname(main);
    const base = path.basename(main, path.extname(main));
    const ext = path.extname(main);
    return path.join(dir, `${base}_done${ext}`);
  }

  // ─────────────────────────────────────────────
  // MAIN ACCOUNTS
  // ─────────────────────────────────────────────
  async function readMainAccounts() {
    const content = await fs.readFile(config.PATHS.MAIN_ACCOUNTS, "utf-8");
    const accounts = content
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#") && l.includes("|"))
      .map((l) => {
        const [email = "", password = "", totp = "", passimap = ""] =
          l.split("|");
        return {
          email: email.trim(),
          password: password.trim(),
          totp: totp.trim(),
          passimap: passimap.trim(),
        };
      })
      .filter((a) => a.email && a.password);

    log.info(`Loaded ${accounts.length} main account(s)`);
    accounts.forEach((a, i) => {
      log.info(
        `  [${i}] ${a.email} | totp:${a.totp ? "✓" : "✗"} | passimap:${a.passimap ? "✓" : "✗"}`,
      );
    });
    return accounts;
  }

  /**
   * Move 1 main account từ file MAIN_ACCOUNTS sang MAIN_ACCOUNTS_DONE.
   * Match theo email (cột 1).
   */
  async function moveMainAccountToDone(mainEmail) {
    const mainPath = config.PATHS.MAIN_ACCOUNTS;
    const donePath = getDonePath();

    let lines = [];
    try {
      const content = await fs.readFile(mainPath, "utf-8");
      lines = content.split("\n");
    } catch (e) {
      log.warn(`Cannot read main accounts file: ${e.message}`);
      return;
    }

    const lowerEmail = mainEmail.trim().toLowerCase();
    const movedLines = [];
    const remainingLines = [];

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        remainingLines.push(line); // giữ comment/empty lines nguyên
        continue;
      }
      const firstCol = trimmed.split("|")[0]?.trim().toLowerCase();
      if (firstCol === lowerEmail) {
        movedLines.push(trimmed);
      } else {
        remainingLines.push(line);
      }
    }

    if (movedLines.length === 0) {
      log.warn(`Main ${mainEmail} not found in ${mainPath} — nothing to move`);
      return;
    }

    // Append vào done file
    const doneEntry =
      movedLines
        .map((l) => `${l}|done_at=${new Date().toISOString()}`)
        .join("\n") + "\n";
    await fs.appendFile(donePath, doneEntry, "utf-8");

    // Ghi đè main file (loại bỏ dòng đã move)
    const newContent = remainingLines.join("\n");
    await fs.writeFile(mainPath, newContent, "utf-8");

    log.ok(`Moved main ${mainEmail} → ${donePath}`);
  }

  // ─────────────────────────────────────────────
  // WORKING EMAILS POOL
  // ─────────────────────────────────────────────
  async function readWorkingEmailPool() {
    const filePath = config.PATHS.WORKING_EMAILS;
    if (!filePath) {
      throw new Error("config.PATHS.WORKING_EMAILS is not configured");
    }
    try {
      const content = await fs.readFile(filePath, "utf-8");
      const emails = content
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .filter((l) => !l.startsWith("#"))
        .filter((l) => l.includes("@"));
      log.info(`Loaded ${emails.length} working email(s) from pool`);
      return emails;
    } catch (e) {
      if (e.code === "ENOENT") {
        log.warn(`Working email file not found: ${filePath}`);
        return [];
      }
      throw e;
    }
  }

  async function saveWorkingEmailPool(remainingPool) {
    const filePath = config.PATHS.WORKING_EMAILS;
    if (!filePath) return;
    const content =
      remainingPool.length > 0 ? remainingPool.join("\n") + "\n" : "";
    await fs.writeFile(filePath, content, "utf-8");
    log.info(`Saved pool: ${remainingPool.length} email(s) remaining`);
  }

  async function removeFromWorkingPool(emails) {
    const filePath = config.PATHS.WORKING_EMAILS;
    if (!filePath) return;
    const toRemove = new Set(
      (Array.isArray(emails) ? emails : [emails])
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    );
    if (toRemove.size === 0) return;
    try {
      const content = await fs.readFile(filePath, "utf-8");
      const lines = content
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !toRemove.has(l.toLowerCase()));
      await fs.writeFile(
        filePath,
        lines.length > 0 ? lines.join("\n") + "\n" : "",
        "utf-8",
      );
      log.info(`Removed ${toRemove.size} email(s) from pool`);
    } catch (e) {
      log.warn(`removeFromWorkingPool error: ${e.message}`);
    }
  }

  // ─────────────────────────────────────────────
  // READ HISTORY
  // ─────────────────────────────────────────────
  /**
   * Success format: username|password|email|main|mainpass|totp|passimap|posts|...
   *                   0       1       2     3      4      5      6       7
   * → email ở index 2
   */
  async function readSuccessEmails() {
    const filePath = config.PATHS.OUTPUT_SUCCESS;
    if (!filePath) return new Set();
    try {
      const content = await fs.readFile(filePath, "utf-8");
      const emails = content
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => l.split("|")[2]?.trim().toLowerCase())
        .filter(Boolean);
      log.info(`Loaded ${emails.length} success email(s) from history`);
      return new Set(emails);
    } catch (e) {
      if (e.code === "ENOENT") return new Set();
      log.warn(`readSuccessEmails error: ${e.message}`);
      return new Set();
    }
  }

  /**
   * Failed format: email|password|main|mainpass|totp|passimap|reason
   *                  0      1      2       3      4      5      6
   */
  async function readFailedEmails() {
    const filePath = config.PATHS.OUTPUT_FAILED;
    if (!filePath) return new Set();
    try {
      const content = await fs.readFile(filePath, "utf-8");
      const emails = content
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => l.split("|")[0]?.trim().toLowerCase())
        .filter(Boolean);
      log.info(`Loaded ${emails.length} failed email(s) from history`);
      return new Set(emails);
    } catch (e) {
      if (e.code === "ENOENT") return new Set();
      log.warn(`readFailedEmails error: ${e.message}`);
      return new Set();
    }
  }

  /**
   * Đếm số success cho 1 main account cụ thể (từ history file).
   * Dùng để biết main này còn cần làm bao nhiêu con nữa cho đủ batch.
   * Match theo cột 'main' (index 3) trong success file.
   */
  async function countSuccessForMain(mainEmail) {
    const filePath = config.PATHS.OUTPUT_SUCCESS;
    if (!filePath) return 0;
    try {
      const content = await fs.readFile(filePath, "utf-8");
      const lowerMain = mainEmail.trim().toLowerCase();
      const count = content
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .filter((l) => {
          const cols = l.split("|");
          return cols[3]?.trim().toLowerCase() === lowerMain;
        }).length;
      return count;
    } catch (e) {
      if (e.code === "ENOENT") return 0;
      return 0;
    }
  }

  // ─────────────────────────────────────────────
  // LEGACY
  // ─────────────────────────────────────────────
  async function findEmailFile(mainEmail) {
    if (!config.PATHS.EMAIL_FOLDER) return null;
    const filePath = path.join(config.PATHS.EMAIL_FOLDER, `${mainEmail}.txt`);
    try {
      await fs.access(filePath);
      log.ok(`Found email file: ${mainEmail}.txt`);
      return filePath;
    } catch {
      return null;
    }
  }

  async function readEmailList(filePath) {
    const content = await fs.readFile(filePath, "utf-8");
    return content
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  }

  async function removeEmailFromFile(filePath, email) {
    try {
      const content = await fs.readFile(filePath, "utf-8");
      const lines = content.split("\n").filter((l) => l.trim() !== email);
      await fs.writeFile(filePath, lines.join("\n"), "utf-8");
      log.info(`Removed: ${email}`);
    } catch (e) {
      log.warn(`Remove error: ${e.message}`);
    }
  }

  // ─────────────────────────────────────────────
  // OUTPUTS — thêm passimap
  // Success: username|password|email|main|mainpass|totp|passimap|posts|followers|following|cookie
  // ─────────────────────────────────────────────
  async function writeSuccess(email, newPassword, mainAccount, profileData) {
    const line =
      [
        profileData.username,
        newPassword,
        email,
        mainAccount.email,
        mainAccount.password,
        mainAccount.totp,
        mainAccount.passimap,
        `${profileData.posts} posts`,
        `${profileData.followers} followers`,
        `${profileData.following} following`,
        profileData.cookie,
      ].join("|") + "\n";

    await fs.appendFile(config.PATHS.OUTPUT_SUCCESS, line, "utf-8");
    log.ok(
      `Saved: ${email} | ${profileData.posts} posts | ${profileData.followers} followers | ${profileData.following} following`,
    );
  }

  // Failed: email|password|main|mainpass|totp|passimap|reason
  async function writeFailed(email, newPassword, mainAccount, reason) {
    const cleanReason = (reason || "")
      .replace(/\r?\n/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    const line =
      [
        email,
        newPassword,
        mainAccount.email,
        mainAccount.password,
        mainAccount.totp,
        mainAccount.passimap,
        cleanReason,
      ].join("|") + "\n";

    await fs.appendFile(config.PATHS.OUTPUT_FAILED, line, "utf-8");
    log.err(`Failed: ${email} - ${cleanReason}`);
  }

  // 681 format: email|password|main|mainpass|totp|passimap
  async function write681(email, newPassword, mainAccount) {
    const line =
      [
        email,
        newPassword,
        mainAccount.email,
        mainAccount.password,
        mainAccount.totp,
        mainAccount.passimap,
      ].join("|") + "\n";

    await fs.appendFile(config.PATHS.OUTPUT_681, line, "utf-8");
    log.ok(`681 account saved: ${email}`);
  }

  /**
   * Read 681 accounts from history file
   * 681 format: email|password|main|mainpass|totp|passimap
   * → email ở index 0
   */
  async function read681Emails() {
    const filePath = config.PATHS.OUTPUT_681;
    if (!filePath) return new Set();
    try {
      const content = await fs.readFile(filePath, "utf-8");
      const emails = content
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => l.split("|")[0]?.trim().toLowerCase())
        .filter(Boolean);
      log.info(`Loaded ${emails.length} 681 account(s) from history`);
      return new Set(emails);
    } catch (e) {
      if (e.code === "ENOENT") return new Set();
      log.warn(`read681Emails error: ${e.message}`);
      return new Set();
    }
  }

  /**
   * Count 681 accounts for a specific main account
   * Match theo cột 'main' (index 2) trong 681 file
   */
  async function count681ForMain(mainEmail) {
    const filePath = config.PATHS.OUTPUT_681;
    if (!filePath) return 0;
    try {
      const content = await fs.readFile(filePath, "utf-8");
      const lowerMain = mainEmail.trim().toLowerCase();
      const count = content
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .filter((l) => {
          const cols = l.split("|");
          return cols[2]?.trim().toLowerCase() === lowerMain;
        }).length;
      return count;
    } catch (e) {
      if (e.code === "ENOENT") return 0;
      return 0;
    }
  }

  async function writeCaptcha(email, newPassword, mainAccount, captchaUrl) {
    const line = [email, newPassword, mainAccount.email, captchaUrl].join("|");
    await fs.appendFile(
      this.config.PATHS.CAPTCHA || "./data/captcha.txt",
      line + "\n",
      "utf-8",
    );
  }

  async function readCaptchaEmails() {
    try {
      const data = await fs.readFile(
        this.config.PATHS.CAPTCHA || "./data/captcha.txt",
        "utf-8",
      );
      return new Set(
        data
          .split("\n")
          .filter((l) => l.trim())
          .map((l) => l.split("|")[0]?.trim().toLowerCase())
          .filter(Boolean),
      );
    } catch (_) {
      return new Set();
    }
  }

  async function countCaptchaForMain(mainEmail) {
    try {
      const data = await fs.readFile(
        this.config.PATHS.CAPTCHA || "./data/captcha.txt",
        "utf-8",
      );
      return data
        .split("\n")
        .filter((l) => l.trim())
        .filter(
          (l) =>
            l.split("|")[2]?.trim().toLowerCase() === mainEmail.toLowerCase(),
        ).length;
    } catch (_) {
      return 0;
    }
  }

  return {
    readMainAccounts,
    moveMainAccountToDone,
    readWorkingEmailPool,
    saveWorkingEmailPool,
    removeFromWorkingPool,
    readSuccessEmails,
    readFailedEmails,
    countSuccessForMain,
    read681Emails,
    count681ForMain,
    write681,
    findEmailFile,
    readEmailList,
    removeEmailFromFile,
    writeSuccess,
    writeFailed,
    writeCaptcha,
    readCaptchaEmails,
    countCaptchaForMain,
  };
}

module.exports = { createFileIO };
