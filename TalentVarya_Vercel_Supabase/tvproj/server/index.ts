import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  consumeEmailVerification, createEmailVerification, deleteTestBanner, createTestApplication, getEmployerPostingAllowance,
  insertTestDocument, insertTestJob, insertTestUser, listTestDocuments, listTestBanners, listTestJobs, listTestUsers,
  recordTestResumeView, toFrontendJob, upsertTestBanner, supabase,
} from './database';
import { mirrorToGoogleSheet } from './sheetSync';

const app = express();
const port = Number(process.env.TV_API_PORT || 3001);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 }, fileFilter: (_req, file, cb) => cb(null, new Set(['.pdf','.doc','.docx','.jpg','.jpeg','.png']).has(file.originalname.slice(file.originalname.lastIndexOf('.')).toLowerCase())) });

app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));

const tokenSecret = () => process.env.TV_ADMIN_ACCESS_CODE || 'change-this-admin-secret';
const makeAdminToken = (email: string) => {
  const payload = Buffer.from(JSON.stringify({ email, exp: Date.now() + 8 * 60 * 60 * 1000 })).toString('base64url');
  const sig = createHash('sha256').update(`${payload}.${tokenSecret()}`).digest('base64url');
  return `${payload}.${sig}`;
};
const requireAdmin: express.RequestHandler = (req, res, next) => {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const [payload, sig] = token.split('.');
  try {
    const expected = createHash('sha256').update(`${payload}.${tokenSecret()}`).digest('base64url');
    if (!payload || !sig || sig !== expected) throw new Error('bad token');
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { email: string; exp: number };
    if (!data.email || data.exp < Date.now()) throw new Error('expired');
    next();
  } catch { res.status(401).json({ error: 'A valid Admin session is required.' }); }
};

app.get('/api/health', (_req, res) => res.json({ ok: true, mode: 'vercel', database: Boolean(supabase) }));

app.post('/api/test/email-verification/request', async (req, res, next) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const role = req.body?.role === 'employer' ? 'employer' : 'candidate';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
    const token = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    await createEmailVerification(email, role, tokenHash, expiresAt);
    await mirrorToGoogleSheet('Email_Verification', { verification_id: randomUUID(), email, role, status: 'Pending', expires_at: expiresAt, created_at: new Date().toISOString() });
    const activationUrl = `${process.env.PUBLIC_APP_URL || ''}/?activation=${encodeURIComponent(token)}`;
    res.status(201).json({ message: 'Activation link created.', expiresAt, activationUrl, devActivationToken: process.env.NODE_ENV === 'production' ? undefined : token });
  } catch (e) { next(e); }
});

app.post('/api/test/email-verification/confirm', async (req, res, next) => {
  try { const token = String(req.body?.token || ''); if (!token) return res.status(400).json({ error: 'Activation token is required.' }); const user = await consumeEmailVerification(createHash('sha256').update(token).digest('hex')); if (!user) return res.status(400).json({ error: 'Activation link is invalid, expired or already used.' }); res.json({ user }); } catch (e) { next(e); }
});

