import mongoose, { Schema, Document } from 'mongoose';

export interface IAdminAuditLog extends Document {
  action: string;
  actorId?: mongoose.Types.ObjectId;
  actorEmail?: string;
  targetId?: mongoose.Types.ObjectId;
  targetEmail?: string;
  status: 'success' | 'failure';
  ip?: string;
  userAgent?: string;
  details?: Record<string, unknown>;
  createdAt: Date;
}

const AdminAuditLogSchema: Schema = new Schema(
  {
    action: { type: String, required: true, index: true },
    actorId: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    actorEmail: { type: String, index: true },
    targetId: { type: Schema.Types.ObjectId, ref: 'User' },
    targetEmail: { type: String },
    status: { type: String, enum: ['success', 'failure'], default: 'success', index: true },
    ip: { type: String },
    userAgent: { type: String },
    details: { type: Schema.Types.Mixed },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  }
);

AdminAuditLogSchema.index({ createdAt: -1 });

export default mongoose.model<IAdminAuditLog>('AdminAuditLog', AdminAuditLogSchema);
