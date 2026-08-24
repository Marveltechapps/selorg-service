import mongoose from 'mongoose';
import {
  PickerUser, PickerShift, PickerShiftAssignment, PickerAttendance, PickerWallet,
  PickerTransaction, PickerWithdrawalRequest, PickerDocument, PickerDevice,
  PickerNotification, PickerBankAccount, PickerWorkLocation, PickerTrainingVideo,
  PickerActionLog,
} from './picker.models';

// ─── User Profile ─────────────────────────────────────────────────────────────

export async function getProfile(userId: string) {
  return PickerUser.findById(userId).lean();
}

export async function updateProfile(userId: string, updates: Record<string, unknown>) {
  const allowed = ['name', 'email', 'age', 'gender', 'photoUri', 'locationType', 'upiId', 'upiName', 'gpsLocation'];
  const safe = Object.fromEntries(Object.entries(updates).filter(([k]) => allowed.includes(k)));
  return PickerUser.findByIdAndUpdate(userId, safe, { new: true }).lean();
}

// ─── Shifts ───────────────────────────────────────────────────────────────────

export async function listAvailableShifts(warehouseKey: string) {
  const query: Record<string, unknown> = { status: 'SCHEDULED' };
  if (warehouseKey) query.warehouseKey = warehouseKey;
  return PickerShift.find(query).sort({ startTime: 1 }).lean();
}

export async function getMyShifts(userId: string) {
  return PickerShiftAssignment.find({ userId: new mongoose.Types.ObjectId(userId), status: { $in: ['ASSIGNED', 'STARTED'] } }).populate('shiftId').sort({ date: 1 }).lean();
}

export async function selectShift(userId: string, shiftId: string) {
  const shift = await PickerShift.findById(shiftId);
  if (!shift) throw Object.assign(new Error('Shift not found'), { statusCode: 404 });
  const assignment = new PickerShiftAssignment({ userId: new mongoose.Types.ObjectId(userId), shiftId: shift._id, date: new Date(), warehouseKey: shift.warehouseKey, status: 'ASSIGNED' });
  await assignment.save();
  return assignment;
}

export async function startShift(userId: string, shiftId: string) {
  const assignment = await PickerShiftAssignment.findOne({ userId: new mongoose.Types.ObjectId(userId), shiftId: new mongoose.Types.ObjectId(shiftId), status: 'ASSIGNED' });
  if (!assignment) throw Object.assign(new Error('Shift assignment not found'), { statusCode: 404 });
  assignment.status = 'STARTED';
  assignment.startedAt = new Date();
  await assignment.save();
  await PickerUser.findByIdAndUpdate(userId, { onBreak: false });
  return assignment;
}

export async function endShift(userId: string, shiftId: string) {
  const assignment = await PickerShiftAssignment.findOne({ userId: new mongoose.Types.ObjectId(userId), shiftId: new mongoose.Types.ObjectId(shiftId), status: 'STARTED' });
  if (!assignment) throw Object.assign(new Error('Shift not started'), { statusCode: 404 });
  assignment.status = 'COMPLETED';
  assignment.completedAt = new Date();
  await assignment.save();
  return assignment;
}

export async function startBreak(userId: string) {
  const attendance = await PickerAttendance.findOne({ userId: new mongoose.Types.ObjectId(userId), punchOut: null, status: 'ON_DUTY' });
  if (!attendance) throw Object.assign(new Error('No active shift found'), { statusCode: 404 });
  attendance.breaks.push({ startTime: new Date() });
  attendance.status = 'ON_BREAK';
  await attendance.save();
  await PickerUser.findByIdAndUpdate(userId, { onBreak: true });
  return attendance;
}

export async function endBreak(userId: string) {
  const attendance = await PickerAttendance.findOne({ userId: new mongoose.Types.ObjectId(userId), punchOut: null, status: 'ON_BREAK' });
  if (!attendance) throw Object.assign(new Error('No active break found'), { statusCode: 404 });
  const lastBreak = attendance.breaks[attendance.breaks.length - 1];
  if (lastBreak && !lastBreak.endTime) lastBreak.endTime = new Date();
  attendance.status = 'ON_DUTY';
  await attendance.save();
  await PickerUser.findByIdAndUpdate(userId, { onBreak: false });
  return attendance;
}

