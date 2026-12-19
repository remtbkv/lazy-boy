// A stand-in for spotify-allowlist.mjs (lane 71775): an in-memory User Management list with the
// real one's limit (5 users besides the owner), its two errors, and a switch that makes every call
// land on a page that is not the app's User Management tab. No browser.

export class BlockedError extends Error {
  constructor(page) {
    super(`the dashboard showed ${page}, not the app's User Management tab`);
    this.name = "BlockedError";
    this.page = page;
  }
}

export class FullError extends Error {
  constructor() {
    super("User Management holds 5 of 5 users");
    this.name = "FullError";
  }
}

export const MAX_USERS = 5;

export function createFakeDriver({ entries = [], blockedPage = null } = {}) {
  const driver = {
    entries: entries.map((e) => ({ ...e })),
    blockedPage,
    calls: [],
    BlockedError,
    FullError,
    async list() {
      driver.calls.push("list");
      if (driver.blockedPage) throw new BlockedError(driver.blockedPage);
      return driver.entries.map((e) => ({ ...e }));
    },
    async add({ name, email }) {
      driver.calls.push("add");
      if (driver.blockedPage) throw new BlockedError(driver.blockedPage);
      if (driver.entries.length >= MAX_USERS) throw new FullError();
      driver.entries.push({ name, email });
    },
    async remove({ email }) {
      driver.calls.push("remove");
      if (driver.blockedPage) throw new BlockedError(driver.blockedPage);
      driver.entries = driver.entries.filter((e) => e.email.toLowerCase() !== String(email).toLowerCase());
    },
  };
  return driver;
}
