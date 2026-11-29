/**
 * Pending workspace-elevation requests from the agent. When a turn needs to
 * reach outside its workspace (a file path or a shell command that names
 * one), the tool creates an elevation request and blocks; the user resolves
 * it — from QQ with /approve or /deny, or from the web chat with the inline
 * Approve/Deny card. Keyed by id, and searchable by chat/session key so a
 * command can find the request it belongs to.
 */
import fs from "node:fs";
import path from "node:path";

export interface ElevationRequest {
  id: string;
  sessionKey: string;
  path: string;
  action: string;
}

interface PendingElevation {
  request: ElevationRequest;
  resolve: (approved: boolean) => void;
}

const pending = new Map<string, PendingElevation>();
const lastBySession = new Map<string, string>();

/**
 * Create an elevation request. Resolves to true when the owner /approves and
 * false on /deny, cancellation, or shutdown.
 */
export function requestElevation(request: Omit<ElevationRequest, "id">): {
  id: string;
  wait: Promise<boolean>;
} {
  const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  return {
    id,
    wait: new Promise<boolean>((resolve) => {
      pending.set(id, { request: { ...request, id }, resolve });
      lastBySession.set(request.sessionKey, id);
    }),
  };
}

/** Resolve a pending elevation. False when the id is unknown or already settled. */
export function resolveElevation(id: string, approved: boolean): boolean {
  const entry = pending.get(id);
  if (!entry) return false;
  pending.delete(id);
  if (lastBySession.get(entry.request.sessionKey) === id) {
    lastBySession.delete(entry.request.sessionKey);
  }
  entry.resolve(approved);
  return true;
}

/** The chat's most recent unresolved elevation request, for /approve and /deny. */
export function pendingElevationForSession(sessionKey: string): ElevationRequest | null {
  const id = lastBySession.get(sessionKey);
  if (!id) return null;
  return pending.get(id)?.request ?? null;
}

/** Drop every pending elevation for a chat, resolving them as denied. */
export function cancelElevationsForSession(sessionKey: string): void {
  for (const [id, entry] of pending) {
    if (entry.request.sessionKey !== sessionKey) continue;
    pending.delete(id);
    if (lastBySession.get(sessionKey) === id) lastBySession.delete(sessionKey);
    entry.resolve(false);
  }
}

/** Resolve everything as denied — used when the server shuts down. */
export function stopAllElevations(): void {
  for (const [, entry] of pending) entry.resolve(false);
  pending.clear();
  lastBySession.clear();
}

/**
 * The directory an approved request actually grants. For a path that is an
 * existing directory that is the path itself; for anything else (a file, or
 * a not-yet-existing path) it is the parent directory. This keeps approvals
 * meaningful without granting entire trees the request never mentioned.
 */
export function grantRootForPath(p: string): string {
  const resolved = path.resolve(p);
  try {
    if (fs.statSync(resolved).isDirectory()) return resolved;
  } catch {
    // Missing or unreadable; grant the parent folder below.
  }
  return path.dirname(resolved);
}
