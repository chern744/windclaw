/**
 * Registry of clarifying questions the agent has asked and the user has not
 * answered yet. Keyed by the provider's tool-call id so the browser can post
 * a reply straight to /api/asks/:id/answer while the agent turn is still
 * streaming.
 */

export interface AskResult {
  answer: string;
  cancelled: boolean;
}

interface PendingAsk {
  resolve: (result: AskResult) => void;
}

const asks = new Map<string, PendingAsk>();

/** Register a pending ask. Resolves when the user replies or it is cancelled. */
export function createAsk(id: string): Promise<AskResult> {
  return new Promise<AskResult>((resolve) => {
    asks.set(id, { resolve });
  });
}

/** Resolve a pending ask with the user's answer. False when nothing is pending. */
export function answerAsk(id: string, answer: string): boolean {
  const pending = asks.get(id);
  if (!pending) return false;
  asks.delete(id);
  pending.resolve({ answer, cancelled: false });
  return true;
}

/** Cancel one pending ask, for example because the run was stopped. */
export function cancelAsk(id: string): boolean {
  const pending = asks.get(id);
  if (!pending) return false;
  asks.delete(id);
  pending.resolve({ answer: "", cancelled: true });
  return true;
}

/** Cancel every pending ask — used when the server shuts down. */
export function stopAllAsks(): void {
  for (const [id, pending] of asks) {
    asks.delete(id);
    pending.resolve({ answer: "", cancelled: true });
  }
}
