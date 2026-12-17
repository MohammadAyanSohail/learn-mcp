import type { Identity } from "./identity";

// The only place a notes key is built. Every key starts with the company, then the user, so one
// person's notes are a separate "folder" in KV that nobody else's request can name:
//
//   org:<orgId>:user:<userId>:note:<noteId>
//
// Both ids come from the verified identity, never from a tool argument.
export function notePrefix({ orgId, userId }: Identity): string {
  return `org:${orgId}:user:${userId}:note:`;
}

export function noteKey(identity: Identity, noteId: string): string {
  return notePrefix(identity) + noteId;
}
