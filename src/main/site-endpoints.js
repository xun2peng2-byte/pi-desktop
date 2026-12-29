"use strict";

const host = "sub.superlower.bond";
const baseUrl = "https://" + host + "/pi-desktop";
const relayUrl = "wss://" + host + "/pi-desktop/remote-ws";
const webUrl = baseUrl + "/remote/";

// Recognize existing profiles without editing the user's saved SSH hosts.
const formerHost = /^140\.233\.175\.39$/;
function matchesSiteHost(value, target) {
  return value === target || (target === host && formerHost.test(value));
}

function migrateEndpoint(value) {
  if (typeof value !== "string" || !URL.canParse(value)) return value;
  const url = new URL(value);
  if (!formerHost.test(url.host) || url.username || url.password || url.search || url.hash) return value;
  if (url.protocol === "wss:" && url.pathname === "/pi-desktop/remote-ws") return relayUrl;
  if (url.protocol === "https:" && url.pathname === "/pi-desktop/remote/") return webUrl;
  return value;
}

module.exports = { baseUrl, host, relayUrl, webUrl, migrateEndpoint, matchesSiteHost };
