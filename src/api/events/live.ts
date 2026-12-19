import { Server } from 'socket.io';
import { AuthenticatedSocket } from '../middleware/socketAuthMiddleware';
import { LiveStreamService } from '../../services/app/LiveStreamService';
import { GiftService } from '../../services/app/GiftService';
import { PartyRoomRankingService } from '../../services/app/PartyRoomRankingService';
import Room from '../../models/Room';
import mongoose from 'mongoose';
import User from '../../models/User';
import Container from 'typedi';
import { CallService } from '../../services/app/CallService';
import AppLogger from '../loaders/logger';
import { emitSocketError } from '../../utils/socketResponse';
import { ACTIVE_STORE_POPULATE, formatUserActiveStoreItems } from '../../utils/activeStorePopulate';

interface JoinLiveStreamData {
  channelName: string;
}

interface LeaveLiveStreamData {
  channelName: string;
}

interface LiveCommentData {
  channelName: string;
  message: string;
}

const publicChatDisabledRooms = new Set<string>();

export default (socket: AuthenticatedSocket, io: Server) => {
  const liveStreamService = Container.get(LiveStreamService);
  const giftService = Container.get(GiftService);
  const callService = Container.get(CallService);
  const partyRoomRankingService = Container.get(PartyRoomRankingService);

  if (!socket.user) {
    return;
  }

  const userId = socket.user.id;

  // Handler for joining a room (supports join_live and join_room)
  const handleJoin = async (data: JoinLiveStreamData, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: join_room/join_live] Entered. socket.id=${socket.id}, userId=${userId}`);
      const { channelName } = data || {};
      if (!channelName) {
        AppLogger.warn(`[Socket Event: join_room/join_live] Validation failed. Channel name is required. userId=${userId}`);
        emitSocketError(socket, 'join_room', 'Channel name is required to join', 'Validation failed', 'CHANNEL_NAME_REQUIRED', callback);
        return;
      }

      const cleanChannel = channelName.replace(/^(live_|room_)+/, '');
      const nextRoomVariants = Array.from(
        new Set([
          channelName,
          `live_${channelName}`,
          `room_${channelName}`,
          cleanChannel,
          cleanChannel ? `live_${cleanChannel}` : '',
          cleanChannel ? `room_${cleanChannel}` : '',
        ].filter(Boolean))
      );
      const nextVariantSet = new Set(nextRoomVariants);

      const socketData = (socket.data = socket.data || {});
      const prevVariants: Set<string> | undefined = socketData.activeRoomVariants;
      if (prevVariants && prevVariants.size > 0) {
        for (const oldVar of prevVariants) {
          if (!nextVariantSet.has(oldVar)) {
            socket.leave(oldVar);
          }
        }
      }
      socketData.activeRoomVariants = nextVariantSet;

      AppLogger.info(`[Socket Event: join_room/join_live] Calling liveStreamService.joinLiveStream for userId=${userId}, channelName=${channelName}`);
      const liveStream = await liveStreamService.joinLiveStream(userId, channelName);
      if (liveStream?.channelName) {
        const canonicalClean = liveStream.channelName.replace(/^(live_|room_)+/, '');
        for (const extra of [
          liveStream.channelName,
          `live_${liveStream.channelName}`,
          `room_${liveStream.channelName}`,
          canonicalClean,
          canonicalClean ? `live_${canonicalClean}` : '',
          canonicalClean ? `room_${canonicalClean}` : '',
        ]) {
          if (extra) nextVariantSet.add(extra);
        }
      }
      for (const variant of nextVariantSet) {
        socket.join(variant);
      }
      AppLogger.info(`[Socket Event: join_room/join_live] Socket joined room variants for ${channelName}. userId=${userId}`);

      partyRoomRankingService.recordJoin(channelName, userId);
      AppLogger.info(`[Socket Event: join_room/join_live] liveStreamService.joinLiveStream returned successfully. viewerCount=${liveStream.viewerCount}`);

      AppLogger.info(`[Socket Event: join_room/join_live] Fetching User details for presence broadcast. userId=${userId}`);
      const userObj = await User.findById(userId)
        .select('name userId profileImage bio location isPremium gender country activeFrame activeEntry activeChatBubble activeTheme activeRide wealthCoins charmCoins isCoinseller isCoinsellerActive isBd isCustomerService isCs isAgency isBecomeHost isAgencyHost userRole agency ownedAgency selectedRoleTag')
        .populate('profileImage')
        .populate([...ACTIVE_STORE_POPULATE] as any);

      const userJson = await formatUserActiveStoreItems(userObj, false);
      if (userJson) {
        userJson.userId = userJson.userId ?? null;
        userJson.charmRankingDaily = await liveStreamService.getHostDailyCharmRank(userId);
      }

      const joinedResponse = {
        ...liveStream,
        success: true,
        type: 'room_joined',
        activeEntry: userJson?.activeEntry ?? null,
        entry: userJson?.entry ?? null,
        activeFrame: userJson?.activeFrame ?? null,
        frame: userJson?.frame ?? null,
        activeRide: userJson?.activeRide ?? null,
        ride: userJson?.ride ?? null,
        activeChatBubble: userJson?.activeChatBubble ?? null,
        chatBubble: userJson?.chatBubble ?? null,
        chat_bubble: userJson?.chat_bubble ?? null,
        activeTheme: userJson?.activeTheme ?? null,
        theme: userJson?.theme ?? null,
        activeStoreItems: userJson?.activeStoreItems ?? [],
        activeItems: userJson?.activeItems ?? [],
        purchasedStoreItems: userJson?.purchasedStoreItems ?? [],
        purchasedItems: userJson?.purchasedItems ?? [],
        currentUser: userJson || liveStream.currentUser || null,
        user: userJson || liveStream.currentUser || null
      };

      socket.emit('live_joined', joinedResponse);
      socket.emit('room_joined', joinedResponse);

      if (liveStream?.currentMusic && liveStream.currentMusic.musicUrl) {
        const musicEvt = liveStream.currentMusic.isPlaying ? 'music_playing' : 'music_paused';
        socket.emit(musicEvt, {
          success: true,
          type: musicEvt,
          channelName: liveStream.channelName || channelName,
          ...liveStream.currentMusic,
          currentMusic: liveStream.currentMusic,
        });
      }

      const payload = {
        success: true,
        type: 'viewer_joined',
        channelName,
        roomId: liveStream.roomId ?? null,
        room_id: liveStream.roomId ?? null,
        user: userJson || userObj,
        activeFrame: userJson?.activeFrame ?? null,
        frame: userJson?.frame ?? null,
        activeEntry: userJson?.activeEntry ?? null,
        entry: userJson?.entry ?? null,
        activeChatBubble: userJson?.activeChatBubble ?? null,
        chatBubble: userJson?.chatBubble ?? null,
        chat_bubble: userJson?.chat_bubble ?? null,
        activeTheme: userJson?.activeTheme ?? null,
        theme: userJson?.theme ?? null,
        activeRide: userJson?.activeRide ?? null,
        ride: userJson?.ride ?? null,
        activeStoreItems: userJson?.activeStoreItems ?? [],
        activeItems: userJson?.activeItems ?? [],
        purchasedStoreItems: userJson?.purchasedStoreItems ?? [],
        purchasedItems: userJson?.purchasedItems ?? [],
        viewerCount: liveStream.viewerCount,
        charmRankingDaily: userJson?.charmRankingDaily,
        totalGiftRevenue: liveStream?.totalGiftRevenue || 0,
        roomFollowerCount: liveStream?.roomFollowerCount || 0,
        seats: liveStream.seats || [],
        maxSeats: liveStream.seats ? liveStream.seats.length : 0
      };

      AppLogger.info(`[Socket Event: join_room/join_live] Viewer ${userId} joined channel ${channelName}`);

      const cleanJoinChan = channelName.replace(/^(live_|room_)+/, '');
      const joinTargets = new Set<string>([
        channelName,
        `live_${channelName}`,
        `room_${channelName}`,
        cleanJoinChan,
        `live_${cleanJoinChan}`,
        `room_${cleanJoinChan}`,
      ]);
      for (const target of joinTargets) {
        if (target) {
          io.to(target).emit('viewer_joined', payload);
          io.to(target).emit('room_viewer_joined', payload);
        }
      }

      if (typeof callback === 'function') {
        callback({
          success: true,
          type: 'SUCCESS',
          event: 'join_room',
          data: joinedResponse
        });
      }

      AppLogger.info(`[Socket Event: join_room/join_live] Success. User ${userId} joined room_${channelName}`);
    } catch (error: any) {
      const knownErrors = ['Live stream not found or has ended', 'Invalid user ID', 'You are blocked and kicked from this room', 'You are banned from live streaming'];
      if (knownErrors.includes(error.message) || (typeof error.message === 'string' && error.message.toLowerCase().includes('kicked from this room'))) {
        AppLogger.warn(`[Socket Event: join_room/join_live] Warning for userId=${userId}: ${error.message}`);
      } else {
        AppLogger.error(`[Socket Event: join_room/join_live] Error occurred for userId=${userId}: ${error.message}`, error);
      }
      emitSocketError(socket, 'join_room', error, 'Failed to join room', undefined, callback);
    }
  };

  socket.on('join_live', handleJoin);
  socket.on('join_room', handleJoin);

  // Handler for leaving a room (supports leave_live and leave_room)
  const handleLeave = async (data: LeaveLiveStreamData, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: leave_room/leave_live] Entered. socket.id=${socket.id}, userId=${userId}`);
      const { channelName } = data || {};
      if (!channelName) {
        AppLogger.warn(`[Socket Event: leave_room/leave_live] Validation failed. Channel name is missing. userId=${userId}`);
        emitSocketError(socket, 'leave_room', 'Channel name is required', 'Validation failed', 'CHANNEL_NAME_REQUIRED', callback);
        return;
      }

      const cleanLeaveChan = channelName.replace(/^(live_|room_)+/, '');
      AppLogger.info(`[Socket Event: leave_room/leave_live] Socket leaving room variants for ${channelName}. userId=${userId}`);
      const leaveSet = new Set([
        channelName,
        `live_${channelName}`,
        `room_${channelName}`,
        cleanLeaveChan,
        cleanLeaveChan ? `live_${cleanLeaveChan}` : '',
        cleanLeaveChan ? `room_${cleanLeaveChan}` : '',
      ].filter(Boolean));
      const socketData = (socket.data = socket.data || {});
      const trackedVariants: Set<string> | undefined = socketData.activeRoomVariants;
      for (const v of leaveSet) {
        socket.leave(v);
        trackedVariants?.delete(v);
      }

      AppLogger.info(`[Socket Event: leave_room/leave_live] Calling liveStreamService.leaveLiveStream for userId=${userId}, channelName=${channelName}`);
      const liveStream = await liveStreamService.leaveLiveStream(userId, channelName);
      AppLogger.info(`[Socket Event: leave_room/leave_live] liveStreamService.leaveLiveStream returned. Is stream found? ${!!liveStream}`);

      try {
        await callService.endUserActiveCalls(userId, 'left_live_room');
      } catch (_) { }

      AppLogger.info(`[Socket Event: leave_room/leave_live] Fetching User details for leave broadcast. userId=${userId}`);
      const userObj = await User.findById(userId)
        .select('name userId profileImage')
        .populate('profileImage');

      const userJson = userObj ? (userObj.toObject ? userObj.toObject() : userObj) as any : null;
      if (userJson) {
        userJson.userId = userJson.userId ?? null;
        userJson.charmRankingDaily = await liveStreamService.getHostDailyCharmRank(userId);
      }

      const leaveAck = {
        success: true,
        type: 'room_left',
        channelName,
        roomId: liveStream?.roomId ?? null,
        room_id: liveStream?.roomId ?? null,
        viewerCount: liveStream?.viewerCount ?? 0
      };
      socket.emit('live_left', leaveAck);
      socket.emit('room_left', leaveAck);

      if (liveStream) {
        const payload = {
          success: true,
          type: 'viewer_left',
          channelName,
          roomId: liveStream.roomId ?? null,
          room_id: liveStream.roomId ?? null,
          user: userJson || userObj,
          viewerCount: liveStream.viewerCount,
          charmRankingDaily: userJson?.charmRankingDaily,
          totalGiftRevenue: liveStream.totalGiftRevenue || 0,
          roomFollowerCount: liveStream.roomFollowerCount || 0
        };
        AppLogger.info(`[Socket Event: leave_room/leave_live] Broadcasting leave to room variants for ${channelName}.`);
        const targetChan = liveStream.channelName || channelName;
        const cleanTarget = targetChan.replace(/^(live_|room_)+/, '');
        const leaveTargets = new Set<string>([
          targetChan,
          `live_${targetChan}`,
          `room_${targetChan}`,
          cleanTarget,
          `live_${cleanTarget}`,
          `room_${cleanTarget}`,
        ]);
        for (const target of leaveTargets) {
          if (target) {
            io.to(target).emit('viewer_left', payload);
            io.to(target).emit('room_viewer_left', payload);
          }
        }
      } else {
        AppLogger.warn(`[Socket Event: leave_room/leave_live] Stream was not found or already ended. Skipped broadcasting.`);
      }

      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'leave_room', data: leaveAck });
      }

      AppLogger.info(`[Socket Event: leave_room/leave_live] Success. User ${userId} left room_${channelName}`);
    } catch (error: any) {
      AppLogger.error(`[Socket Event: leave_room/leave_live] Error on leave for user ${userId}: ${error.message}`, error);
      emitSocketError(socket, 'leave_room', error, 'Failed to leave room', undefined, callback);
    }
  };

  socket.on('leave_live', handleLeave);
  socket.on('leave_room', handleLeave);

  // Handler for room messages/comments (supports live_comment, room_comment, room_message)
  const handleComment = async (data: LiveCommentData, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: comment] Entered. socket.id=${socket.id}, userId=${userId}`);
      const { channelName, message } = data || {};
      if (!channelName || !message) {
        AppLogger.warn(`[Socket Event: comment] Validation failed. channelName or message missing. userId=${userId}`);
        emitSocketError(socket, 'room_comment', 'Channel name and message are required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }

      // Check if user is blocked in this stream
      const cleanChannel = channelName.replace(/^live_/, '');
      const liveStream = await Room.findOne({
        status: 'live',
        $or: [
          { channelName },
          { channelName: cleanChannel },
          { channelName: `live_${cleanChannel}` }
        ]
      });
      if (liveStream && liveStream.blockedUsers && liveStream.blockedUsers.some(uid => uid.toString() === userId)) {
        emitSocketError(socket, 'room_comment', 'You are blocked from chatting in this room', 'Action forbidden', 'USER_BLOCKED_FROM_ROOM', callback);
        return;
      }

      // Check if public chat is disabled for this room
      if (publicChatDisabledRooms.has(channelName)) {
        const isHost = liveStream && liveStream.hostId && liveStream.hostId.toString() === userId;
        if (!isHost) {
          emitSocketError(socket, 'room_comment', 'Public chat is disabled in this room', 'Action forbidden', 'PUBLIC_CHAT_DISABLED', callback);
          return;
        }
      }

      if (liveStream) {
        await Room.updateOne({ _id: liveStream._id }, { $inc: { commentCount: 1 } });
      }
      partyRoomRankingService.recordComment(channelName, userId);

      AppLogger.info(`[Socket Event: comment] Fetching user details for comment. userId=${userId}`);
      const userObj = await User.findById(userId)
        .select('name userId profileImage bio isPremium activeFrame activeEntry activeChatBubble activeTheme activeRide wealthCoins charmCoins isCoinseller isCoinsellerActive isBd isCustomerService isCs isAgency isBecomeHost isAgencyHost userRole agency ownedAgency selectedRoleTag')
        .populate('profileImage')
        .populate([...ACTIVE_STORE_POPULATE] as any);

      const userJson = await formatUserActiveStoreItems(userObj, false);
      if (userJson) {
        userJson.userId = userJson.userId ?? null;
        userJson.profileImage = userJson.profileImage ?? null;
      }

      const commentMsgId = new mongoose.Types.ObjectId().toString();
      const payload = {
        success: true,
        type: 'new_comment',
        messageId: commentMsgId,
        _id: commentMsgId,
        id: commentMsgId,
        channelName,
        roomId: liveStream?.roomId ?? null,
        room_id: liveStream?.roomId ?? null,
        user: userJson,
        activeFrame: userJson?.activeFrame ?? null,
        frame: userJson?.frame ?? null,
        activeEntry: userJson?.activeEntry ?? null,
        entry: userJson?.entry ?? null,
        activeChatBubble: userJson?.activeChatBubble ?? null,
        chatBubble: userJson?.chatBubble ?? null,
        chat_bubble: userJson?.chat_bubble ?? null,
        activeTheme: userJson?.activeTheme ?? null,
        theme: userJson?.theme ?? null,
        activeRide: userJson?.activeRide ?? null,
        ride: userJson?.ride ?? null,
        activeStoreItems: userJson?.activeStoreItems ?? [],
        activeItems: userJson?.activeItems ?? [],
        message,
        createdAt: new Date()
      };
      AppLogger.info(`[Socket Event: comment] Broadcasting comment payload=${JSON.stringify(payload)}`);

      const cleanChan = channelName.replace(/^(live_|room_)+/, '');
      const broadcastTargets = new Set<string>([
        channelName,
        `live_${channelName}`,
        `room_${channelName}`,
        cleanChan,
        `live_${cleanChan}`,
        `room_${cleanChan}`,
      ]);

      // Chain all room targets so Socket.io delivers to each socket exactly ONCE
      let roomEmitter: any = io;
      for (const target of broadcastTargets) {
        if (target) {
          roomEmitter = roomEmitter.to(target);
        }
      }
      // Broadcast single primary event to all room variants without duplicate packets
      roomEmitter.emit('new_live_comment', payload);

      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'room_comment', data: payload });
      }

      AppLogger.info(`[Socket Event: comment] Success. Broadcasted comment for user ${userId}`);
    } catch (error: any) {
      AppLogger.error(`[Socket Event: comment] Error for user ${userId}: ${error.message}`, error);
      emitSocketError(socket, 'room_comment', error, 'Failed to send comment', undefined, callback);
    }
  };

  socket.on('live_comment', handleComment);
  socket.on('room_comment', handleComment);
  socket.on('room_message', handleComment);

  // Handle Music events
  socket.on('play_music', async (data: { channelName: string; musicUrl: string; musicTitle?: string; musicId?: string; artist?: string; positionMs?: number }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: play_music] Entered. userId=${userId}`);
      const { channelName, musicUrl, musicTitle, musicId, artist, positionMs } = data || {};
      if (!channelName || !musicUrl) {
        emitSocketError(socket, 'play_music', 'channelName and musicUrl are required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }
      const formatted = await liveStreamService.updateRoomMusicState(userId, channelName, 'play', {
        musicId,
        musicUrl,
        musicTitle,
        artist,
        positionMs,
      });
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'play_music', data: { success: true, type: 'music_playing', channelName, ...(formatted || {}), currentMusic: formatted, senderId: userId } });
      }
      AppLogger.info(`[Socket Event: play_music] Persisted and broadcasted music_playing for channel=${channelName}`);
    } catch (error: any) {
      AppLogger.error(`[Socket Event: play_music] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'play_music', error, 'Failed to play music', undefined, callback);
    }
  });

  socket.on('pause_music', async (data: { channelName: string; positionMs?: number }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: pause_music] Entered. userId=${userId}`);
      const { channelName, positionMs } = data || {};
      if (!channelName) {
        emitSocketError(socket, 'pause_music', 'channelName is required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }
      const formatted = await liveStreamService.updateRoomMusicState(userId, channelName, 'pause', { positionMs });
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'pause_music', data: { success: true, type: 'music_paused', channelName, ...(formatted || {}), currentMusic: formatted, senderId: userId } });
      }
    } catch (error: any) {
      AppLogger.error(`[Socket Event: pause_music] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'pause_music', error, 'Failed to pause music', undefined, callback);
    }
  });

  socket.on('resume_music', async (data: { channelName: string; positionMs?: number }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: resume_music] Entered. userId=${userId}`);
      const { channelName, positionMs } = data || {};
      if (!channelName) {
        emitSocketError(socket, 'resume_music', 'channelName is required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }
      const formatted = await liveStreamService.updateRoomMusicState(userId, channelName, 'resume', { positionMs });
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'resume_music', data: { success: true, type: 'music_resumed', channelName, ...(formatted || {}), currentMusic: formatted, senderId: userId } });
      }
    } catch (error: any) {
      AppLogger.error(`[Socket Event: resume_music] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'resume_music', error, 'Failed to resume music', undefined, callback);
    }
  });

  socket.on('seek_music', async (data: { channelName: string; positionMs: number }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: seek_music] Entered. userId=${userId}`);
      const { channelName, positionMs } = data || {};
      if (!channelName) {
        emitSocketError(socket, 'seek_music', 'channelName is required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }
      const formatted = await liveStreamService.updateRoomMusicState(userId, channelName, 'seek', { positionMs });
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'seek_music', data: { success: true, type: 'music_playing', channelName, ...(formatted || {}), currentMusic: formatted, senderId: userId } });
      }
    } catch (error: any) {
      AppLogger.error(`[Socket Event: seek_music] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'seek_music', error, 'Failed to seek music', undefined, callback);
    }
  });

  socket.on('stop_music', async (data: { channelName: string }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: stop_music] Entered. userId=${userId}`);
      const { channelName } = data || {};
      if (!channelName) {
        emitSocketError(socket, 'stop_music', 'channelName is required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }
      await liveStreamService.updateRoomMusicState(userId, channelName, 'stop');
      const payload = { success: true, type: 'music_stopped', channelName, senderId: userId, currentMusic: null };
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'stop_music', data: payload });
      }
      AppLogger.info(`[Socket Event: stop_music] Persisted and broadcasted music_stopped for channel=${channelName}`);
    } catch (error: any) {
      AppLogger.error(`[Socket Event: stop_music] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'stop_music', error, 'Failed to stop music', undefined, callback);
    }
  });

  // Toggle Public Chat event
  socket.on('toggle_public_chat', async (data: { channelName: string; enabled: boolean }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: toggle_public_chat] Entered. userId=${userId}`);
      const { channelName, enabled } = data || {};
      if (!channelName) {
        emitSocketError(socket, 'toggle_public_chat', 'channelName is required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }
      if (!enabled) {
        publicChatDisabledRooms.add(channelName);
      } else {
        publicChatDisabledRooms.delete(channelName);
      }
      const payload = { success: true, channelName, enabled: !!enabled, senderId: userId };
      io.to(`live_${channelName}`).to(`room_${channelName}`).emit('public_chat_toggled', payload);
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'toggle_public_chat', data: payload });
      }
      AppLogger.info(`[Socket Event: toggle_public_chat] Broadcasted public_chat_toggled=${enabled} to live_${channelName}`);
    } catch (error: any) {
      AppLogger.error(`[Socket Event: toggle_public_chat] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'toggle_public_chat', error, 'Failed to toggle public chat', undefined, callback);
    }
  });

  // Handle Game events
  socket.on('start_game', async (data: { channelName: string; gameId: string }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: start_game] Entered. userId=${userId}`);
      const { channelName, gameId } = data || {};
      if (!channelName || !gameId) {
        emitSocketError(socket, 'start_game', 'channelName and gameId are required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }

      const game = await mongoose.model('Game').findById(gameId).populate('image');
      if (!game) {
        emitSocketError(socket, 'start_game', 'Game not found', 'Game not found', 'GAME_NOT_FOUND', callback);
        return;
      }

      // Update the room setting to reflect the active game
      const liveStream = await Room.findOne({ channelName });
      if (liveStream) {
        await mongoose.model('RoomSetting').findOneAndUpdate(
          { hostId: liveStream.hostId },
          { gameId: new mongoose.Types.ObjectId(gameId) }
        );
      }

      const payload = { success: true, type: 'game_started', game, senderId: userId };
      io.to(`live_${channelName}`).to(`room_${channelName}`).emit('game_started', payload);
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'start_game', data: payload });
      }
      AppLogger.info(`[Socket Event: start_game] Broadcasted game_started to rooms`);
    } catch (error: any) {
      AppLogger.error(`[Socket Event: start_game] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'start_game', error, 'Failed to start game', undefined, callback);
    }
  });

  socket.on('end_game', async (data: { channelName: string }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: end_game] Entered. userId=${userId}`);
      const { channelName } = data || {};
      if (!channelName) {
        emitSocketError(socket, 'end_game', 'channelName is required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }

      const liveStream = await Room.findOne({ channelName });
      if (liveStream) {
        await mongoose.model('RoomSetting').findOneAndUpdate(
          { hostId: liveStream.hostId },
          { $unset: { gameId: "" } }
        );
      }

      const payload = { success: true, type: 'game_ended', senderId: userId };
      io.to(`live_${channelName}`).to(`room_${channelName}`).emit('game_ended', payload);
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'end_game', data: payload });
      }
      AppLogger.info(`[Socket Event: end_game] Broadcasted game_ended to rooms`);
    } catch (error: any) {
      AppLogger.error(`[Socket Event: end_game] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'end_game', error, 'Failed to end game', undefined, callback);
    }
  });

  // Handle Emoji and GIF events
  socket.on('send_emoji', async (data: { channelName: string; emoji: string }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: send_emoji] Entered. userId=${userId}`);
      const { channelName, emoji } = data || {};
      if (!channelName || !emoji) {
        emitSocketError(socket, 'send_emoji', 'channelName and emoji are required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }
      const payload = { success: true, type: 'emoji_received', emoji, senderId: userId };
      io.to(`live_${channelName}`).to(`room_${channelName}`).emit('emoji_received', payload);
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'send_emoji', data: payload });
      }
      AppLogger.info(`[Socket Event: send_emoji] Broadcasted emoji_received to rooms`);
    } catch (error: any) {
      AppLogger.error(`[Socket Event: send_emoji] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'send_emoji', error, 'Failed to send emoji', undefined, callback);
    }
  });

  socket.on('send_gif', async (data: { channelName: string; gifUrl: string }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: send_gif] Entered. userId=${userId}`);
      const { channelName, gifUrl } = data || {};
      if (!channelName || !gifUrl) {
        emitSocketError(socket, 'send_gif', 'channelName and gifUrl are required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }
      const payload = { success: true, type: 'gif_received', gifUrl, senderId: userId };
      io.to(`live_${channelName}`).to(`room_${channelName}`).emit('gif_received', payload);
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'send_gif', data: payload });
      }
      AppLogger.info(`[Socket Event: send_gif] Broadcasted gif_received to rooms`);
    } catch (error: any) {
      AppLogger.error(`[Socket Event: send_gif] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'send_gif', error, 'Failed to send gif', undefined, callback);
    }
  });

  // Handle gift sending via sockets
  socket.on('send_gift', async (data: { channelName: string; giftId: string; receiverId?: string; receiverIds?: string[]; contextType?: 'live_stream' | 'party_room' | 'audio_call' | 'video_call'; quantity?: number }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: send_gift] Entered. userId=${userId}`);
      const { channelName, giftId, receiverId, receiverIds, contextType, quantity } = data || {};
      if (!giftId) {
        emitSocketError(socket, 'send_gift', 'giftId is required', 'Validation failed', 'GIFT_ID_REQUIRED', callback);
        return;
      }

      // Collect target receiver IDs
      const targetReceiverIds: string[] = [];
      if (Array.isArray(receiverIds) && receiverIds.length > 0) {
        for (const id of receiverIds) {
          if (id && String(id).trim() && String(id).trim() !== String(userId)) {
            targetReceiverIds.push(String(id).trim());
          }
        }
      } else if (receiverId && String(receiverId).trim()) {
        targetReceiverIds.push(String(receiverId).trim());
      } else if (channelName) {
        const liveStream = await Room.findOne({ channelName, status: 'live' });
        if (liveStream) {
          targetReceiverIds.push(liveStream.hostId.toString());
        }
      }

      if (targetReceiverIds.length === 0) {
        emitSocketError(socket, 'send_gift', 'receiverId or receiverIds are required', 'Validation failed', 'RECEIVER_ID_REQUIRED', callback);
        return;
      }

      const parsedQuantity = quantity ? Number(quantity) : 1;
      const sentPayloads: any[] = [];
      const errors: string[] = [];

      for (const targetId of targetReceiverIds) {
        try {
          const result = await giftService.sendGift(userId, channelName, giftId, targetId, contextType, parsedQuantity);
          const liveRoom = channelName ? await Room.findOne({ channelName }).select('roomId') : null;
          const payload = {
            success: true,
            type: 'gift_sent',
            channelName: channelName || null,
            roomId: liveRoom?.roomId ?? null,
            room_id: liveRoom?.roomId ?? null,
            sender: result.sender,
            host: result.host,
            receiver: result.receiver,
            gift: result.gift,
            quantity: result.quantity,
            createdAt: new Date()
          };

          sentPayloads.push(payload);

          // Record in Party Room Ranking Service (rolling 10-minute window)
          if (channelName && result.gift?.price) {
            partyRoomRankingService.recordGift(channelName, userId, (result.gift.price || 0) * (result.quantity || 1));
          }

          // Emit sockets
          io.to(`live_${channelName}`).to(`room_${channelName}`).emit('gift_sent', payload);
          if (targetId) {
            io.to(`user_${targetId}`).emit('gift_sent', payload);
            io.to(`user_${targetId}`).emit('personal_gift_received', payload);
          }
          io.to(`user_${userId}`).emit('gift_sent', payload);

          // If global announcement enabled for this gift, broadcast to all live streams and rooms
          if (result.gift.showInAllLiveStreams) {
            io.emit('global_gift_announcement', {
              ...payload,
              isGlobalAnnouncement: true,
            });
          }
        } catch (err: any) {
          AppLogger.error(`[Socket Event: send_gift] Gift failed for receiverId=${targetId}: ${err.message}`);
          errors.push(err.message);
        }
      }

      if (sentPayloads.length === 0) {
        emitSocketError(socket, 'send_gift', errors.join('; ') || 'Failed to send gift', 'Send gift failed', undefined, callback);
        return;
      }

      if (typeof callback === 'function') {
        callback({
          success: true,
          type: 'SUCCESS',
          event: 'send_gift',
          data: sentPayloads.length === 1 ? sentPayloads[0] : sentPayloads
        });
      }
    } catch (error: any) {
      AppLogger.error(`[Socket Event: send_gift] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'send_gift', error, 'Failed to send gift', undefined, callback);
    }
  });

  // User joins a seat in a party room
  socket.on('join_seat', async (data: { channelName: string; seatIndex: number }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: join_seat] Entered. userId=${userId}`);
      const { channelName, seatIndex } = data || {};
      if (!channelName || seatIndex === undefined) {
        emitSocketError(socket, 'join_seat', 'channelName and seatIndex are required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }
      const result = await liveStreamService.joinSeat(userId, channelName, seatIndex);
      AppLogger.info(`[Socket Event: join_seat] Success. userId=${userId}, response=${JSON.stringify(result)}`);
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'join_seat', data: result });
      }
    } catch (error: any) {
      AppLogger.error(`[Socket Event: join_seat] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'join_seat', error, 'Failed to join seat', undefined, callback);
    }
  });

  // User leaves a seat in a party room (or host removes a user from a seat)
  socket.on('leave_seat', async (data: { channelName: string; targetUserId?: string; seatIndex?: number }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: leave_seat] Entered. userId=${userId}`);
      const { channelName, targetUserId, seatIndex } = data || {};
      if (!channelName) {
        emitSocketError(socket, 'leave_seat', 'channelName is required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }
      const userToLeave = (targetUserId && targetUserId !== userId) ? targetUserId : userId;
      const parsedSeatIndex = seatIndex !== undefined ? Number(seatIndex) : undefined;
      const result = await liveStreamService.leaveSeat(userToLeave, channelName, userId, parsedSeatIndex);
      AppLogger.info(`[Socket Event: leave_seat] Success. userId=${userId}, response=${JSON.stringify(result)}`);
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'leave_seat', data: result });
      }
    } catch (error: any) {
      AppLogger.error(`[Socket Event: leave_seat] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'leave_seat', error, 'Failed to leave seat', undefined, callback);
    }
  });

  // Handle blocking user from host
  socket.on('block_user', async (data: { channelName: string; userIdToBlock: string }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: block_user] Entered. userId=${userId}`);
      const { channelName, userIdToBlock } = data || {};
      if (!channelName || !userIdToBlock) {
        emitSocketError(socket, 'block_user', 'channelName and userIdToBlock are required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }

      const result = await liveStreamService.blockUserFromRoom(userId, channelName, userIdToBlock);
      AppLogger.info(`[Socket Event: block_user] Success. Blocked user ${userIdToBlock} in room live_${channelName}. response=${JSON.stringify(result)}`);
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'block_user', data: result });
      }
    } catch (error: any) {
      AppLogger.error(`[Socket Event: block_user] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'block_user', error, 'Failed to block user', undefined, callback);
    }
  });

  // Change seat
  socket.on('change_seat', async (data: { channelName: string; newSeatIndex?: number; seatIndex?: number }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: change_seat] Entered. userId=${userId}`);
      const { channelName } = data || {};
      const targetIndex = data?.newSeatIndex !== undefined ? Number(data.newSeatIndex) : (data?.seatIndex !== undefined ? Number(data.seatIndex) : undefined);
      if (!channelName || targetIndex === undefined || isNaN(targetIndex)) {
        emitSocketError(socket, 'change_seat', 'channelName and newSeatIndex/seatIndex are required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }
      const result = await liveStreamService.changeSeat(userId, channelName, targetIndex);
      AppLogger.info(`[Socket Event: change_seat] Success. userId=${userId}`);
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'change_seat', data: result });
      }
    } catch (error: any) {
      AppLogger.error(`[Socket Event: change_seat] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'change_seat', error, 'Failed to change seat', undefined, callback);
    }
  });

  // Take seat (alias)
  socket.on('take_seat', async (data: { channelName: string; newSeatIndex?: number; seatIndex?: number }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: take_seat] Entered. userId=${userId}`);
      const { channelName } = data || {};
      const targetIndex = data?.newSeatIndex !== undefined ? Number(data.newSeatIndex) : (data?.seatIndex !== undefined ? Number(data.seatIndex) : undefined);
      if (!channelName || targetIndex === undefined || isNaN(targetIndex)) {
        emitSocketError(socket, 'take_seat', 'channelName and seatIndex are required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }
      const result = await liveStreamService.changeSeat(userId, channelName, targetIndex);
      AppLogger.info(`[Socket Event: take_seat] Success. userId=${userId}`);
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'take_seat', data: result });
      }
    } catch (error: any) {
      AppLogger.error(`[Socket Event: take_seat] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'take_seat', error, 'Failed to take seat', undefined, callback);
    }
  });

  // Join seat (alias)
  socket.on('join_seat', async (data: { channelName: string; newSeatIndex?: number; seatIndex?: number }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: join_seat] Entered. userId=${userId}`);
      const { channelName } = data || {};
      const targetIndex = data?.newSeatIndex !== undefined ? Number(data.newSeatIndex) : (data?.seatIndex !== undefined ? Number(data.seatIndex) : undefined);
      if (!channelName || targetIndex === undefined || isNaN(targetIndex)) {
        emitSocketError(socket, 'join_seat', 'channelName and seatIndex are required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }
      const result = await liveStreamService.changeSeat(userId, channelName, targetIndex);
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'join_seat', data: result });
      }
    } catch (error: any) {
      emitSocketError(socket, 'join_seat', error, 'Failed to join seat', undefined, callback);
    }
  });

  // Leave seat
  socket.on('leave_seat', async (data: { channelName: string; targetUserId?: string; seatIndex?: number }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: leave_seat] Entered. userId=${userId}, targetUserId=${data?.targetUserId}, seatIndex=${data?.seatIndex}`);
      const { channelName } = data || {};
      if (!channelName) {
        emitSocketError(socket, 'leave_seat', 'channelName is required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }
      const targetUser = data?.targetUserId || userId;
      const requesterId = data?.targetUserId && data?.targetUserId !== userId ? userId : undefined;
      const result = await liveStreamService.leaveSeat(targetUser, channelName, requesterId, data?.seatIndex);
      AppLogger.info(`[Socket Event: leave_seat] Success. userId=${userId}, targetUser=${targetUser}`);
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'leave_seat', data: result });
      }
    } catch (error: any) {
      AppLogger.error(`[Socket Event: leave_seat] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'leave_seat', error, 'Failed to leave seat', undefined, callback);
    }
  });

  // Lock seat
  socket.on('lock_seat', async (data: { channelName: string; seatIndex: number; lock: boolean }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: lock_seat] Entered. userId=${userId}`);
      const { channelName, seatIndex, lock } = data || {};
      if (!channelName || seatIndex === undefined || lock === undefined) {
        emitSocketError(socket, 'lock_seat', 'channelName, seatIndex, and lock are required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }
      const result = await liveStreamService.lockSeat(userId, channelName, seatIndex, lock);
      AppLogger.info(`[Socket Event: lock_seat] Success. userId=${userId}, response=${JSON.stringify(result)}`);
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'lock_seat', data: result });
      }
    } catch (error: any) {
      AppLogger.error(`[Socket Event: lock_seat] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'lock_seat', error, 'Failed to lock seat', undefined, callback);
    }
  });

  // Mute seat
  socket.on('mute_seat', async (data: { channelName: string; seatIndex: number; mute: boolean }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: mute_seat] Entered. userId=${userId}`);
      const { channelName, seatIndex, mute } = data || {};
      if (!channelName || seatIndex === undefined || mute === undefined) {
        emitSocketError(socket, 'mute_seat', 'channelName, seatIndex, and mute are required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }
      const result = await liveStreamService.muteSeat(userId, channelName, seatIndex, mute);
      AppLogger.info(`[Socket Event: mute_seat] Success. userId=${userId}, response=${JSON.stringify(result)}`);
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'mute_seat', data: result });
      }
    } catch (error: any) {
      AppLogger.error(`[Socket Event: mute_seat] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'mute_seat', error, 'Failed to mute seat', undefined, callback);
    }
  });

  // Mute all seats
  socket.on('mute_all_seats', async (data: { channelName: string; mute: boolean }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: mute_all_seats] Entered. userId=${userId}`);
      const { channelName, mute } = data || {};
      if (!channelName || mute === undefined) {
        emitSocketError(socket, 'mute_all_seats', 'channelName and mute are required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }
      const result = await liveStreamService.muteAllSeats(userId, channelName, mute);
      AppLogger.info(`[Socket Event: mute_all_seats] Success. userId=${userId}, response=${JSON.stringify(result)}`);
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'mute_all_seats', data: result });
      }
    } catch (error: any) {
      AppLogger.error(`[Socket Event: mute_all_seats] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'mute_all_seats', error, 'Failed to mute all seats', undefined, callback);
    }
  });

  // Kick user
  socket.on('kick_user', async (data: { channelName: string; targetUserId: string }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: kick_user] Entered. userId=${userId}`);
      const { channelName, targetUserId } = data || {};
      if (!channelName || !targetUserId) {
        emitSocketError(socket, 'kick_user', 'channelName and targetUserId are required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }
      await liveStreamService.kickUser(userId, channelName, targetUserId);
      AppLogger.info(`[Socket Event: kick_user] Success. userId=${userId} kicked targetUserId=${targetUserId}`);
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'kick_user' });
      }
    } catch (error: any) {
      AppLogger.error(`[Socket Event: kick_user] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'kick_user', error, 'Failed to kick user', undefined, callback);
    }
  });

  // Invite to seat
  socket.on('invite_to_seat', async (data: { channelName: string; targetUserId: string; seatIndex: number }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: invite_to_seat] Entered. userId=${userId}`);
      const { channelName, targetUserId, seatIndex } = data || {};
      if (!channelName || !targetUserId || seatIndex === undefined) {
        emitSocketError(socket, 'invite_to_seat', 'channelName, targetUserId, and seatIndex are required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }
      await liveStreamService.inviteToSeat(userId, channelName, targetUserId, seatIndex);
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'invite_to_seat' });
      }
    } catch (error: any) {
      AppLogger.error(`[Socket Event: invite_to_seat] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'invite_to_seat', error, 'Failed to send invitation', undefined, callback);
    }
  });

  // Make admin
  socket.on('make_admin', async (data: { channelName: string; targetUserId: string; isAdmin: boolean }, callback?: any) => {
    try {
      AppLogger.info(`[Socket Event: make_admin] Entered. userId=${userId}`);
      const { channelName, targetUserId, isAdmin } = data || {};
      if (!channelName || !targetUserId || isAdmin === undefined) {
        emitSocketError(socket, 'make_admin', 'channelName, targetUserId and isAdmin are required', 'Validation failed', 'VALIDATION_FAILED', callback);
        return;
      }
      await liveStreamService.makeAdmin(userId, channelName, targetUserId, isAdmin);
      AppLogger.info(`[Socket Event: make_admin] Success. userId=${userId} set targetUserId=${targetUserId} isAdmin=${isAdmin} in channel=${channelName}`);
      if (typeof callback === 'function') {
        callback({ success: true, type: 'SUCCESS', event: 'make_admin' });
      }
    } catch (error: any) {
      AppLogger.error(`[Socket Event: make_admin] Error for user ${userId}: ${error.message}`);
      emitSocketError(socket, 'make_admin', error, 'Failed to update admin status', undefined, callback);
    }
  });

  // Broadcast user's actual Agora UID to the room so speaking indicators match every profile
  socket.on('room_agora_uid', async (data: { channelName: string; agoraUid: number }) => {
    try {
      const { channelName, agoraUid } = data || {};
      if (!channelName || !agoraUid) return;
      const cleanChan = channelName.replace(/^(live_|room_)+/, '');
      const targets = new Set<string>([
        channelName,
        `live_${channelName}`,
        `room_${channelName}`,
        cleanChan,
        cleanChan ? `live_${cleanChan}` : '',
        cleanChan ? `room_${cleanChan}` : '',
      ].filter(Boolean));

      const userObj = await User.findById(userId).select('userId').lean();
      const payload = {
        channelName,
        userId,
        numericUserId: userObj?.userId ?? null,
        agoraUid: Number(agoraUid),
      };
      for (const target of targets) {
        io.to(target).emit('room_agora_uid', payload);
      }
    } catch (err: any) {
      AppLogger.warn(`[Socket Event: room_agora_uid] Error for user ${userId}: ${err?.message}`);
    }
  });

  // Handle socket disconnect (clean up if host or viewer)
  socket.on('disconnect', async () => {
    AppLogger.info(`[Socket Event: disconnect] Entered. socket.id=${socket.id}, userId=${userId}`);
    try {
      // 1. Check if the disconnected user was hosting an active NON-party livestream
      // (Party rooms stay active even when host/admin leaves)
      AppLogger.info(`[Socket Event: disconnect] Checking if userId=${userId} is host of any active livestream`);
      const activeStream = await Room.findOne({ hostId: userId, status: 'live', roomType: { $ne: 'party_room' } });
      if (activeStream) {
        AppLogger.info(`[Socket Event: disconnect] Host disconnected. Scheduling ending live stream in 30 seconds for channel: ${activeStream.channelName}`);
        setTimeout(async () => {
          try {
            // Check if the user has reconnected with any socket
            const userRoom = io.sockets.adapter.rooms.get(`user_${userId}`);
            if (userRoom && userRoom.size > 0) {
              AppLogger.info(`[Socket Event: disconnect] Host userId=${userId} has active connections (${userRoom.size}). Keeping stream active.`);
              return;
            }
            // Double check if the stream is still live
            const stillActiveStream = await Room.findOne({ hostId: userId, status: 'live', roomType: { $ne: 'party_room' } });
            if (stillActiveStream) {
              AppLogger.info(`[Socket Event: disconnect] Host did not reconnect within timeout. Ending live stream: ${stillActiveStream.channelName}`);
              await liveStreamService.endLiveStream(userId, stillActiveStream.channelName);
              AppLogger.info(`[Socket Event: disconnect] Successfully ended stream for host: ${stillActiveStream.channelName}`);
            }
          } catch (err: any) {
            AppLogger.error(`[Socket Event: disconnect] Error ending stream after timeout for user ${userId}: ${err.message}`, err);
          }
        }, 30000);
      } else {
        AppLogger.info(`[Socket Event: disconnect] User is not hosting any active non-party livestream.`);
      }

      // 2. Check if the user was watching or seated in any active streams and remove them after grace period
      AppLogger.info(`[Socket Event: disconnect] Scheduling viewer/seat check for userId=${userId} in 30 seconds`);
      setTimeout(async () => {
        try {
          const streamsWatched = await Room.find({
            status: 'live',
            $or: [{ viewers: userId }, { 'seats.userId': userId }]
          });
          AppLogger.info(`[Socket Event: disconnect] Found ${streamsWatched.length} active streams (viewer or seated) for user ${userId} after timeout`);
          for (const stream of streamsWatched) {
            // Only keep the user in THIS stream if they still have an active socket joined to THIS specific room
            if (liveStreamService.isUserInRoomSocket(userId, stream.channelName)) {
              AppLogger.info(`[Socket Event: disconnect] User ${userId} still has an active socket in stream ${stream.channelName}. Keeping in stream.`);
              continue;
            }
            AppLogger.info(`[Socket Event: disconnect] Removing viewer/seat ${userId} from stream ${stream.channelName}`);
            const updatedStream = await liveStreamService.leaveLiveStream(userId, stream.channelName);

            const userObj = await User.findById(userId)
              .select('name userId profileImage')
              .populate('profileImage');

            const userJson = userObj ? (userObj.toObject ? userObj.toObject() : userObj) as any : null;
            if (userJson) {
              userJson.userId = userJson.userId ?? null;
              userJson.charmRankingDaily = await liveStreamService.getHostDailyCharmRank(userId);
            }

            const payload = {
              success: true,
              type: 'viewer_left',
              channelName: stream.channelName,
              roomId: stream.roomId ?? null,
              room_id: stream.roomId ?? null,
              user: userJson || userObj,
              viewerCount: updatedStream ? updatedStream.viewerCount : Math.max(0, (stream.viewerCount || 1) - 1),
              charmRankingDaily: userJson?.charmRankingDaily,
              totalGiftRevenue: stream.totalGiftRevenue || 0,
              roomFollowerCount: stream.roomFollowerCount || 0
            };
            const cleanDisc = stream.channelName.replace(/^(live_|room_)+/, '');
            const discTargets = new Set<string>([
              stream.channelName,
              `live_${stream.channelName}`,
              `room_${stream.channelName}`,
              cleanDisc,
              `live_${cleanDisc}`,
              `room_${cleanDisc}`,
            ]);
            AppLogger.info(`[Socket Event: disconnect] Broadcasting viewer_left/room_viewer_left to variants of ${stream.channelName}.`);
            for (const target of discTargets) {
              if (target) {
                io.to(target).emit('viewer_left', payload);
                io.to(target).emit('room_viewer_left', payload);
              }
            }
          }
        } catch (err: any) {
          AppLogger.error(`[Socket Event: disconnect] Error in viewer disconnect timeout for user ${userId}: ${err.message}`, err);
        }
      }, 6000);
      AppLogger.info(`[Socket Event: disconnect] Completed disconnect cleanup for userId=${userId}`);
    } catch (error: any) {
      AppLogger.error(`[Socket Event: disconnect] Error cleaning up live stream on disconnect for user ${userId}: ${error.message}`, error);
    }
  });
};
