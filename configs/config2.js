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
    address: "127.0.0.1:60001", // cho http_static
    apiUrl: "http://...", // cho api_socks5
  },
  BROWSER: {
    HEADLESS: false,
    // Defaults (giữ lại để fallback)
    WINDOW_SIZE: "1280,700",
    WINDOW_POSITION: "0,710",

    // Window riêng cho từng browser
    TONLINE_WINDOW_SIZE: "1280,700",
    TONLINE_WINDOW_POSITION: "0,710",
    IG_WINDOW_SIZE: "1280,700",
    IG_WINDOW_POSITION: "1280,710",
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
    MAIN_ACCOUNTS: path.join("data2", "main_accounts2.txt"),
    MAIN_ACCOUNTS_DONE: path.join("data2", "main_done2.txt"),
    // Pool mail làm chung — script tự alias vào main account
    WORKING_EMAILS: path.join("data2", "working_emails2.txt"),
    // (legacy) folder per-main email file
    EMAIL_FOLDER: path.join("data2", "maillams2"),
    OUTPUT_SUCCESS: path.join("data2", "thanhcong2.txt"),
    OUTPUT_FAILED: path.join("data2", "failed2.txt"),
    OUTPUT_681: path.join("data2", "681_2.txt"),
  },
  COOKIES: {
    INITIAL: [
      {
        domain: ".instagram.com",
        hostOnly: false,
        httpOnly: true,
        name: "rur",
        path: "/",
        secure: true,
        session: true,
        storeId: "0",
        value:
          '"RVA\\05418541656825\\0541810211196:01fe5a014cc4ffec65a4cdf50cbb2757a278520c3b783cef895f67c274993abd73802263"',
        sameSite: "lax",
      },
      {
        domain: ".instagram.com",
        hostOnly: false,
        httpOnly: false,
        name: "wd",
        path: "/",
        secure: true,
        session: false,
        storeId: "0",
        value: "1280x800",
        expirationDate: 1779279994,
        sameSite: "lax",
      },
      {
        domain: ".instagram.com",
        hostOnly: false,
        httpOnly: true,
        name: "ig_did",
        path: "/",
        secure: true,
        session: false,
        storeId: "0",
        value: "623D09DF-5F8A-499A-A707-6B978FB35D4F",
        expirationDate: 1810211110.817352,
        sameSite: "no_restriction",
      },
      {
        domain: ".instagram.com",
        hostOnly: false,
        httpOnly: true,
        name: "datr",
        path: "/",
        secure: true,
        session: false,
        storeId: "0",
        value: "om0Eapq7af0pYZPLpSu7Irjc",
        expirationDate: 1813235110.817301,
        sameSite: "no_restriction",
      },
      {
        domain: ".instagram.com",
        hostOnly: false,
        httpOnly: true,
        name: "mid",
        path: "/",
        secure: true,
        session: false,
        storeId: "0",
        value: "agRtogALAAFpTlzKNzZlvmASAqm_",
        expirationDate: 1813235110.817402,
        sameSite: "no_restriction",
      },
      {
        domain: ".instagram.com",
        hostOnly: false,
        httpOnly: false,
        name: "csrftoken",
        path: "/",
        secure: true,
        session: false,
        storeId: "0",
        value: "y2YGsJ4ExG8Hzevw58teTOH3pYtpk5VN",
        expirationDate: 1813235196.815407,
        sameSite: "no_restriction",
      },
      {
        domain: ".instagram.com",
        hostOnly: false,
        httpOnly: false,
        name: "ds_user_id",
        path: "/",
        secure: true,
        session: false,
        storeId: "0",
        value: "18541656825",
        expirationDate: 1786451196.815558,
        sameSite: "no_restriction",
      },
      {
        domain: ".instagram.com",
        hostOnly: false,
        httpOnly: true,
        name: "sessionid",
        path: "/",
        secure: true,
        session: false,
        storeId: "0",
        value:
          "18541656825%3ArJSt6jkUkQ0XKr%3A26%3AAYhcl-eQgZhRHtVYkHe4uyOBJjTFFuqE287fRVUi4Q",
        expirationDate: 1810211140.581438,
        sameSite: "no_restriction",
      },
    ],
  },
};
