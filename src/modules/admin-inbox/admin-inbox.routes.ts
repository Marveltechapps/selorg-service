import { Router } from 'express';
import * as ctrl from './admin-inbox.controller';

const router = Router();

router.get('/unread-count', ctrl.unread);
router.get('/preferences', ctrl.getPrefs);
router.put('/preferences', ctrl.putPrefs);
router.get('/catalog', ctrl.catalog);
router.patch('/read-all', ctrl.readAll);
router.get('/', ctrl.list);
router.get('/:id', ctrl.getOne);
router.patch('/:id/read', ctrl.markRead);
router.patch('/:id/unread', ctrl.markUnread);
router.delete('/:id', ctrl.remove);

export default router;
