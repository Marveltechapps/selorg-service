import { Router } from 'express';
import multer from 'multer';
import path from 'path';

// Auth middleware
import { protect, authorize } from './hhd.auth.middleware';
import { USER_ROLE } from './hhd.constants';

// Auth controller
import {
  sendOTP,
  resendOTP,
  verifyOTPHandler,
  getMe,
  logout,
} from './hhd.auth.controller';

// Order controller
import {
  getOrders,
  getOrder,
  createOrder,
  updateOrderStatus,
  getOrdersByStatus,
  getAssignOrdersByStatus,
  updateAssignOrderStatus,
  getCompletedOrders,
} from './hhd.order.controller';

// Item controller
import {
  getOrderItems,
  scanItem,
  getSubstitutes,
  markItemNotFound,
  updateItem,
} from './hhd.item.controller';

// Bag controller
import { scanBag, updateBag, getBag } from './hhd.bag.controller';

// Rack controller
import { scanRack, getRack, getAvailableRacks } from './hhd.rack.controller';

// Photo controller
import { uploadPhoto, getPhoto, verifyPhoto } from './hhd.photo.controller';

// User controller
import {
  getProfile,
  updateProfile,
  getContract,
  getEmployment,
  getLinkedPickerProfile,
  postHeartbeat,
} from './hhd.user.controller';

// Dashboard controller
import { getDashboard } from './hhd.dashboard.controller';

// Admin controller
import { linkPickerUserToHhd } from './hhd.admin.controller';

// Devices controller
import { getCurrentDevice } from './hhd.devices.controller';

// Scanned item controller
import {
  createScannedItem,
  getScannedItems,
  getScannedItem,
} from './hhd.scanneditem.controller';

// Task controller
import { getTasks, updateTask } from './hhd.task.controller';

// Pick controller
import { reportIssue } from './hhd.pick.controller';

// ─── Multer setup for photo uploads ──────────────────────────────────────────

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, process.env.UPLOAD_DIR || 'uploads/');
  },
  filename: (_req, file, cb) => {
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    cb(null, `hhd-${uniqueSuffix}${path.extname(file.originalname)}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed'));
    }
  },
});

// ─── Router ───────────────────────────────────────────────────────────────────

const router = Router();

// ── Auth routes (/auth) ───────────────────────────────────────────────────────
const authRouter = Router();
authRouter.post('/send-otp', sendOTP);
authRouter.post('/resend-otp', resendOTP);
authRouter.post('/verify-otp', verifyOTPHandler);
authRouter.get('/me', protect, getMe);
authRouter.post('/logout', protect, logout);

// ── Order routes (/orders) ────────────────────────────────────────────────────
const orderRouter = Router();
orderRouter.use(protect);
orderRouter.route('/').get(getOrders).post(createOrder);
orderRouter.get('/completed', getCompletedOrders);
orderRouter.get('/status/:status', getOrdersByStatus);
orderRouter.get('/assignorders/status/:status', getAssignOrdersByStatus);
orderRouter.put('/assignorders/:orderId/status', updateAssignOrderStatus);
orderRouter.get('/:orderId', getOrder);
orderRouter.put('/:orderId/status', updateOrderStatus);

// ── Item routes (/items) ──────────────────────────────────────────────────────
const itemRouter = Router();
itemRouter.use(protect);
itemRouter.get('/order/:orderId', getOrderItems);
itemRouter.get('/substitutes', getSubstitutes);
itemRouter.post('/scan', scanItem);
itemRouter.put('/:itemId/not-found', markItemNotFound);
itemRouter.put('/:itemId', updateItem);

// ── Bag routes (/bags) ────────────────────────────────────────────────────────
const bagRouter = Router();
bagRouter.use(protect);
bagRouter.post('/scan', scanBag);
bagRouter.route('/:bagId').get(getBag).put(updateBag);

// ── Rack routes (/racks) ──────────────────────────────────────────────────────
const rackRouter = Router();
rackRouter.use(protect);
rackRouter.post('/scan', scanRack);
rackRouter.get('/available', getAvailableRacks);
rackRouter.get('/:rackCode', getRack);

// ── Photo routes (/photos) ────────────────────────────────────────────────────
const photoRouter = Router();
photoRouter.use(protect);
photoRouter.post('/', upload.single('photo'), uploadPhoto);
photoRouter.get('/order/:orderId/bag/:bagId', getPhoto);
photoRouter.put('/:photoId/verify', verifyPhoto);

// ── User routes (/users) ──────────────────────────────────────────────────────
const userRouter = Router();
userRouter.use(protect);
userRouter.route('/profile').get(getProfile).put(updateProfile);
userRouter.get('/contract', getContract);
userRouter.get('/employment', getEmployment);
userRouter.get('/linked-picker-profile', getLinkedPickerProfile);
userRouter.post('/heartbeat', postHeartbeat);

// ── Dashboard routes (/dashboard) ─────────────────────────────────────────────
const dashboardRouter = Router();
dashboardRouter.use(protect);
dashboardRouter.get('/', getDashboard);

// ── Admin routes (/admin) ─────────────────────────────────────────────────────
const adminRouter = Router();
adminRouter.use(protect);
adminRouter.use(authorize(USER_ROLE.ADMIN));
adminRouter.put('/picker-users/:pickerUserId/link', linkPickerUserToHhd);

// ── Device routes (/devices) ──────────────────────────────────────────────────
const deviceRouter = Router();
deviceRouter.use(protect);
deviceRouter.get('/current', getCurrentDevice);

// ── Scanned item routes (/scanned-items) ──────────────────────────────────────
const scannedItemRouter = Router();
scannedItemRouter.use(protect);
scannedItemRouter.route('/').get(getScannedItems).post(createScannedItem);
scannedItemRouter.get('/:id', getScannedItem);

// ── Task routes (/tasks) ──────────────────────────────────────────────────────
const taskRouter = Router();
taskRouter.use(protect);
taskRouter.get('/', getTasks);
taskRouter.put('/:taskId', updateTask);

// ── Pick routes (/pick) ───────────────────────────────────────────────────────
const pickRouter = Router();
pickRouter.post('/report-issue', protect, reportIssue);

// ─── Mount all sub-routers ────────────────────────────────────────────────────
router.use('/auth', authRouter);
router.use('/orders', orderRouter);
router.use('/items', itemRouter);
router.use('/bags', bagRouter);
router.use('/racks', rackRouter);
router.use('/photos', photoRouter);
router.use('/users', userRouter);
router.use('/dashboard', dashboardRouter);
router.use('/admin', adminRouter);
router.use('/devices', deviceRouter);
router.use('/scanned-items', scannedItemRouter);
router.use('/tasks', taskRouter);
router.use('/pick', pickRouter);

export default router;
