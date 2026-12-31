import mongoose, { Schema, Document } from 'mongoose';

export const ANNOUNCEMENT_AUDIENCE_TYPES = [
  'all',
  'specific_user',
  'verified',
  'unverified',
  'female',
  'male',
  'host',
  'agency',
  'coinseller',
  'custom',
] as const;

export type AnnouncementAudienceType = (typeof ANNOUNCEMENT_AUDIENCE_TYPES)[number];

export interface IAnnouncement extends Document {
  title: string;
  message: string;
  redirectUrl?: string;
  buttonText?: string;
  audienceType: AnnouncementAudienceType;
  audienceTypes: AnnouncementAudienceType[];
  userId?: mongoose.Types.ObjectId;
  targetCount?: number;
  mediaType: 'image' | 'video' | 'none';
  mediaId?: mongoose.Types.ObjectId;
  status: 'active' | 'inactive';
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const AnnouncementSchema: Schema = new Schema(
  {
    title: { type: String, required: true },
    message: { type: String, required: true },
    redirectUrl: { type: String },
    buttonText: { type: String },
    audienceType: {
      type: String,
      enum: ANNOUNCEMENT_AUDIENCE_TYPES,
      default: 'all',
      required: true,
      index: true,
    },
    audienceTypes: {
      type: [String],
      enum: ANNOUNCEMENT_AUDIENCE_TYPES,
      default: ['all'],
    },
    userId: { type: Schema.Types.ObjectId, ref: 'User' },
    targetCount: { type: Number, default: 0 },
    mediaType: { type: String, enum: ['image', 'video', 'none'], default: 'none' },
    mediaId: { type: Schema.Types.ObjectId, ref: 'Media' },
    status: { type: String, enum: ['active', 'inactive'], default: 'active', index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);

export default mongoose.model<IAnnouncement>('Announcement', AnnouncementSchema);
