import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.SUPABASE_URL?.trim();
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

if (!supabaseUrl || !serviceRoleKey) {
  console.warn('Supabase is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
}

export const supabase = supabaseUrl && serviceRoleKey
  ? createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } })
  : null;

export const databasePath = 'supabase';

function db() {
  if (!supabase) throw new Error('Database is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
  return supabase;
}

export interface TestUserInput { email: string; role: 'candidate' | 'employer'; }
export interface TestJobInput {
  title: string; company: string; location?: string; workMode?: 'On-site' | 'Hybrid' | 'Remote';
  experienceMin?: number; experienceMax?: number; salaryMinLPA?: number; salaryMaxLPA?: number;
  roleCategory?: string; description?: string; skills?: string[]; createdByEmail?: string;
}
export interface TestDocumentInput {
  userEmail: string; documentType: string; fileName: string; storedName: string; mimeType: string; fileSizeBytes: number;
  storagePath?: string;
}

const normalizeEmail = (email: string) => email.trim().toLowerCase();

const findUser = async (email: string, role: TestUserInput['role']) => {
  const { data, error } = await db().from('test_users').select('id,email,role,created_at').eq('email', normalizeEmail(email)).eq('role', role).maybeSingle();
  if (error) throw error;
  return data ? { id: data.id, email: data.email, role: data.role, createdAt: data.created_at } : undefined;
};

const isTrialExpired = (createdAt: string, trialDays = 14) => {
  const startedAt = new Date(createdAt).getTime();
  return Number.isNaN(startedAt) || Date.now() > startedAt + trialDays * 86400000;
};

export async function getEmployerPostingAllowance(email: string) {
  const user = await findUser(email, 'employer');
  if (!user) return { allowed: false, reason: 'registration_required' as const, used: 0, max: 3 };
  const { count, error } = await db().from('test_jobs').select('id', { count: 'exact', head: true }).eq('created_by_email', user.email);
  if (error) throw error;
  const used = Number(count || 0);
  if (isTrialExpired(user.createdAt)) return { allowed: false, reason: 'trial_expired' as const, used, max: 3 };
  return { allowed: used < 3, reason: used >= 3 ? 'limit_reached' as const : null, used, max: 3 };
}

export async function createTestApplication(candidateEmail: string, jobId: string, coverNote = '') {
  const email = normalizeEmail(candidateEmail);
  const user = await findUser(email, 'candidate');
  if (!user || !user.emailVerified) return { allowed: false, reason: 'registration_required' as const, usedToday: 0, max: 5 };

  const existing = await db().from('test_applications').select('id').eq('candidate_email', email).eq('job_id', jobId).maybeSingle();
  if (existing.error) throw existing.error;
  if (existing.data) return { allowed: false, reason: 'already_applied' as const, usedToday: 0, max: 5 };

  const start = new Date(); start.setHours(0, 0, 0, 0);
  const { count, error: countError } = await db().from('test_applications').select('id', { count: 'exact', head: true }).eq('candidate_email', email).gte('applied_at', start.toISOString());
  if (countError) throw countError;
  const usedToday = Number(count || 0);
  if (usedToday >= 5) return { allowed: false, reason: 'limit_reached' as const, usedToday, max: 5 };

  const { data, error } = await db().from('test_applications').insert({ candidate_email: email, job_id: jobId, cover_note: coverNote.trim() }).select('id').single();
  if (error) throw error;
  return { allowed: true, id: Number(data.id), usedToday: usedToday + 1, max: 5 };
}

export async function recordTestResumeView(employerEmail: string, candidateId: string) {
  const email = normalizeEmail(employerEmail);
  const user = await findUser(email, 'employer');
  if (!user || !user.emailVerified) return { allowed: false, reason: 'registration_required' as const, used: 0, max: 12, isNew: false };
  const existing = await db().from('test_resume_views').select('id').eq('employer_email', email).eq('candidate_id', candidateId).maybeSingle();
  if (existing.error) throw existing.error;
  const { count, error: countError } = await db().from('test_resume_views').select('id', { count: 'exact', head: true }).eq('employer_email', email);
  if (countError) throw countError;
  const used = Number(count || 0);
  if (existing.data) return { allowed: true, used, max: 12, isNew: false };
  if (isTrialExpired(user.createdAt)) return { allowed: false, reason: 'trial_expired' as const, used, max: 12, isNew: false };
  if (used >= 12) return { allowed: false, reason: 'limit_reached' as const, used, max: 12, isNew: false };
  const { error } = await db().from('test_resume_views').insert({ employer_email: email, candidate_id: candidateId });
  if (error) throw error;
  return { allowed: true, used: used + 1, max: 12, isNew: true };
}

export async function insertTestUser({ email, role }: TestUserInput) {
  const normalized = normalizeEmail(email);
  const { data, error } = await db().from('test_users').upsert({ email: normalized, role }, { onConflict: 'email' }).select('id,email,role,email_verified,created_at').single();
  if (error) throw error;
  return { id: Number(data.id), email: data.email, role: data.role, emailVerified: data.email_verified, createdAt: data.created_at };
}

export async function listTestUsers() {
  const { data, error } = await db().from('test_users').select('id,email,role,email_verified,created_at').order('id', { ascending: false });
  if (error) throw error;
  return (data || []).map(row => ({ id: Number(row.id), email: row.email, role: row.role, emailVerified: row.email_verified, createdAt: row.created_at }));
}

export async function createEmailVerification(email: string, role: TestUserInput['role'], tokenHash: string, expiresAt: string) {
  const normalized = normalizeEmail(email);
  await insertTestUser({ email: normalized, role });
  const { error } = await db().from('test_email_verifications').insert({ email: normalized, role, token_hash: tokenHash, expires_at: expiresAt });
  if (error) throw error;
}

export async function consumeEmailVerification(tokenHash: string) {
  const { data: verification, error } = await db().from('test_email_verifications').select('id,email,role,expires_at,used_at').eq('token_hash', tokenHash).maybeSingle();
  if (error) throw error;
  if (!verification || verification.used_at || new Date(verification.expires_at).getTime() < Date.now()) return null;
  const { error: updateError } = await db().from('test_email_verifications').update({ used_at: new Date().toISOString() }).eq('id', verification.id);
  if (updateError) throw updateError;
  const { error: userError } = await db().from('test_users').update({ email_verified: true }).eq('email', verification.email);
  if (userError) throw userError;
  const { data, error: fetchError } = await db().from('test_users').select('id,email,role,email_verified,created_at').eq('email', verification.email).single();
  if (fetchError) throw fetchError;
  return { id: Number(data.id), email: data.email, role: data.role, emailVerified: data.email_verified, createdAt: data.created_at };
}

export async function insertTestJob(input: TestJobInput) {
  const values = {
    title: input.title.trim(), company: input.company.trim(), location: input.location?.trim() || 'New Delhi, India',
    work_mode: input.workMode || 'On-site', experience_min: Number(input.experienceMin ?? 0), experience_max: Number(input.experienceMax ?? input.experienceMin ?? 0),
    salary_min_lpa: Number(input.salaryMinLPA ?? 0), salary_max_lpa: Number(input.salaryMaxLPA ?? input.salaryMinLPA ?? 0),
    role_category: input.roleCategory?.trim() || 'General', description: input.description?.trim() || 'Job description provided by the employer.',
    skills_json: JSON.stringify(input.skills || []), status: 'active', is_verified: false, created_by_email: input.createdByEmail?.trim().toLowerCase() || null,
  };
  const { data, error } = await db().from('test_jobs').upsert(values, { onConflict: 'title,company' }).select('*').single();
  if (error) throw error;
  return data;
}

export async function listTestJobs() {
  const { data, error } = await db().from('test_jobs').select('*').order('id', { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function insertTestDocument(input: TestDocumentInput) {
  const { data, error } = await db().from('test_documents').insert({ user_email: normalizeEmail(input.userEmail), document_type: input.documentType, file_name: input.fileName, stored_name: input.storedName, storage_path: input.storagePath || input.storedName, mime_type: input.mimeType, file_size_bytes: input.fileSizeBytes }).select('id,user_email,document_type,file_name,mime_type,file_size_bytes,created_at').single();
  if (error) throw error;
  return { id: Number(data.id), userEmail: data.user_email, documentType: data.document_type, fileName: data.file_name, mimeType: data.mime_type, fileSizeBytes: data.file_size_bytes, createdAt: data.created_at };
}

export async function listTestDocuments() {
  const { data, error } = await db().from('test_documents').select('id,user_email,document_type,file_name,mime_type,file_size_bytes,created_at').order('id', { ascending: false });
  if (error) throw error;
  return (data || []).map(row => ({ id: Number(row.id), userEmail: row.user_email, documentType: row.document_type, fileName: row.file_name, mimeType: row.mime_type, fileSizeBytes: row.file_size_bytes, createdAt: row.created_at }));
}

export async function upsertTestBanner(banner: { id: string; isActive?: boolean; [key: string]: unknown }) {
  const { error } = await db().from('test_banners').upsert({ id: banner.id, data_json: banner, is_active: banner.isActive !== false, updated_at: new Date().toISOString() });
  if (error) throw error;
  return banner;
}
export async function deleteTestBanner(id: string) { const { error } = await db().from('test_banners').delete().eq('id', id); if (error) throw error; }
export async function listTestBanners(activeOnly = false) {
  let query = db().from('test_banners').select('data_json,updated_at').order('updated_at', { ascending: false });
  if (activeOnly) query = query.eq('is_active', true);
  const { data, error } = await query;
  if (error) throw error;
  return (data || []).map(row => row.data_json);
}

export const toFrontendJob = (row: any) => ({
  id: `db-job-${row.id}`, title: row.title, company: row.company,
  companyLogo: 'https://images.unsplash.com/photo-1521737711867-e3b97375f902?w=120&auto=format&fit=crop&q=80',
  companyAbout: `${row.company} registered employer profile.`, location: row.location, workMode: row.work_mode,
  experienceMin: row.experience_min, experienceMax: row.experience_max, salaryMinLPA: row.salary_min_lpa, salaryMaxLPA: row.salary_max_lpa,
  jobType: 'Full-Time', roleCategory: row.role_category, isVerified: Boolean(row.is_verified), isActivelyHiring: row.status === 'active',
  postedDaysAgo: 0, postedHoursAgo: 0, description: row.description, responsibilities: ['Responsibilities provided by the registered employer.'],
  skills: JSON.parse(row.skills_json || '[]'), viewsCount: 0, validityDaysLeft: 14, totalValidityDays: 14, applicationsCount: 0, maxApplicationsTarget: 12,
  planType: 'self-service', status: row.status,
});
