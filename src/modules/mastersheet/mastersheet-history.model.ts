import mongoose, { type Document, type InferSchemaType } from 'mongoose';

const sheetSummarySchema = new mongoose.Schema(
  {
    sheetKey: { type: String, required: true },
    label: { type: String, required: true },
    totalRows: { type: Number, default: 0 },
    created: { type: Number, default: 0 },
    updated: { type: Number, default: 0 },
    skipped: { type: Number, default: 0 },
    errorCount: { type: Number, default: 0 },
  },
  { _id: false },
);

const mastersheetHistorySchema = new mongoose.Schema(
  {
    uploadedAt: { type: Date, default: () => new Date() },
    uploadedById: { type: String, default: '' },
    uploadedByName: { type: String, default: 'Admin' },
    uploadedByEmail: { type: String, default: '' },
    fileName: { type: String, default: 'mastersheet.xlsx' },
    sheetsProcessed: { type: Number, default: 0 },
    totalCreated: { type: Number, default: 0 },
    totalUpdated: { type: Number, default: 0 },
    totalSkipped: { type: Number, default: 0 },
    totalErrors: { type: Number, default: 0 },
    sheets: { type: [sheetSummarySchema], default: [] },
  },
  { timestamps: false, collection: 'mastersheet_upload_history' },
);

mastersheetHistorySchema.index({ uploadedAt: -1 });

export type MastersheetHistoryDoc = Document & InferSchemaType<typeof mastersheetHistorySchema>;
export const MastersheetHistory = mongoose.model<MastersheetHistoryDoc>('MastersheetHistory', mastersheetHistorySchema);
