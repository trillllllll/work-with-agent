import { Router, type Request, type Response, type NextFunction } from 'express';
import { getActor, assertOwner } from '../application/security.js';
import { generatePractice, startPractice, savePracticeDraft, submitPracticeAttempt, retryPracticeItem, archivePracticeQuestion, practiceEvent, updatePracticeSession, regradePractice, updatePracticeJob, updatePracticeReview, saveLearningResume } from '../application/learning-practice/service.js';
import { practiceOverview, searchLearning, readPracticeSession, readPracticeItem, readPracticeJob, practiceHistory, practiceGrades, practiceReviews, practiceReviewEvents, learningActivityPage } from '../application/learning-practice/read.js';
import { latestGuidedUnit, readGuidedUnit, startGuidedUnit, stepGuidedUnit } from '../application/learning-practice/guided.js';
import { guidedPlan } from '../application/learning-practice/guided-plan.js';
import { adjustGuidedReview, recordGuidedReferenceExposure, guidedReviews, guidedSettlement, registerGuidedArtifact } from '../application/learning-practice/guided-evidence.js';
export function createLearningPracticeRouter() {
  const router = Router();
  router.use((req, _res, next) => {
    try {
      assertOwner(getActor(req));
      next();
    }
    catch (error) {
      next(error);
    }
  });
  const run = (handler: (req: Request) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.json({ data: await handler(req), error: null });
    }
    catch (error) {
      next(error);
    }
  };
  router.post('/guided/exposures', run(req => recordGuidedReferenceExposure(req.body,getActor(req))));
  router.get('/guided/plan', run(req => guidedPlan(String(req.query.mapId??''),req.query.preferNew==='true',typeof req.query.timeZone==='string'?req.query.timeZone:undefined)));
  router.get('/guided/units/:id/settlement',run(req=>guidedSettlement(String(req.params.id),getActor(req))));
  router.get('/guided/reviews',run(req=>guidedReviews(req.query,getActor(req))));
  router.post('/guided/reviews/:nodeId',run(req=>adjustGuidedReview(String(req.params.nodeId),req.body,getActor(req))));
  router.post('/guided/units/:id/artifacts',run(req=>registerGuidedArtifact(String(req.params.id),req.body,getActor(req))));
  router.get('/guided',run(req=>latestGuidedUnit(String(req.query.mapId??''),getActor(req))));
  router.get('/guided/:sessionId',run(req=>readGuidedUnit(String(req.params.sessionId),getActor(req))));
  router.post('/guided/start',run(req=>startGuidedUnit(req.body,getActor(req))));
  router.post('/guided/:sessionId/step',run(req=>stepGuidedUnit(String(req.params.sessionId),req.body,getActor(req))));
  router.get('/overview', run(req => practiceOverview(getActor(req))));
  router.get('/search', run(req => searchLearning(req.query, getActor(req))));
  router.get('/activity', run(req => learningActivityPage(req.query, getActor(req))));
  router.get('/practice/sessions/:id', run(req => readPracticeSession(String(req.params.id), getActor(req))));
  router.get('/practice/items/:id', run(req => readPracticeItem(String(req.params.id), getActor(req))));
  router.get('/practice/attempts/:id/grades', run(req => practiceGrades(String(req.params.id), req.query, getActor(req))));
  router.get('/practice/history', run(req => practiceHistory(req.query, getActor(req))));
  router.get('/reviews', run(req => practiceReviews(req.query, getActor(req))));
  router.get('/reviews/:id/events', run(req => practiceReviewEvents(String(req.params.id), req.query, getActor(req))));
  router.get('/jobs/:id', run(req => readPracticeJob(String(req.params.id), getActor(req))));
  router.post('/practice/generate', run(req => generatePractice(req.body, getActor(req))));
  router.post('/practice/start', run(req => startPractice(req.body, getActor(req))));
  router.post('/practice/items/:id/draft', run(req => savePracticeDraft(String(req.params.id), req.body, getActor(req))));
  router.post('/practice/items/:id/submit', run(req => submitPracticeAttempt(String(req.params.id), req.body, getActor(req))));
  router.post('/practice/items/:id/retry', run(req => retryPracticeItem(String(req.params.id), req.body, getActor(req))));
  router.post('/practice/items/:id/archive', run(req => archivePracticeQuestion(String(req.params.id), req.body, getActor(req))));
  router.post('/practice/items/:id/events', run(req => practiceEvent(String(req.params.id), req.body, getActor(req))));
  router.post('/practice/sessions/:id/update', run(req => updatePracticeSession(String(req.params.id), req.body, getActor(req))));
  router.post('/practice/attempts/:id/regrade', run(req => regradePractice(String(req.params.id), req.body, getActor(req))));
  router.post('/reviews/update', run(req => updatePracticeReview(req.body, getActor(req))));
  router.post('/jobs/:id/retry', run(req => updatePracticeJob(String(req.params.id), 'retry', req.body, getActor(req))));
  router.post('/jobs/:id/cancel', run(req => updatePracticeJob(String(req.params.id), 'cancel', req.body, getActor(req))));
  router.post('/resume', run(req => saveLearningResume(req.body, getActor(req))));
  return router;
}
