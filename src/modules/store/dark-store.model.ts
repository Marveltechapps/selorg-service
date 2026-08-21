import mongoose, { Document, Schema } from 'mongoose';

export interface IDarkStore extends Document {
  name: string;
  code: string;
  location: { type: 'Point'; coordinates: [number, number] };
  address: { line1: string; line2: string; city: string; state: string; pincode: string };
  serviceRadius: number;
  isActive: boolean;
  operatingHours: { open: string; close: string };
  avgPickPackTime: number;
  contactPhone: string;
  createdAt: Date;
  updatedAt: Date;
}

const darkStoreSchema = new Schema<IDarkStore>(
  {
    name: { type: String, required: true },
    code: { type: String, required: true, unique: true },
    location: {
      type: { type: String, enum: ['Point'], default: 'Point' },
      coordinates: { type: [Number], required: true }, // [lng, lat]
    },
    address: {
      line1: { type: String, default: '' },
      line2: { type: String, default: '' },
      city: { type: String, default: '' },
      state: { type: String, default: '' },
      pincode: { type: String, default: '' },
    },
    serviceRadius: { type: Number, default: 5 }, // km
    isActive: { type: Boolean, default: true },
    operatingHours: {
      open: { type: String, default: '06:00' },
      close: { type: String, default: '23:00' },
    },
    avgPickPackTime: { type: Number, default: 5 }, // minutes
    contactPhone: { type: String, default: '' },
  },
  { timestamps: true },
);

darkStoreSchema.index({ location: '2dsphere' });
darkStoreSchema.index({ isActive: 1 });

export const DarkStore =
  (mongoose.models.DarkStore as mongoose.Model<IDarkStore>) ||
  mongoose.model<IDarkStore>('DarkStore', darkStoreSchema, 'dark_stores');