// ─── Attendance ───────────────────────────────────────────────────────────────

export async function punchIn(userId: string, location?: Record<string, unknown>, shiftId?: string) {
  const existing = await PickerAttendance.findOne({ userId: new mongoose.Types.ObjectId(userId), punchOut: null });
  if (existing) throw Object.assign(new Error('Already punched in'), { statusCode: 400 });
  const attendance = new PickerAttendance({ userId: new mongoose.Types.ObjectId(userId), punchIn: new Date(), locationIn: location, shiftId, status: 'ON_DUTY' });
  await attendance.save();
  return attendance;
}

export async function punchOut(userId: string, location?: Record<string, unknown>) {
  const attendance = await PickerAttendance.findOne({ userId: new mongoose.Types.ObjectId(userId), punchOut: null });
  if (!attendance) throw Object.assign(new Error('Not punched in'), { statusCode: 400 });
  attendance.punchOut = new Date();
  attendance.locationOut = location;
  attendance.status = 'COMPLETED';
  const worked = Math.floor((attendance.punchOut.getTime() - attendance.punchIn.getTime()) / 60000);
  const breakTime = attendance.breaks.reduce((s: number, b: any) => s + (b.endTime ? Math.floor((b.endTime.getTime() - b.startTime.getTime()) / 60000) : 0), 0);
  attendance.totalWorkedMinutes = Math.max(0, worked - breakTime);
  await attendance.save();
  return attendance;
}

export async function getAttendance(userId: string, page = 1, limit = 20) {
  const skip = (page - 1) * limit;
  const [records, total] = await Promise.all([
    PickerAttendance.find({ userId: new mongoose.Types.ObjectId(userId) }).sort({ punchIn: -1 }).skip(skip).limit(limit).lean(),
    PickerAttendance.countDocuments({ userId: new mongoose.Types.ObjectId(userId) }),
  ]);
  return { records, total, page, limit, totalPages: Math.ceil(total / limit) };
}

// ─── Wallet ───────────────────────────────────────────────────────────────────

export async function getWallet(userId: string) {
  let wallet = await PickerWallet.findOne({ userId: new mongoose.Types.ObjectId(userId) }).lean();
  if (!wallet) {
    const w = await PickerWallet.create({ userId: new mongoose.Types.ObjectId(userId) });
    wallet = w.toObject();
  }
  return wallet;
}

export async function getTransactions(userId: string, page = 1, limit = 20) {
  const skip = (page - 1) * limit;
  const [transactions, total] = await Promise.all([
    PickerTransaction.find({ userId: new mongoose.Types.ObjectId(userId) }).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    PickerTransaction.countDocuments({ userId: new mongoose.Types.ObjectId(userId) }),
  ]);
  return { transactions, total, page, limit, totalPages: Math.ceil(total / limit) };
}

export async function requestWithdrawal(userId: string, amount: number) {
  const wallet = await PickerWallet.findOne({ userId: new mongoose.Types.ObjectId(userId) });
  if (!wallet) throw Object.assign(new Error('Wallet not found'), { statusCode: 404 });
  if (wallet.availableBalance < amount) throw Object.assign(new Error('Insufficient balance'), { statusCode: 400 });
  wallet.availableBalance -= amount;
  wallet.reservedBalance += amount;
  await wallet.save();
  const request = await PickerWithdrawalRequest.create({ userId: new mongoose.Types.ObjectId(userId), amount, status: 'PENDING' });
  return request;
}

// ─── Documents ────────────────────────────────────────────────────────────────

export async function listDocuments(userId: string) {
  return PickerDocument.find({ userId: new mongoose.Types.ObjectId(userId) }).lean();
}

export async function uploadDocument(userId: string, type: string, url: string, fileName?: string) {
  return PickerDocument.create({ userId: new mongoose.Types.ObjectId(userId), type, url, fileName, status: 'pending' });
}

export async function reviewDocument(documentId: string, status: 'approved' | 'rejected', reviewedBy: string, rejectionReason?: string) {
  return PickerDocument.findByIdAndUpdate(documentId, { status, reviewedBy: new mongoose.Types.ObjectId(reviewedBy), reviewedAt: new Date(), rejectionReason }, { new: true });
}

