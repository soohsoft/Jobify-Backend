// Port of src/routes/notifications.rs — list, unread count, mark all read, mark one read.
import type { RouteDef } from '../http';
import { ok, queryInt, requireUser } from '../http';
import { notFound } from '../error';
import type { AppState } from '../state';

/// One page of a collection plus the unpaginated total, so the response meta carries both
/// (mirrors `routes::common::paginate`).
async function paginate(
  coll: any,
  filter: Record<string, any>,
  page: number,
  limit: number,
  sort: Array<[string, 1 | -1]>,
): Promise<[any[], number]> {
  const total = await coll.count(filter);
  const skip = (Math.max(page, 1) - 1) * limit;
  const data = await coll.find(filter, { sort, skip, limit });
  return [data, total];
}

function totalPages(total: number, limit: number): number {
  return Math.ceil(total / limit);
}

async function list(ctx: any): Promise<Response> {
  const state: AppState = ctx.state;
  const user = requireUser(ctx);
  const page = Math.max(queryInt(ctx.query, 'page', 1), 1);
  const limit = Math.min(Math.max(queryInt(ctx.query, 'limit', 30), 1), 100);
  const [data, total] = await paginate(
    state.db.notifications,
    { user_id: user.id },
    page,
    limit,
    [['created_at', -1]],
  );

  return ok(data, {
    page,
    limit,
    total,
    totalPages: totalPages(total, limit),
  });
}

async function unreadCount(ctx: any): Promise<Response> {
  const state: AppState = ctx.state;
  const user = requireUser(ctx);
  const count = await state.db.notifications.count({ user_id: user.id, read: false });

  return ok({ count });
}

async function readAll(ctx: any): Promise<Response> {
  const state: AppState = ctx.state;
  const user = requireUser(ctx);
  const result = await state.db.notifications.updateMany(
    { user_id: user.id, read: false },
    { $set: { read: true } },
  );

  return ok({ updated: result.modifiedCount });
}

/// Scoped to the caller: `_id` alone would let anyone mark anyone's notification read.
async function readOne(ctx: any): Promise<Response> {
  const state: AppState = ctx.state;
  const user = requireUser(ctx);
  const id = ctx.params.id;
  const result = await state.db.notifications.updateOne(
    { _id: id, user_id: user.id },
    { $set: { read: true } },
  );

  if (result.matchedCount === 0) {
    throw notFound('Notification not found');
  }

  return ok({ id, read: true });
}

export const routes: RouteDef[] = [
  { method: 'GET', pattern: '/notifications', auth: 'protected', handler: list },
  { method: 'GET', pattern: '/notifications/unread-count', auth: 'protected', handler: unreadCount },
  { method: 'PATCH', pattern: '/notifications/read-all', auth: 'protected', handler: readAll },
  { method: 'PATCH', pattern: '/notifications/:id/read', auth: 'protected', handler: readOne },
];
