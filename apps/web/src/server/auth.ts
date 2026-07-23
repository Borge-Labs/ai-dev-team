import { createHmac, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

const COOKIE_NAME = "ai_dev_team_session";

export interface AuthSettings {
  adminPassword: string;
  sessionSecret: string;
  secureCookie?: boolean;
}

const PLACEHOLDER_VALUES = new Set([
  "change-me",
  "change-me-to-a-random-string",
  "changeme",
  "replace-me",
  "replace-this",
  "your-password",
  "your-secret"
]);

export function validateAuthSettings(settings: AuthSettings): void {
  validateCredential("ADMIN_PASSWORD", settings.adminPassword, 12);
  validateCredential("SESSION_SECRET", settings.sessionSecret, 32);
}

export function requireAuth(settings: AuthSettings) {
  return (request: Request, response: Response, next: NextFunction) => {
    if (request.path === "/api/login" || request.path === "/api/session") {
      next();
      return;
    }
    if (isAuthenticated(request, settings)) {
      next();
      return;
    }
    response.status(401).json({ error: "authentication_required" });
  };
}

export function loginHandler(settings: AuthSettings) {
  return (request: Request, response: Response) => {
    const password = String(request.body?.password ?? "");
    if (!safeEqual(password, settings.adminPassword)) {
      response.status(401).json({ error: "invalid_password" });
      return;
    }
    response.cookie(COOKIE_NAME, createToken(settings), {
      httpOnly: true,
      sameSite: "lax",
      secure: settings.secureCookie ?? process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 1000 * 60 * 60 * 12
    });
    response.json({ ok: true });
  };
}

export function sessionHandler(settings: AuthSettings) {
  return (request: Request, response: Response) => {
    response.json({ authenticated: isAuthenticated(request, settings) });
  };
}

export function sessionCookieValue(settings: AuthSettings): string {
  return createToken(settings);
}

export function isAuthenticatedCookieHeader(header: string, settings: AuthSettings): boolean {
  const token = cookieValue(header, COOKIE_NAME);
  if (!token) return false;
  return safeEqual(token, createToken(settings));
}

function isAuthenticated(request: Request, settings: AuthSettings): boolean {
  return isAuthenticatedCookieHeader(request.headers.cookie ?? "", settings);
}

function createToken(settings: AuthSettings): string {
  return createHmac("sha256", settings.sessionSecret).update(`admin:${settings.adminPassword}`).digest("hex");
}

function cookieValue(header: string, name: string): string | null {
  const parts = header.split(";").map((part) => part.trim());
  const prefix = `${name}=`;
  const match = parts.find((part) => part.startsWith(prefix));
  return match ? decodeURIComponent(match.slice(prefix.length)) : null;
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  if (leftBuffer.length !== rightBuffer.length) return false;
  return timingSafeEqual(leftBuffer, rightBuffer);
}

function validateCredential(name: string, value: string, minimumLength: number): void {
  const trimmed = value.trim();
  const normalized = trimmed.toLowerCase();
  if (!normalized) throw new Error(`${name} is required`);
  if (value !== trimmed) throw new Error(`${name} must not begin or end with whitespace`);
  if (PLACEHOLDER_VALUES.has(normalized) || /^(change|replace|example|placeholder)[-_ ]?me/.test(normalized)) {
    throw new Error(`${name} must not use a documented placeholder value`);
  }
  if (trimmed.length < minimumLength) {
    throw new Error(`${name} must be at least ${minimumLength} characters`);
  }
}