// ─── Notifications ────────────────────────────────────────────────────────────

export async function getNotifications(userId: string, page = 1, limit = 20) {
  const skip = (page - 1) * limit;
  const [notifications, total, unread] = await Promise.all([
    PickerNotification.find({ userId: new mongoose.Types.ObjectId(userId) }).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    PickerNotification.countDocuments({ userId: new mongoose.Types.ObjectId(userId) }),
    PickerNotification.countDocuments({ userId: new mongoose.Types.ObjectId(userId), read: false }),
  ]);
  return { notifications, total, unread, page, limit, totalPages: Math.ceil(total / limit) };
}

export async function markNotificationRead(userId: string, notificationId: string) {
  return PickerNotification.findOneAndUpdate({ _id: notificationId, userId: new mongoose.Types.ObjectId(userId) }, { read: true }, { new: true });
}

// ─── Bank Accounts ────────────────────────────────────────────────────────────

export async function listBankAccounts(userId: string) {
  return PickerBankAccount.find({ userId: new mongoose.Types.ObjectId(userId) }).lean();
}

export async function addBankAccount(userId: string, data: Record<string, unknown>) {
  return PickerBankAccount.create({ userId: new mongoose.Types.ObjectId(userId), ...data });
}

// ─── Work Locations ───────────────────────────────────────────────────────────

export async function listWorkLocations(type?: string) {
  const query: Record<string, unknown> = { isActive: true };
  if (type) query.type = type;
  return PickerWorkLocation.find(query).lean();
}

// ─── Training Videos ──────────────────────────────────────────────────────────

export async function listTrainingVideos(warehouseKey?: string) {
  const query: Record<string, unknown> = { isActive: true };
  if (warehouseKey) query.warehouseKey = warehouseKey;
  return PickerTrainingVideo.find(query).sort({ order: 1 }).lean();
}

export async function updateTrainingProgress(userId: string, videoId: string, progress: number) {
  const user = await PickerUser.findById(userId);
  if (!user) throw Object.assign(new Error('User not found'), { statusCode: 404 });
  const tp = (user.trainingProgress || {}) as Record<string, number>;
  tp[videoId] = Math.min(100, Math.max(0, progress));
  user.trainingProgress = tp;
  const allVideos = await PickerTrainingVideo.find({ isActive: true }).lean() as Array<{ videoId: string }>;
  const allComplete = allVideos.every((v) => (tp[v.videoId] || 0) >= 100);
  if (allComplete && !user.trainingCompleted) { user.trainingCompleted = true; user.trainingCompletedAt = new Date(); }
  await user.save();
  return { trainingProgress: tp, trainingCompleted: user.trainingCompleted };
}

// ─── Admin Operations ─────────────────────────────────────────────────────────

export async function listPickers(filters: { status?: string; search?: string; warehouseKey?: string; page?: number; limit?: number } = {}) {
  const { status, search, warehouseKey, page = 1, limit = 50 } = filters;
  const query: Record<string, unknown> = {};
  if (status) query.status = status;
  if (warehouseKey) query.currentLocationId = warehouseKey;
  if (search) query.$or = [{ name: { $regex: search, $options: 'i' } }, { phone: { $regex: search, $options: 'i' } }];
  const skip = (page - 1) * limit;
  const [pickers, total] = await Promise.all([PickerUser.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(), PickerUser.countDocuments(query)]);
  return { pickers, total, page, limit, totalPages: Math.ceil(total / limit) };
}

export async function approvePicker(pickerId: string, approvedBy: string) {
  return PickerUser.findByIdAndUpdate(pickerId, { status: 'ACTIVE', approvedAt: new Date(), approvedBy: new mongoose.Types.ObjectId(approvedBy) }, { new: true });
}

export async function rejectPicker(pickerId: string, reason: string) {
  return PickerUser.findByIdAndUpdate(pickerId, { status: 'REJECTED', rejectedReason: reason, rejectedAt: new Date() }, { new: true });
}

export async function listWithdrawalRequests(filters: { status?: string; page?: number; limit?: number } = {}) {
  const { status, page = 1, limit = 20 } = filters;
  const query: Record<string, unknown> = {};
  if (status) query.status = status;
  const skip = (page - 1) * limit;
  const [requests, total] = await Promise.all([PickerWithdrawalRequest.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).populate('userId', 'name phone').lean(), PickerWithdrawalRequest.countDocuments(query)]);
  return { requests, total, page, limit };
}

