const path = require("path");

module.exports = {
  PROXY: {
    enabled: true,
    mode: "http_static", // "api_socks5" | "http_static" | "proxy_file"

    // Mode "proxy_file"
    file: "./proxies.txt",
    random: true, // true = random pick, false = sequential
    rotateOnFail: true, // tự rotate khi login fail

    // Mode cũ (giữ lại nếu cần)
    address: "127.0.0.1:60000", // cho http_static
    apiUrl: "http://...", // cho api_socks5
  },
  BROWSER: {
    HEADLESS: false,
    // Defaults (giữ lại để fallback)
    WINDOW_SIZE: "1280,700",
    WINDOW_POSITION: "0,0",

    // Window riêng cho từng browser
    TONLINE_WINDOW_SIZE: "1280,700",
    TONLINE_WINDOW_POSITION: "0,0",
    IG_WINDOW_SIZE: "1280,700",
    IG_WINDOW_POSITION: "1280,0",
    // (Optional) Viewer browser
    VIEWER_WINDOW_SIZE: "800,600",
    VIEWER_WINDOW_POSITION: "640,400",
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
    MAX_RETRIES: 5,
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
    BATCH_SIZE: 10, // số alias mỗi batch (max 10 / account)
    CLEAN_BEFORE_BATCH: false, // true = xóa hết alias cũ trước khi batch mới
  },
  TOTP: {
    apiUrl: "https://2fa.live/tok",
  },
  PATHS: {
    // Format: mailchinh|passchinh|2fa|passimap
    MAIN_ACCOUNTS: path.join("data1", "main_accounts1.txt"),
    MAIN_ACCOUNTS_DONE: path.join("data1", "main_done1.txt"),
    // Pool mail làm chung — script tự alias vào main account
    WORKING_EMAILS: path.join("data1", "working_emails1.txt"),
    // (legacy) folder per-main email file
    EMAIL_FOLDER: path.join("data1", "maillams1"),
    OUTPUT_SUCCESS: path.join("data1", "thanhcong1.txt"),
    OUTPUT_FAILED: path.join("data1", "failed1.txt"),
    OUTPUT_681: path.join("data1", "681_1.txt"),
    CAPTCHA: path.join("data1", "captcha1.txt"),
  },
  COOKIES: {
    INITIAL: [
      {
        domain: ".instagram.com",
        expirationDate: 1809317540.370625,
        hostOnly: false,
        httpOnly: true,
        name: "ig_did",
        path: "/",
        sameSite: "no_restriction",
        secure: true,
        session: false,
        storeId: "0",
        value: "672FF7C1-554A-4799-AFDD-46CCF7F116C8",
      },
      {
        domain: ".instagram.com",
        expirationDate: 1813052368.735316,
        hostOnly: false,
        httpOnly: false,
        name: "csrftoken",
        path: "/",
        sameSite: "unspecified",
        secure: true,
        session: false,
        storeId: "0",
        value: "SMoQVse63ztMRvldKqMpKN",
      },
      {
        domain: ".instagram.com",
        expirationDate: 1812341540.370532,
        hostOnly: false,
        httpOnly: true,
        name: "datr",
        path: "/",
        sameSite: "no_restriction",
        secure: true,
        session: false,
        storeId: "0",
        value: "IMv2aeD2zez5HRvQrMeqW6W0",
      },
      {
        domain: ".instagram.com",
        expirationDate: 1786268368.735502,
        hostOnly: false,
        httpOnly: false,
        name: "ds_user_id",
        path: "/",
        sameSite: "no_restriction",
        secure: true,
        session: false,
        storeId: "0",
        value: "3026142148",
      },
      {
        domain: ".instagram.com",
        expirationDate: 1812341540.370692,
        hostOnly: false,
        httpOnly: true,
        name: "mid",
        path: "/",
        sameSite: "no_restriction",
        secure: true,
        session: false,
        storeId: "0",
        value: "afbLIAAEAAGRM8cEdEIdk3j0wkuq",
      },
      {
        domain: ".instagram.com",
        expirationDate: 1809317582.458858,
        hostOnly: false,
        httpOnly: true,
        name: "sessionid",
        path: "/",
        sameSite: "no_restriction",
        secure: true,
        session: false,
        storeId: "0",
        value:
          "3026142148%3A6ZXnSaoy0xyWj8%3A19%3AAYi1CMRBSOM4vAx-PK8M70BTG8qPB8WRphp14MLCwA",
      },
      {
        domain: ".instagram.com",
        expirationDate: 1779097165,
        hostOnly: false,
        httpOnly: false,
        name: "wd",
        path: "/",
        sameSite: "lax",
        secure: true,
        session: false,
        storeId: "0",
        value: "1278x574",
      },
      {
        domain: ".instagram.com",
        hostOnly: false,
        httpOnly: true,
        name: "rur",
        path: "/",
        sameSite: "lax",
        secure: true,
        session: true,
        storeId: "0",
        value:
          '"CLN\\0543026142148\\0541810028368:01fe87651fbbcd4f46995153da46641cf6864d9007768e9ec4723aef4e721ed74397a188"',
      },
    ],
  },
};
