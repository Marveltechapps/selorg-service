import mongoose, { Schema, Document } from 'mongoose';

/** Internal ops note on a customer account. Never shown to the customer. */
export interface ICustomerNote extends Document {
  customerId: mongoose.Types.ObjectId;
  note: string;
  authorId?: mongoose.Types.ObjectId;
  authorName?: string;
  createdAt: Date;
  updatedAt: Date;
}

const customerNoteSchema = new Schema<ICustomerNote>(
  {
    customerId: { type: Schema.Types.ObjectId, ref: 'CustomerUser', required: true },
    note: { type: String, required: true, trim: true, maxlength: 1000 },
    authorId: { type: Schema.Types.ObjectId },
    authorName: { type: String, trim: true, maxlength: 120 },
  },
  { timestamps: true, collection: 'customer_notes' },
);
customerNoteSchema.index({ customerId: 1, createdAt: -1 });

export const CustomerNote =
  (mongoose.models.CustomerNote as mongoose.Model<ICustomerNote>) ||
  mongoose.model<ICustomerNote>('CustomerNote', customerNoteSchema);
