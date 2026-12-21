import { randomBytes } from 'node:crypto';
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { NEEDS_ACTION_STATUSES, type RequestStatus } from '../shared/constants.js';
import { assets, events, requests, users, type Asset, type EventRow, type User, type VideoRequest } from '../shared/schema.js';
import type { AuthedUser, LoginProfile } from './auth.js';
import type { Db } from './db.js';
import type { ClaimedFile } from './uploads.js';

const ID_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'; // no look-alikes (l/1, o/0)

export function newRequestId(): string {
  const bytes = randomBytes(10);
  return Array.from(bytes, (b) => ID_ALPHABET[b % ID_ALPHABET.length]).join('');
}

export function toAuthedUser(u: User): AuthedUser {
  return { id: u.id, email: u.email, name: u.name, avatarUrl: u.avatarUrl };
}

export async function upsertUser(db: Db, profile: LoginProfile): Promise<AuthedUser> {
  const [row] = await db
    .insert(users)
    .values({ email: profile.email, name: profile.name, avatarUrl: profile.avatarUrl, lastSeenAt: new Date() })
    .onConflictDoUpdate({
      target: users.email,
      set: {
        name: sql`coalesce(excluded.name, ${users.name})`,
        avatarUrl: sql`coalesce(excluded.avatar_url, ${users.avatarUrl})`,
        lastSeenAt: new Date(),
        updatedAt: new Date(),
      },
    })
    .returning();
  return toAuthedUser(row);
}

export type NewRequestFields = Omit<
  typeof requests.$inferInsert,
  'id' | 'requesterId' | 'status' | 'createdAt' | 'updatedAt'
>;

export async function createRequest(
  db: Db,
  id: string,
  requester: AuthedUser,
  fields: NewRequestFields,
  files: ClaimedFile[],
): Promise<VideoRequest> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(requests)
      .values({ ...fields, id, requesterId: requester.id, status: 'queued' })
      .returning();
    if (files.length) {
      await tx.insert(assets).values(
        files.map((f) => ({
          requestId: id,
          purpose: f.purpose,
          originalName: f.originalName,
          path: f.relPath,
          mimeType: f.mimeType,
          sizeBytes: f.sizeBytes,
          uploadedBy: requester.id,
        })),
      );
    }
    await tx.insert(events).values({
      requestId: id,
      type: 'created',
      actorId: requester.id,
      message: `${requester.name ?? requester.email} ${fields.kind === 'brand' ? 'asked for this brand job' : 'asked for this video'}${fields.createdVia ? ` (via ${fields.createdVia})` : ''}. It's in the queue.`,
    });
    return row;
  });
}

export interface ListedRequest {
  request: VideoRequest;
  requester: User;
  thumbnailAssetId: number | null;
}

/**
 * Private requests are invisible to anyone who isn't an owner: every query
 * that returns request-linked data to a viewer adds this condition. Owners see everything.
 */
export function visibleTo(owner: boolean) {
  return owner ? undefined : eq(requests.private, false);
}

export function canSee(r: Pick<VideoRequest, 'private'>, owner: boolean): boolean {
  return owner || !r.private;
}

export async function listRequests(
  db: Db,
  opts: { requesterId?: number; needsAction?: boolean; owner: boolean },
): Promise<ListedRequest[]> {
  const where = and(
    visibleTo(opts.owner),
    // Brand jobs aren't videos: they live on the Brands page.
    ne(requests.kind, 'brand'),
    opts.requesterId ? eq(requests.requesterId, opts.requesterId) : undefined,
    opts.needsAction ? inArray(requests.status, [...NEEDS_ACTION_STATUSES]) : undefined,
  );
  const rows = await db
    .select({ request: requests, requester: users })
    .from(requests)
    .innerJoin(users, eq(users.id, requests.requesterId))
    .where(where)
    .orderBy(desc(requests.createdAt))
    .limit(500);
  if (!rows.length) return [];

  // Until real thumbnails exist (Phase 2), an explainer's first uploaded image stands in.
  const firstImages = await db
    .selectDistinctOn([assets.requestId], { requestId: assets.requestId, id: assets.id })
    .from(assets)
    .where(
      and(
        inArray(
          assets.requestId,
          rows.map((r) => r.request.id),
        ),
        eq(assets.purpose, 'explainer_asset'),
      ),
    )
    .orderBy(assets.requestId, asc(assets.id));
  const thumbs = new Map(firstImages.map((a) => [a.requestId, a.id]));
  return rows.map((r) => ({ ...r, thumbnailAssetId: thumbs.get(r.request.id) ?? null }));
}

/** Ids of queued requests, oldest first: position in line = index + 1. */
export async function queueOrder(db: Db): Promise<string[]> {
  const rows = await db
    .select({ id: requests.id })
    .from(requests)
    .where(eq(requests.status, 'queued' satisfies RequestStatus))
    .orderBy(asc(requests.createdAt));
  return rows.map((r) => r.id);
}

export interface RequestBundle {
  request: VideoRequest;
  requester: User;
  assets: Asset[];
  events: { event: EventRow; actor: User | null }[];
}

export async function getRequest(db: Db, id: string, owner: boolean): Promise<RequestBundle | null> {
  const [row] = await db
    .select({ request: requests, requester: users })
    .from(requests)
    .innerJoin(users, eq(users.id, requests.requesterId))
    .where(and(eq(requests.id, id), visibleTo(owner)));
  if (!row) return null;
  const assetRows = await db.select().from(assets).where(eq(assets.requestId, id)).orderBy(asc(assets.id));
  const eventRows = await db
    .select({ event: events, actor: users })
    .from(events)
    .leftJoin(users, eq(users.id, events.actorId))
    .where(eq(events.requestId, id))
    .orderBy(asc(events.createdAt), asc(events.id));
  return { ...row, assets: assetRows, events: eventRows };
}

export async function getAsset(db: Db, id: number, owner: boolean): Promise<Asset | null> {
  const [row] = await db
    .select({ asset: assets })
    .from(assets)
    .innerJoin(requests, eq(requests.id, assets.requestId))
    .where(and(eq(assets.id, id), visibleTo(owner)));
  return row?.asset ?? null;
}

/** The request row if this viewer may see it, else null (a private one looks exactly like a missing one). */
export async function findVisibleRequest(db: Db, id: string, owner: boolean): Promise<VideoRequest | null> {
  const [row] = await db.select().from(requests).where(and(eq(requests.id, id), visibleTo(owner)));
  return row ?? null;
}

/**
 * Switches an owner's request between private and shared. Returns null when the viewer can't see it
 * (same as missing), false when it can't be private (a teammate's request), true when done.
 */
export async function setRequestPrivate(
  db: Db,
  id: string,
  makePrivate: boolean,
  owners: Set<string>,
): Promise<boolean> {
  const [row] = await db
    .select({ email: users.email })
    .from(requests)
    .innerJoin(users, eq(users.id, requests.requesterId))
    .where(eq(requests.id, id));
  if (!row) return false;
  if (makePrivate && !owners.has(row.email.toLowerCase())) return false;
  await db.update(requests).set({ private: makePrivate }).where(eq(requests.id, id));
  return true;
}
