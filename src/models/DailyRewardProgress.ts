import mongoose, { Schema, Document } from 'mongoose';

export type DailyRewardActivityMode = 'app' | 'live_room' | 'party_room';

export interface IDailyRewardClaim {
  milestoneKey: string;
  label: string;
  targetHours: number;
  targetSeconds: number;
  coinsAwarded: number;
  gender: 'Female' | 'Male';
  claimedAt: Date;
  coinHistoryId?: mongoose.Types.ObjectId;
}

export interface IDailyRewardProgress extends Document {
  userId: mongoose.Types.ObjectId;
  date: string; // YYYY-MM-DD (IST)
  activeAppSeconds: number;
  liveRoomSeconds: number;
  partyRoomSeconds: number;
  totalActiveSeconds: number;
  lastActivityPingAt?: Date;
  lastActivityMode?: DailyRewardActivityMode;
  claims: IDailyRewardClaim[];
  totalCoinsClaimed: number;
  createdAt: Date;
  updatedAt: Date;
}

const DailyRewardClaimSchema = new Schema(
  {
    milestoneKey: { type: String, required: true },
    label: { type: String, required: true },
    targetHours: { type: Number, required: true },
    targetSeconds: { type: Number, required: true },
    coinsAwarded: { type: Number, required: true },
    gender: { type: String, enum: ['Female', 'Male'], required: true },
    claimedAt: { type: Date, default: Date.now },
    coinHistoryId: { type: Schema.Types.ObjectId, ref: 'CoinHistory' },
  },
  { _id: false }
);

const DailyRewardProgressSchema: Schema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    date: { type: String, required: true },
    activeAppSeconds: { type: Number, default: 0 },
    liveRoomSeconds: { type: Number, default: 0 },
    partyRoomSeconds: { type: Number, default: 0 },
    totalActiveSeconds: { type: Number, default: 0 },
    lastActivityPingAt: { type: Date },
    lastActivityMode: { type: String, enum: ['app', 'live_room', 'party_room'], default: 'app' },
    claims: { type: [DailyRewardClaimSchema], default: [] },
    totalCoinsClaimed: { type: Number, default: 0 },
  },
  { timestamps: true }
);

DailyRewardProgressSchema.index({ userId: 1, date: 1 }, { unique: true });
DailyRewardProgressSchema.index({ date: -1, totalActiveSeconds: -1 });
DailyRewardProgressSchema.index({ 'claims.claimedAt': -1 });

export default mongoose.model<IDailyRewardProgress>('DailyRewardProgress', DailyRewardProgressSchema);
