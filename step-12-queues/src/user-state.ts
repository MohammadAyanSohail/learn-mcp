import { DurableObject } from "cloudflare:workers";

// One object per signed-in user per company (src/draft-tools.ts names it). It holds the two things that
// must be exact across every copy of the Worker: the draft order, and how many write calls this user made
// in the last minute. Its storage survives restarts; a field on the class would not.

export const WRITE_LIMIT = 20;
export const WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_LINES = 20;
export const MAX_QUANTITY = 1000;

export type DraftLine = { product: string; quantity: number };
export type Draft = {
  draftId: string; // also the order's clientRequestId, so submitting twice can't create two orders
  customer: string | null;
  lines: DraftLine[];
  submitting: boolean; // true from the start of a submit until we know how it ended
  touchedAt: number;
};

export type SlotResult = { allowed: true } | { allowed: false; retryAfterSeconds: number };
export type DraftResult = { draft: Draft } | { problem: "submitting" | "too_many_lines" | "too_many_units" };

export class UserState extends DurableObject<Env> {
  // ---- Rate limit: a sliding window of the last minute. ----
  // There is no await between reading and writing, so two calls arriving together are handled one
  // after the other and can't both take the last slot.
  takeWriteSlot(): SlotResult {
    const now = Date.now();
    const recent = (this.ctx.storage.kv.get<number[]>("writes") ?? []).filter((t) => t > now - WINDOW_MS);
    if (recent.length >= WRITE_LIMIT) {
      // A slot frees up when the oldest counted call is a minute old. Refused calls are not counted.
      return { allowed: false, retryAfterSeconds: Math.ceil((recent[0] + WINDOW_MS - now) / 1000) };
    }
    this.ctx.storage.kv.put("writes", [...recent, now]);
    return { allowed: true };
  }

  // ---- Draft order ----

  viewDraft(): Draft | null {
    const draft = this.ctx.storage.kv.get<Draft>("draft");
    // The alarm normally removes an old draft; this also covers an alarm that runs a little late.
    return draft && draft.touchedAt > Date.now() - DRAFT_TTL_MS ? draft : null;
  }

  async addToDraft(customer: string | undefined, lines: DraftLine[]): Promise<DraftResult> {
    const current = this.viewDraft();
    if (current?.submitting) return { problem: "submitting" };

    // Adding a product that is already in the draft adds to its quantity.
    const merged = (current?.lines ?? []).map((l) => ({ ...l }));
    for (const line of lines) {
      const same = merged.find((l) => l.product.toLowerCase() === line.product.toLowerCase());
      if (same) same.quantity += line.quantity;
      else merged.push({ ...line });
    }
    if (merged.length > MAX_LINES) return { problem: "too_many_lines" };
    if (merged.some((l) => l.quantity > MAX_QUANTITY)) return { problem: "too_many_units" };

    return {
      draft: await this.save({
        draftId: current?.draftId ?? crypto.randomUUID(),
        customer: customer ?? current?.customer ?? null,
        lines: merged,
        submitting: false,
        touchedAt: Date.now(),
      }),
    };
  }

  // submit_draft is three steps: lock the draft here, write the order in Neon, then finish here.
  // The lock stops another call from changing the draft in between, which would lose its lines.
  // A locked draft can be submitted again: the draftId makes Neon return the same order.
  async beginSubmit(): Promise<Draft | null> {
    const draft = this.viewDraft();
    return draft ? await this.save({ ...draft, submitting: true, touchedAt: Date.now() }) : null;
  }

  // Nothing was saved (for example an unknown product), so the user may change the draft again.
  async cancelSubmit(draftId: string): Promise<void> {
    const draft = this.viewDraft();
    if (draft?.draftId === draftId) await this.save({ ...draft, submitting: false });
  }

  // Removes the draft. With a draftId it removes only that draft, never a newer one.
  async clearDraft(draftId?: string): Promise<boolean> {
    const draft = this.viewDraft();
    if (!draft || (draftId !== undefined && draft.draftId !== draftId)) return false;
    this.ctx.storage.kv.delete("draft");
    await this.ctx.storage.deleteAlarm();
    return true;
  }

  // Cloudflare calls this at the time set by setAlarm, waking the object if no request had.
  override async alarm(): Promise<void> {
    const draft = this.ctx.storage.kv.get<Draft>("draft");
    if (!draft) return;
    // Touched since the alarm was set: look again later.
    if (draft.touchedAt + DRAFT_TTL_MS > Date.now()) return this.ctx.storage.setAlarm(draft.touchedAt + DRAFT_TTL_MS);
    this.ctx.storage.kv.delete("draft");
  }

  private async save(draft: Draft): Promise<Draft> {
    this.ctx.storage.kv.put("draft", draft);
    await this.ctx.storage.setAlarm(draft.touchedAt + DRAFT_TTL_MS);
    return draft;
  }
}
