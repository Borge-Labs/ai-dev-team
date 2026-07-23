import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";

const PREFIX = "enc:v1:";
const COMMAND_PREFIX = "cmd:v1:";

export function encryptSecret(value: string, keyMaterial = process.env.AI_DEV_TEAM_SECRET_KEY): string {
  if (!value || !keyMaterial) return value;
  if (value.startsWith(PREFIX)) return value;
  const key = secretKey(keyMaterial);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${base64Url(iv)}:${base64Url(tag)}:${base64Url(encrypted)}`;
}

export function decryptSecret(value: string, keyMaterial = process.env.AI_DEV_TEAM_SECRET_KEY): string {
  if (!value.startsWith(PREFIX)) return value;
  if (!keyMaterial) throw new Error("AI_DEV_TEAM_SECRET_KEY is required to decrypt stored secrets");
  const parts = value.slice(PREFIX.length).split(":");
  if (parts.length !== 3) throw new Error("invalid encrypted secret format");
  const [ivText, tagText, encryptedText] = parts;
  const decipher = createDecipheriv("aes-256-gcm", secretKey(keyMaterial), fromBase64Url(ivText));
  decipher.setAuthTag(fromBase64Url(tagText));
  return Buffer.concat([decipher.update(fromBase64Url(encryptedText)), decipher.final()]).toString("utf8");
}

export async function encryptSecretForStorage(value: string): Promise<string> {
  if (!value) return value;
  if (process.env.AI_DEV_TEAM_SECRET_PROVIDER === "command") {
    if (value.startsWith(COMMAND_PREFIX)) return value;
    const command = process.env.AI_DEV_TEAM_SECRET_ENCRYPT_COMMAND;
    if (!command?.trim()) throw new Error("AI_DEV_TEAM_SECRET_ENCRYPT_COMMAND is required when AI_DEV_TEAM_SECRET_PROVIDER=command");
    const encrypted = await runSecretCommand(command, value);
    return `${COMMAND_PREFIX}${base64Url(Buffer.from(encrypted, "utf8"))}`;
  }
  return encryptSecret(value);
}

export async function decryptSecretFromStorage(value: string): Promise<string> {
  if (!value.startsWith(COMMAND_PREFIX)) return decryptSecret(value);
  const command = process.env.AI_DEV_TEAM_SECRET_DECRYPT_COMMAND;
  if (!command?.trim()) throw new Error("AI_DEV_TEAM_SECRET_DECRYPT_COMMAND is required to decrypt command-managed secrets");
  return runSecretCommand(command, fromBase64Url(value.slice(COMMAND_PREFIX.length)).toString("utf8"));
}

function secretKey(value: string): Buffer {
  const trimmed = value.trim();
  const decoded = tryDecode(trimmed);
  if (decoded?.length === 32) return decoded;
  return createHash("sha256").update(trimmed).digest();
}

function tryDecode(value: string): Buffer | null {
  try {
    if (/^[a-f0-9]{64}$/i.test(value)) return Buffer.from(value, "hex");
    return Buffer.from(value, "base64");
  } catch {
    return null;
  }
}

function base64Url(value: Buffer): string {
  return value.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function fromBase64Url(value: string): Buffer {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  return Buffer.from(padded, "base64");
}

function runSecretCommand(command: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      shell: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(Buffer.concat(stdout).toString("utf8").trimEnd());
        return;
      }
      reject(new Error(`secret command failed with exit ${code}: ${Buffer.concat(stderr).toString("utf8").trim()}`));
    });
    child.stdin.end(input);
  });
}
