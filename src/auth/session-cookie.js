export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_TTL_SECONDS = SESSION_TTL_MS / 1000;
const COOKIE_PREFIX = "cloner_session=";
const COOKIE_ATTRIBUTES = "; Path=/; HttpOnly; SameSite=Strict";

function secureAttribute(env) {
  return env?.NODE_ENV === "production" ? "; Secure" : "";
}

export function buildSessionCookieHeader(token, env = process.env) {
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) {
    throw new Error("session cookie token is invalid");
  }
  return `${COOKIE_PREFIX}${token}${COOKIE_ATTRIBUTES}; Max-Age=${SESSION_TTL_SECONDS}${secureAttribute(env)}`;
}

export function buildExpiredSessionCookieHeader(env = process.env) {
  return `${COOKIE_PREFIX}${COOKIE_ATTRIBUTES}; Max-Age=0${secureAttribute(env)}`;
}
