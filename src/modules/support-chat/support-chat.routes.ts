import { Router } from 'express';
import { authenticateAdmin } from '../../middleware/auth.middleware';
import { authenticatePicker, requireRider } from '../picker/picker.auth.middleware';
import * as controller from './support-chat.controller';

// ─── Legacy rider routes (workforce JWT only — never customer auth) ───────────
// Rider App production chat uses `/api/v1/picker/support/chat/*`. These paths
// remain for older clients but must resolve identity from `req.pickerId`.
const riderRouter = Router();

const riderAuthed = [authenticatePicker, requireRider] as const;

riderRouter.get('/conversation', ...riderAuthed, controller.riderGetConversation);
riderRouter.get('/conversation/messages', ...riderAuthed, controller.riderGetMessages);
riderRouter.post('/conversation/messages', ...riderAuthed, controller.riderSendMessage);
riderRouter.post('/conversation/read', ...riderAuthed, controller.riderMarkRead);

// ─── Admin routes (authenticated via admin JWT) ───────────────────────────────
const adminRouter = Router();

adminRouter.use(authenticateAdmin);

adminRouter.get('/conversations', controller.adminListConversations);
adminRouter.get('/conversations/:id/context', controller.adminGetConversationContext);
adminRouter.get('/conversations/:id', controller.adminGetConversation);
adminRouter.post('/conversations/:id/messages', controller.adminSendMessage);
adminRouter.post('/conversations/:id/read', controller.adminMarkRead);
adminRouter.patch('/conversations/:id/status', controller.adminUpdateStatus);

export { riderRouter, adminRouter };
export default riderRouter;
