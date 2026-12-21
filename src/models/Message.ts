import mongoose, { Schema, Document } from 'mongoose';

export interface IMessageReaction {
  userId: mongoose.Types.ObjectId;
  reaction: string;
}

export interface IMessageSeen {
  userId: mongoose.Types.ObjectId;
  seenAt: Date;
}

export type AgencyHostInviteFlag = 'pending' | 'accept' | 'reject';

export interface IAgencyHostInviteMetadata {
  type: 'agency_host_invite';
  agencyHostRequestId: string;
  agencyId: string;
  agencyName: string;
  status: 'PENDING' | 'ACCEPTED' | 'REJECTED';
  flag: AgencyHostInviteFlag;
  isOpened: boolean;
  isVerified: boolean;
  openedAt?: string;
  verifiedAt?: string;
}

export function toInviteFlag(status: 'PENDING' | 'ACCEPTED' | 'REJECTED'): AgencyHostInviteFlag {
  const map: Record<'PENDING' | 'ACCEPTED' | 'REJECTED', AgencyHostInviteFlag> = {
    PENDING: 'pending',
    ACCEPTED: 'accept',
    REJECTED: 'reject',
  };
  return map[status];
}

export function formatAgencyHostInviteMessage<T extends { type?: string; metadata?: unknown }>(message: T) {
  if (!message || message.type !== 'agency_host_invite') {
    return message;
  }

  const obj = (message as any).toObject ? (message as any).toObject() : { ...message };
  const meta = obj.metadata as IAgencyHostInviteMetadata | undefined;
  const flag = meta?.flag ?? (meta?.status ? toInviteFlag(meta.status) : 'pending');

  return {
    ...obj,
    type: 'agency_host_invite',
    flag,
    metadata: meta
      ? { ...meta, type: 'agency_host_invite', flag }
      : { type: 'agency_host_invite', flag },
  };
}

export interface IAnnouncementMessageMetadata {
  type: 'announcement';
  announcementId: string;
  title: string;
  redirectUrl?: string;
  buttonText?: string;
  mediaType?: 'image' | 'video' | 'none';
  mediaUrl?: string;
}

export interface IMessage extends Document {
  chatId: mongoose.Types.ObjectId;
  senderId: mongoose.Types.ObjectId;
  type: 'text' | 'image' | 'video' | 'file' | 'system' | 'agency_host_invite' | 'announcement';
  text?: string;
  translation?: string;
  originalLanguage?: string;
  replyToId?: mongoose.Types.ObjectId;
  medias?: mongoose.Types.ObjectId[];
  metadata?: IAgencyHostInviteMetadata | IAnnouncementMessageMetadata | Record<string, unknown>;
  reactions: IMessageReaction[];
  seenBy: IMessageSeen[];
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date;
}

const MessageReactionSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  reaction: { type: String, required: true }
}, { _id: false });

const MessageSeenSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  seenAt: { type: Date, default: Date.now }
}, { _id: false });

const MessageSchema: Schema = new Schema(
  {
    chatId: { type: Schema.Types.ObjectId, ref: 'Chat', required: true },
    senderId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: ['text', 'image', 'video', 'file', 'system', 'agency_host_invite', 'announcement'], default: 'text', required: true },
    text: { type: String },
    translation: { type: String },
    originalLanguage: { type: String },
    replyToId: { type: Schema.Types.ObjectId, ref: 'Message' },
    medias: [{ type: Schema.Types.ObjectId, ref: 'Media' }],
    metadata: { type: Schema.Types.Mixed },
    reactions: [MessageReactionSchema],
    seenBy: [MessageSeenSchema],
    deletedAt: { type: Date }
  },
  {
    timestamps: true,
  }
);

MessageSchema.index({ chatId: 1, createdAt: -1 });
MessageSchema.index({ chatId: 1, deletedAt: 1, createdAt: -1 });
MessageSchema.index({ senderId: 1, createdAt: -1 });

export default mongoose.model<IMessage>('Message', MessageSchema);
