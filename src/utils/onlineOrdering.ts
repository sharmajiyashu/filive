import Container from 'typedi';
import mongoose from 'mongoose';

function resolveSocketIo(ioInstance?: any) {
  if (ioInstance) return ioInstance;
  try {
    return Container.get('socket');
  } catch (_) {
    return null;
  }
}

/**
 * Extracts ObjectIds of all users currently holding an active socket connection (`user_<id>`).
 */
export function getOnlineSocketObjectIds(ioInstance?: any): mongoose.Types.ObjectId[] {
  const io = resolveSocketIo(ioInstance);
  const rooms: Map<string, Set<string>> | undefined = io?.sockets?.adapter?.rooms;
  if (!rooms) return [];

  const seen = new Set<string>();
  const ids: mongoose.Types.ObjectId[] = [];
  for (const [roomName, sockets] of rooms.entries()) {
    if (roomName.startsWith('user_') && sockets && sockets.size > 0) {
      const rawId = roomName.slice(5);
      if (!seen.has(rawId) && mongoose.Types.ObjectId.isValid(rawId)) {
        seen.add(rawId);
        ids.push(new mongoose.Types.ObjectId(rawId));
      }
    }
  }
  return ids;
}

/**
 * Fetches paginated documents with active-socket users strictly ordered before offline users,
 * preserving the caller's exact `sortOptions` within both the online and offline partitions.
 */
export async function findOnlineFirstPaginated<T = any>(params: {
  model: mongoose.Model<any>;
  baseQuery: Record<string, any>;
  userIdField: string;
  sortOptions: Record<string, any>;
  page: number;
  limit: number;
  buildQuery: (q: any) => any;
  ioInstance?: any;
}): Promise<{ docs: T[]; total: number }> {
  const { model, baseQuery, userIdField, sortOptions, page, limit, buildQuery, ioInstance } = params;
  const skip = Math.max(0, (Math.max(1, page) - 1) * Math.max(1, limit));
  const safeLimit = Math.max(1, limit);
  const onlineIds = getOnlineSocketObjectIds(ioInstance);

  if (onlineIds.length === 0) {
    const [total, docs] = await Promise.all([
      model.countDocuments(baseQuery),
      buildQuery(model.find(baseQuery).sort(sortOptions).skip(skip).limit(safeLimit)),
    ]);
    return { docs, total };
  }

  const onlineQuery = { $and: [baseQuery, { [userIdField]: { $in: onlineIds } }] };
  const offlineQuery = { $and: [baseQuery, { [userIdField]: { $nin: onlineIds } }] };

  const [total, onlineTotal] = await Promise.all([
    model.countDocuments(baseQuery),
    model.countDocuments(onlineQuery),
  ]);

  if (skip < onlineTotal) {
    const onlineDocs: T[] = await buildQuery(
      model.find(onlineQuery).sort(sortOptions).skip(skip).limit(safeLimit)
    );
    const remaining = safeLimit - onlineDocs.length;
    if (remaining > 0) {
      const offlineDocs: T[] = await buildQuery(
        model.find(offlineQuery).sort(sortOptions).skip(0).limit(remaining)
      );
      return { docs: [...onlineDocs, ...offlineDocs], total };
    }
    return { docs: onlineDocs, total };
  }

  const offlineSkip = skip - onlineTotal;
  const offlineDocs: T[] = await buildQuery(
    model.find(offlineQuery).sort(sortOptions).skip(offlineSkip).limit(safeLimit)
  );
  return { docs: offlineDocs, total };
}

/**
 * Stable O(n) partition placing online items first and offline items after,
 * preserving existing relative ranking order inside each partition.
 */
export function partitionOnlineFirst<T>(items: T[], isOnline: (item: T) => boolean): T[] {
  const online: T[] = [];
  const offline: T[] = [];
  for (const item of items) {
    if (isOnline(item)) {
      online.push(item);
    } else {
      offline.push(item);
    }
  }
  return [...online, ...offline];
}
