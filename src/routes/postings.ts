// Employer postings: POST /jobs lets a signed-in member publish a job straight onto the
// board (source "employer"). The document uses the same shape as scraped jobs so the feed,
// search, detail page and matching treat it identically.
import { badRequest } from '../error';
import { ok, readJson, requireUser, type Ctx, type RouteDef } from '../http';
import { categoryFromSlug } from '../categories';
import { fromLocation } from '../country';
import { nairobiToday, nowIso, uuidId } from '../util';
import { allocateJobSlug, jobDoc } from './jobs';

export const routes: RouteDef[] = [
  { method: 'POST', pattern: '/jobs', auth: 'protected', handler: createJob },
];

/** The employment types the picker offers (same vocabulary the card renders). */
const EMPLOYMENT_TYPES = new Set([
  'full_time',
  'part_time',
  'contract',
  'fixed_term',
  'temporary',
  'permanent',
  'internship',
  'traineeship',
  'volunteer',
  'consultancy',
  'freelance',
]);

function clean(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function listLines(value: unknown): string[] {
  const items = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/\r?\n/)
      : [];
  return items
    .map((item) => (typeof item === 'string' ? item.replace(/^[-•*\s]+/, '').trim() : ''))
    .filter(Boolean)
    .slice(0, 40)
    .map((item) => item.slice(0, 600));
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

async function createJob(ctx: Ctx): Promise<Response> {
  const user = requireUser(ctx);
  const body = await readJson(ctx.req);

  const title = clean(body.title, 200);
  const organization = clean(body.organization, 160);
  const description = clean(body.description, 20_000);
  if (title.length < 3) throw badRequest('Add a job title.');
  if (description.length < 20) throw badRequest('Add a description of the role (at least 20 characters).');

  const categorySlug = clean(body.category, 80);
  if (categorySlug && !categoryFromSlug(categorySlug)) {
    throw badRequest('Pick a category from the list.');
  }

  const employmentType = clean(body.employment_type, 40).toLowerCase().replace(/[\s-]+/g, '_');
  if (employmentType && !EMPLOYMENT_TYPES.has(employmentType)) {
    throw badRequest('Pick a valid employment type.');
  }

  const location = clean(body.location, 120);
  const deadlineRaw = clean(body.deadline, 10);
  let deadline: string | null = null;
  if (deadlineRaw) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(deadlineRaw)) throw badRequest('Closing date must look like 2027-01-31.');
    if (deadlineRaw < nairobiToday()) throw badRequest('The closing date is already in the past.');
    deadline = deadlineRaw;
  }

  const imageUrl = clean(body.organization_image_url, 500);
  const attachments = (Array.isArray(body.attachments) ? body.attachments : [])
    .slice(0, 10)
    .map((item: any) => ({
      name: clean(item?.name, 120) || 'Document',
      url: clean(item?.url, 500),
    }))
    .filter((item: { url: string }) => isHttpUrl(item.url));

  // The poster's name fills in the organisation when they left it blank? No — a job with no
  // employer reads badly; the account name is the honest fallback.
  const account = await ctx.state.db.users.findOne({ _id: user.id });
  const fallbackOrg = clean(account?.name, 160);

  const now = nowIso();
  const id = uuidId();
  const slug = await allocateJobSlug(ctx.state.db.jobs, title, id);
  const doc: Record<string, any> = {
    _id: id,
    external_id: `employer:${id}`,
    source: 'employer',
    source_name: 'Jobify',
    slug,
    title,
    organization: organization || fallbackOrg || 'Employer',
    location: location || null,
    country: location ? (fromLocation(location) ?? 'so') : 'so',
    description,
    requirements: listLines(body.requirements),
    qualifications: listLines(body.qualifications),
    category: categorySlug || null,
    employment_type: employmentType || null,
    salary: clean(body.salary, 120) || null,
    posted_date: nairobiToday(),
    deadline,
    deadline_checked_at: now,
    url: '',
    image_url: null,
    organization_image_url: imageUrl && isHttpUrl(imageUrl) ? imageUrl : null,
    attachments,
    created_by: user.id,
    created_at: now,
    updated_at: now,
  };

  await ctx.state.db.jobs.insertOne(doc);
  return ok(jobDoc(doc as any), undefined, 201);
}