app.get('/api/test/users', requireAdmin, async (_req, res, next) => { try { res.json({ users: await listTestUsers() }); } catch (e) { next(e); } });
app.post('/api/test/users', async (req, res, next) => { try { const email = String(req.body?.email || '').trim().toLowerCase(); const role = req.body?.role === 'employer' ? 'employer' : 'candidate'; if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid temporary email address.' }); const user = await insertTestUser({ email, role }); const sheetSync = await mirrorToGoogleSheet('Users', { user_id: `user-${user.id}`, email: user.email, role: user.role, status: 'Active', registration_date: user.createdAt, email_verified: user.emailVerified ? 'Yes' : 'No' }); res.status(201).json({ user, sheetSync }); } catch (e) { next(e); } });

app.post('/api/test/admin/login', (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase(); const accessCode = String(req.body?.accessCode || '');
  const allowedEmails = String(process.env.TV_ADMIN_EMAILS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  if (!process.env.TV_ADMIN_ACCESS_CODE || !allowedEmails.length) return res.status(503).json({ error: 'Admin login is not configured.' });
  if (!allowedEmails.includes(email) || accessCode !== process.env.TV_ADMIN_ACCESS_CODE) return res.status(401).json({ error: 'Admin email or access code is incorrect.' });
  res.json({ admin: { email, role: 'admin' }, token: makeAdminToken(email), expiresInSeconds: 28800 });
});

app.get('/api/test/admin/overview', requireAdmin, async (_req, res, next) => { try { res.json({ users: await listTestUsers(), jobs: (await listTestJobs()).map(toFrontendJob), documents: await listTestDocuments() }); } catch (e) { next(e); } });
app.get('/api/test/jobs', async (_req, res, next) => { try { res.json({ jobs: (await listTestJobs()).map(toFrontendJob) }); } catch (e) { next(e); } });
app.get('/api/test/banners', async (_req, res, next) => { try { res.json({ banners: await listTestBanners(true) }); } catch (e) { next(e); } });
app.post('/api/test/admin/banners', requireAdmin, async (req, res, next) => { try { const banner = req.body?.banner; if (!banner || typeof banner.id !== 'string' || !banner.id.trim()) return res.status(400).json({ error: 'A banner with a valid ID is required.' }); const savedBanner = await upsertTestBanner(banner); const sheetSync = await mirrorToGoogleSheet('Banners', { banner_id: banner.id, company_name: banner.companyName, title: banner.title, description: banner.description, cta_text: banner.ctaText, status: banner.isActive === false ? 'Paused' : 'Active', start_date: banner.startDate, expires_at: banner.expiresAt, updated_at: new Date().toISOString() }); res.json({ banner: savedBanner, sheetSync }); } catch (e) { next(e); } });
app.delete('/api/test/admin/banners/:id', requireAdmin, async (req, res, next) => { try { await deleteTestBanner(req.params.id); res.status(204).end(); } catch (e) { next(e); } });

app.post('/api/test/jobs', async (req, res, next) => { try {
  const title = String(req.body?.title || '').trim(), company = String(req.body?.company || '').trim(), createdByEmail = String(req.body?.createdByEmail || '').trim().toLowerCase();
  if (!title || !company || !createdByEmail) return res.status(400).json({ error: 'Job title, company and registered employer email are required.' });
  const allowance = await getEmployerPostingAllowance(createdByEmail); if (!allowance.allowed) { const message = allowance.reason === 'trial_expired' ? 'The 14-day employer free trial has ended. Select a paid plan to post another job.' : allowance.reason === 'registration_required' ? 'Register the employer account before posting a job.' : 'The employer has used all 3 free job posts. Select a paid plan to continue.'; return res.status(allowance.reason === 'registration_required' ? 403 : 402).json({ error: message, allowance }); }
  const row = await insertTestJob({ title, company, location: req.body?.location, workMode: req.body?.workMode, experienceMin: req.body?.experienceMin, experienceMax: req.body?.experienceMax, salaryMinLPA: req.body?.salaryMinLPA, salaryMaxLPA: req.body?.salaryMaxLPA, roleCategory: req.body?.roleCategory, description: req.body?.description, skills: Array.isArray(req.body?.skills) ? req.body.skills : [], createdByEmail });
  const job = toFrontendJob(row); const sheetSync = await mirrorToGoogleSheet('Jobs', { job_id: job.id, employer_email: createdByEmail, title: job.title, company: job.company, status: 'Active', created_at: new Date().toISOString() }); res.status(201).json({ job, sheetSync });
} catch (e) { next(e); } });

app.post('/api/test/applications', async (req, res, next) => { try { const candidateEmail = String(req.body?.candidateEmail || '').trim().toLowerCase(); const jobId = String(req.body?.jobId || '').trim(); const coverNote = String(req.body?.coverNote || ''); if (!candidateEmail || !jobId) return res.status(400).json({ error: 'Candidate email and job ID are required.' }); const result = await createTestApplication(candidateEmail, jobId, coverNote); if (!result.allowed) { const message = result.reason === 'already_applied' ? 'You have already applied for this job.' : result.reason === 'registration_required' ? 'Register and verify the candidate account before applying.' : 'Your 5 free applications for today are used. Payment is required for more applications today.'; return res.status(result.reason === 'registration_required' ? 403 : result.reason === 'already_applied' ? 409 : 402).json({ error: message, usage: result }); } const sheetSync = await mirrorToGoogleSheet('Applications', { application_id: `application-${result.id}`, candidate_email: candidateEmail, job_id: jobId, cover_note: coverNote, status: 'Applied', applied_at: new Date().toISOString() }); res.status(201).json({ application: result, sheetSync }); } catch (e) { next(e); } });

app.post('/api/test/resume-views', async (req, res, next) => { try { const employerEmail = String(req.body?.employerEmail || '').trim().toLowerCase(); const candidateId = String(req.body?.candidateId || '').trim(); if (!employerEmail || !candidateId) return res.status(400).json({ error: 'Employer email and candidate ID are required.' }); const result = await recordTestResumeView(employerEmail, candidateId); if (!result.allowed) { const message = result.reason === 'trial_expired' ? 'The 14-day employer free trial has ended. Select a paid plan to view more resumes.' : result.reason === 'registration_required' ? 'Register and verify the employer account before viewing resumes.' : 'All 12 free resume views are used. Select a paid plan to continue.'; return res.status(result.reason === 'registration_required' ? 403 : 402).json({ error: message, usage: result }); } const sheetSync = result.isNew ? await mirrorToGoogleSheet('Resume_Views', { view_id: `${employerEmail}-${candidateId}`, employer_email: employerEmail, candidate_id: candidateId, viewed_at: new Date().toISOString() }) : { synced: false, reason: 'existing_view' }; res.status(201).json({ resumeView: result, sheetSync }); } catch (e) { next(e); } });

app.get('/api/test/documents', requireAdmin, async (_req, res, next) => { try { res.json({ documents: await listTestDocuments() }); } catch (e) { next(e); } });
app.post('/api/test/documents', upload.single('document'), async (req, res, next) => { try {
  if (!supabase) throw new Error('Supabase is not configured.'); const userEmail = String(req.body?.userEmail || '').trim().toLowerCase(); const documentType = String(req.body?.documentType || 'other').trim().toLowerCase();
  if (!req.file || !userEmail) return res.status(400).json({ error: 'A valid document and user email are required.' });
  const safeName = req.file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_'); const storagePath = `${userEmail}/${Date.now()}-${randomUUID()}-${safeName}`;
  const { error: uploadError } = await supabase.storage.from('talentvarya-documents').upload(storagePath, req.file.buffer, { contentType: req.file.mimetype, upsert: false });
  if (uploadError) throw uploadError;
  const document = await insertTestDocument({ userEmail, documentType, fileName: req.file.originalname, storedName: storagePath, storagePath, mimeType: req.file.mimetype || 'application/octet-stream', fileSizeBytes: req.file.size });
  const sheetSync = await mirrorToGoogleSheet('Documents', { document_id: `document-${document.id}`, user_email: userEmail, document_type: documentType, file_name: req.file.originalname, mime_type: req.file.mimetype || 'application/octet-stream', file_size_bytes: req.file.size, status: 'Uploaded', uploaded_at: new Date().toISOString() });
  res.status(201).json({ document, sheetSync });
} catch (e) { next(e); } });

app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => { console.error(error); res.status(500).json({ error: error instanceof Error ? error.message : 'Internal server error.' }); });
app.use((_req, res) => res.status(404).json({ error: 'API route not found.' }));

export default app;
if (!process.env.VERCEL) app.listen(port, '127.0.0.1', () => console.log(`TalentVarya local API: http://127.0.0.1:${port}`));
