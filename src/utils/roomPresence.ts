import Container from 'typedi';
import mongoose from 'mongoose';
import Room from '../models/Room';

function resolveIo(ioInstance?: any) {
  if (ioInstance) return ioInstance;
  try {
    return Container.get('socket');
  } catch (_) {
    return null;
  }
}

function getCandidateRoomNames(channelName: string): string[] {
  const chName = channelName.trim();
  const clean = chName.replace(/^(live_|room_)+/, '');
  return [
    `room_${chName}`,
    `live_${chName}`,
    chName,
    `room_${clean}`,
    `live_${clean}`,
    clean,
  ];
}

export function hasUserSocket(userId: string | undefined | null, ioInstance?: any): boolean {
  if (!userId) return false;
  const io = resolveIo(ioInstance);
  if (!io?.sockets?.adapter?.rooms) return false;
  const userRoom = io.sockets.adapter.rooms.get(`user_${userId.toString().trim()}`);
  return Boolean(userRoom && userRoom.size > 0);
}

/**
 * Checks whether a user is genuinely connected and active inside a specific live/party room.
 *
 * A user is considered active inside the room if:
 * 1. The socket server instance is available.
 * 2. The user has an active socket connection in `user_<userId>`.
 * 3. At least one of the user's active sockets is present in the room's socket channel:
 *    `room_<channelName>`, `live_<channelName>`, or `<channelName>`.
 */
export function isHostInRoom(
  hostId: string | undefined | null,
  channelName: string | undefined | null,
  ioInstance?: any
): boolean {
  if (!hostId || !channelName) return false;
  const hostIdStr = hostId.toString().trim();
  const chName = channelName.trim();
  if (!hostIdStr || !chName) return false;

  const io = resolveIo(ioInstance);
  if (!io || !io.sockets?.adapter?.rooms) return false;

  const userRoom = io.sockets.adapter.rooms.get(`user_${hostIdStr}`);
  if (!userRoom || userRoom.size === 0) return false;

  const candidateRoomNames = getCandidateRoomNames(chName);

  for (const rName of candidateRoomNames) {
    const rSet = io.sockets.adapter.rooms.get(rName);
    if (rSet && rSet.size > 0) {
      for (const socketId of userRoom) {
        if (rSet.has(socketId)) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Formats a Room document into the lightweight partyRoom summary expected by app models.
 */
export function formatPartyRoomSummary(
  room: any,
  targetUserId: string,
  currentUserId?: string
): any {
  if (!room) return null;
  const hostDoc = room.hostId && typeof room.hostId === 'object' ? room.hostId : null;
  const hostIdStr = hostDoc
    ? (hostDoc._id || hostDoc.id || '').toString()
    : room.hostId
      ? room.hostId.toString()
      : '';
  const targetIdStr = targetUserId.toString();
  const currentIdStr = currentUserId ? currentUserId.toString() : '';
  const viewersLen = Array.isArray(room.viewers)
    ? room.viewers.length
    : Number(room.viewerCount || 0);

  return {
    _id: room._id,
    id: room._id,
    roomId: room.roomId,
    title: room.title,
    channelName: room.channelName,
    roomType: room.roomType,
    partyRoomOption: room.partyRoomOption,
    roomPhoto: room.roomPhoto,
    status: 'live',
    isLive: true,
    viewerCount: viewersLen,
    hostId: hostDoc
      ? {
          _id: hostDoc._id || hostIdStr,
          id: hostIdStr,
          userId: hostDoc.userId,
          name: hostDoc.name,
          profileImage: hostDoc.profileImage,
        }
      : hostIdStr,
    hostName: hostDoc?.name || undefined,
    isOwnRoom: hostIdStr === targetIdStr,
    isMine: currentIdStr ? hostIdStr === currentIdStr : hostIdStr === targetIdStr,
    isFollowingRoom: currentIdStr ? hostIdStr !== currentIdStr : false,
    token: room.token || undefined,
  };
}

/**
 * Finds the active live `party_room` for each user ID in `userIds`, whether they are
 * hosting their own party room OR seated / watching inside another host's party room.
 */
export async function findActivePartyRoomsForUsers(
  userIds: string[],
  ioInstance?: any
): Promise<Map<string, any>> {
  const result = new Map<string, any>();
  const uniqueIds = Array.from(
    new Set(userIds.map((id) => id?.toString().trim()).filter((id) => Boolean(id) && mongoose.Types.ObjectId.isValid(id)))
  );
  if (uniqueIds.length === 0) return result;

  const objectIds = uniqueIds.map((id) => new mongoose.Types.ObjectId(id));
  const targetIdSet = new Set(uniqueIds);
  const io = resolveIo(ioInstance);

  const liveRooms = await Room.find({
    roomType: 'party_room',
    status: 'live',
    $or: [
      { hostId: { $in: objectIds } },
      { 'seats.userId': { $in: objectIds } },
      { viewers: { $in: objectIds } },
    ],
  })
    .sort({ updatedAt: -1, createdAt: -1 })
    .populate('roomPhoto')
    .populate({
      path: 'hostId',
      select: 'name profileImage userId',
      populate: { path: 'profileImage' },
    })
    .lean();

  const bestScoreByUser = new Map<string, number>();

  for (const room of liveRooms as any[]) {
    const chName = (room.channelName || '').toString().trim();
    if (!chName) continue;

    const hostDoc = room.hostId && typeof room.hostId === 'object' ? room.hostId : null;
    const hostIdStr = hostDoc
      ? (hostDoc._id || hostDoc.id || '').toString()
      : room.hostId
        ? room.hostId.toString()
        : '';

    // Collect candidate users referenced in this room along with their role priority
    const roleByUser = new Map<string, number>();

    if (hostIdStr && targetIdSet.has(hostIdStr)) {
      roleByUser.set(hostIdStr, 3);
    }

    if (Array.isArray(room.seats)) {
      for (const seat of room.seats) {
        if (seat?.status === 'occupied' && seat?.userId) {
          const seatUid = seat.userId.toString();
          if (targetIdSet.has(seatUid) && (roleByUser.get(seatUid) || 0) < 2) {
            roleByUser.set(seatUid, 2);
          }
        }
      }
    }

    if (Array.isArray(room.viewers)) {
      for (const viewer of room.viewers) {
        if (viewer) {
          const viewerUid = viewer.toString();
          if (targetIdSet.has(viewerUid) && (roleByUser.get(viewerUid) || 0) < 1) {
            roleByUser.set(viewerUid, 1);
          }
        }
      }
    }

    for (const [uid, score] of roleByUser.entries()) {
      const prevScore = bestScoreByUser.get(uid) || 0;
      if (score <= prevScore) continue;

      const userInRoomSocket = isHostInRoom(uid, chName, io);
      const userOnlineSocket = hasUserSocket(uid, io);

      // Host or viewer must be genuinely connected inside the room socket;
      // seated occupants are accepted if in the room socket OR online right after seat claim.
      const isPresent = score === 2 ? (userInRoomSocket || userOnlineSocket) : userInRoomSocket;
      if (!isPresent) continue;

      bestScoreByUser.set(uid, score);
      result.set(uid, room);
    }
  }

  return result;
}
