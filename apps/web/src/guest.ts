// Guest identity until accounts exist (Milestone 4). The token is a secret: it is
// only ever sent to our own server, which turns it into a public player id.
// Storage may be unavailable (private mode, blocked site data), so never let it throw.

const TOKEN_KEY = "codeduel:guest-token";
const NAME_KEY = "codeduel:guest-name";

// Fallbacks for when localStorage is unavailable: they last until the page reloads.
let memoryToken: string | null = null;
let memoryName: string | null = null;

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

/** The trimmed name if it's valid (1–24 chars, same rule as the server's handshake), else null. */
export function validName(raw: string): string | null {
  const trimmed = raw.trim();
  return trimmed.length >= 1 && trimmed.length <= 24 ? trimmed : null;
}

/** This browser's secret guest token, created on first use. */
export function guestToken(): string {
  const stored = read(TOKEN_KEY) ?? memoryToken;
  if (stored) return stored;
  // randomUUID is cryptographically random, so tokens can't be guessed.
  const token = crypto.randomUUID();
  memoryToken = token;
  write(TOKEN_KEY, token);
  return token;
}

export function guestName(): string | null {
  return read(NAME_KEY) ?? memoryName;
}

export function setGuestName(name: string): void {
  memoryName = name;
  write(NAME_KEY, name);
}
/** The stored guest token, or null. Unlike guestToken(), never creates one. */
export function storedGuestToken(): string | null {
  return read(TOKEN_KEY) ?? memoryToken;
}

// Which user this browser's guest matches were last claimed for, so linking runs once per user.
const LINKED_KEY = "codeduel:guest-linked-to";

export function linkedUser(): string | null {
  return read(LINKED_KEY);
}

export function setLinkedUser(userId: string): void {
  write(LINKED_KEY, userId);
}