export async function processWithdrawal(requestId: string, action: 'APPROVED' | 'REJECTED' | 'PAID', processedBy: string, rejectionReason?: string) {
  const request = await PickerWithdrawalRequest.findById(requestId);
  if (!request) throw Object.assign(new Error('Withdrawal request not found'), { statusCode: 404 });
  request.status = action;
  if (action === 'APPROVED') request.approvedBy = new mongoose.Types.ObjectId(processedBy);
  if (action === 'REJECTED') {
    request.rejectionReason = rejectionReason;
    const wallet = await PickerWallet.findOne({ userId: request.userId });
    if (wallet) { wallet.availableBalance += request.amount; wallet.reservedBalance -= request.amount; await wallet.save(); }
  }
  if (action === 'PAID') request.paidAt = new Date();
  await request.save();
  return request;
}

export async function getLiveAttendance(warehouseKey?: string) {
  const query: Record<string, unknown> = { punchOut: null, status: { $in: ['ON_DUTY', 'ON_BREAK'] } };
  if (warehouseKey) query.warehouseKey = warehouseKey;
  return PickerAttendance.find(query).populate('userId', 'name phone').lean();
}

export async function listPickerDevices(filters: { status?: string; warehouseKey?: string } = {}) {
  const query: Record<string, unknown> = {};
  if (filters.status) query.status = filters.status;
  if (filters.warehouseKey) query.warehouseKey = filters.warehouseKey;
  return PickerDevice.find(query).populate('assignedTo', 'name phone').lean();
}

export async function assignDevice(deviceId: string, userId: string) {
  await PickerDevice.findOneAndUpdate({ deviceId }, { assignedTo: new mongoose.Types.ObjectId(userId), status: 'assigned' });
  await PickerUser.findByIdAndUpdate(userId, { activeDeviceId: deviceId });
  return PickerDevice.findOne({ deviceId }).lean();
}

export async function unassignDevice(deviceId: string) {
  const device = await PickerDevice.findOne({ deviceId });
  if (!device) throw Object.assign(new Error('Device not found'), { statusCode: 404 });
  if (device.assignedTo) await PickerUser.findByIdAndUpdate(device.assignedTo, { $unset: { activeDeviceId: '' } });
  device.assignedTo = undefined;
  device.status = 'available';
  await device.save();
  return device;
}

export async function logAction(userId: string, action: string, details?: Record<string, unknown>, entityType?: string, entityId?: string) {
  return PickerActionLog.create({ userId: new mongoose.Types.ObjectId(userId), action, details, entityType, entityId });
}

export async function getPickerById(pickerId: string) {
  return PickerUser.findById(pickerId).lean();
}

export async function updatePickerStatus(pickerId: string, status: string, updatedBy: string) {
  return PickerUser.findByIdAndUpdate(pickerId, { status, updatedBy }, { new: true }).lean();
}

export async function getPerformance(userId: string, startDate?: Date, endDate?: Date) {
  const query: Record<string, unknown> = { userId: new mongoose.Types.ObjectId(userId) };
  if (startDate || endDate) {
    const range: Record<string, Date> = {};
    if (startDate) range.$gte = startDate;
    if (endDate) range.$lte = endDate;
    query.punchIn = range;
  }
  const attendance = await PickerAttendance.find(query).lean() as Array<{ totalWorkedMinutes?: number; ordersCompleted?: number; overtimeMinutes?: number; lateByMinutes?: number; status?: string }>;
  const totalShifts = attendance.length;
  const present = attendance.filter((a) => ['ON_DUTY', 'COMPLETED', 'present'].includes(a.status || '')).length;
  const totalWorked = attendance.reduce((s, a) => s + (a.totalWorkedMinutes || 0), 0);
  const totalOrders = attendance.reduce((s, a) => s + (a.ordersCompleted || 0), 0);
  return { totalShifts, present, absent: totalShifts - present, totalWorkedMinutes: totalWorked, totalOrdersCompleted: totalOrders, averageOrdersPerShift: totalShifts > 0 ? Math.round(totalOrders / totalShifts) : 0 };
}
