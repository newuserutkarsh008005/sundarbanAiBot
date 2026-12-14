/**
 * Read-only safety guard for running integration tests / migrations against Neon.
 *
 * Resolves the Neon branch behind DIRECT_URL and DATABASE_URL using the Neon API
 * (GET requests only) and refuses unless:
 *   - both URLs point to the same compute endpoint (same branch, same database);
 *   - that endpoint belongs to the expected branch (default "dev-ingestion-test");
 *   - the branch is NOT the project's default/primary branch and not named main/production.
 *
 * Explicit authorization for a default/protected branch (e.g. the owner accepts
 * testing on "production"): ALL THREE must be supplied for that one run, on the
 * command line — not stored in .env:
 *   NEON_EXPECTED_BRANCH=<name>            the verified branch must be exactly this
 *   NEON_EXPECTED_DATABASE=<db>            the database must be exactly this
 *   NEON_AUTHORIZE_PROTECTED_BRANCH=<name> must equal the verified branch name
 * Every other check (same endpoint for both URLs, direct URL, endpoint belongs
 * to the project, read_write, exact branch and database match) still applies.
 *
 * Never prints or returns connection strings, hosts, endpoint ids or the API key.
 * Returns only the branch name, default flag and database name.
 */

const NEON_API = 'https://console.neon.tech/api/v2';
const FORBIDDEN_NAMES = new Set(['main', 'master', 'production', 'prod']);

export class GuardError extends Error {}

function parseConnection(name, value) {
  if (!value) throw new GuardError(`${name} is not set in .env`);
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new GuardError(`${name} is not a valid URL`);
  }
  if (!/^postgres(ql)?:$/.test(url.protocol)) throw new GuardError(`${name} is not a postgresql:// URL`);
  const host = url.hostname.toLowerCase();
  if (!host.endsWith('.neon.tech')) throw new GuardError(`${name} does not point to a Neon host`);
  const firstLabel = host.split('.')[0];
  if (!firstLabel.startsWith('ep-')) throw new GuardError(`${name} host does not contain a Neon endpoint id`);
  return {
    endpointId: firstLabel.replace(/-pooler$/, ''),
    pooled: firstLabel.endsWith('-pooler'),
    database: decodeURIComponent(url.pathname.replace(/^\//, '')),
  };
}

async function neonGet(path, apiKey, fetchImpl) {
  let res;
  try {
    res = await fetchImpl(`${NEON_API}${path}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new GuardError(`Neon API request failed (${err?.name ?? 'network error'})`);
  }
  if (!res.ok) throw new GuardError(`Neon API returned HTTP ${res.status} for ${path.split('/').slice(0, 4).join('/')}/…`);
  return res.json();
}

/**
 * @returns {Promise<{ branchName: string, isDefault: boolean, database: string }>}
 */
export async function verifyNeonDevBranch({
  env = process.env,
  expectedBranch = env.NEON_EXPECTED_BRANCH || 'dev-ingestion-test',
  expectedDatabase = env.NEON_EXPECTED_DATABASE || undefined,
  authorizeProtectedBranch = env.NEON_AUTHORIZE_PROTECTED_BRANCH || undefined,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (env.NODE_ENV === 'production') throw new GuardError('Refusing to run with NODE_ENV=production');
  if (!env.NEON_API_KEY) throw new GuardError('NEON_API_KEY is not set in .env');
  if (!env.NEON_PROJECT_ID) throw new GuardError('NEON_PROJECT_ID is not set in .env');
  if (!/^[a-z0-9-]{1,64}$/i.test(env.NEON_PROJECT_ID)) throw new GuardError('NEON_PROJECT_ID has an unexpected format');

  const direct = parseConnection('DIRECT_URL', env.DIRECT_URL);
  const pooled = parseConnection('DATABASE_URL', env.DATABASE_URL);
  if (direct.endpointId !== pooled.endpointId) {
    throw new GuardError('DATABASE_URL and DIRECT_URL point to different Neon endpoints (different branches)');
  }
  if (direct.database !== pooled.database) throw new GuardError('DATABASE_URL and DIRECT_URL name different databases');
  if (direct.pooled) throw new GuardError('DIRECT_URL is a pooled (-pooler) URL; migrations need the direct URL');
  if (expectedDatabase !== undefined && direct.database !== expectedDatabase) {
    throw new GuardError(`Database is "${direct.database}", expected "${expectedDatabase}" — refusing`);
  }
  if (authorizeProtectedBranch !== undefined && (authorizeProtectedBranch !== expectedBranch || expectedDatabase === undefined)) {
    throw new GuardError('NEON_AUTHORIZE_PROTECTED_BRANCH requires NEON_EXPECTED_BRANCH with the same name and NEON_EXPECTED_DATABASE');
  }

  const project = encodeURIComponent(env.NEON_PROJECT_ID);
  const { endpoints = [] } = await neonGet(`/projects/${project}/endpoints`, env.NEON_API_KEY, fetchImpl);
  const endpoint = endpoints.find((candidate) => candidate.id === direct.endpointId);
  if (!endpoint) throw new GuardError('The endpoint in DIRECT_URL was not found in NEON_PROJECT_ID');
  if (endpoint.type && endpoint.type !== 'read_write') throw new GuardError(`Endpoint is ${endpoint.type}, not read_write`);

  const { branch } = await neonGet(`/projects/${project}/branches/${encodeURIComponent(endpoint.branch_id)}`, env.NEON_API_KEY, fetchImpl);
  if (!branch) throw new GuardError('Could not read the branch for this endpoint');

  const isDefault = Boolean(branch.default ?? branch.primary);
  const result = { branchName: branch.name, isDefault, database: direct.database };

  // A protected branch passes only when authorized BY NAME (and that name was
  // already required to equal NEON_EXPECTED_BRANCH above); the exact-name check
  // below then applies to every branch, protected or not.
  const protectedBranch = isDefault || FORBIDDEN_NAMES.has(String(branch.name).toLowerCase());
  const authorized = protectedBranch && authorizeProtectedBranch === branch.name;
  if (protectedBranch && !authorized) {
    const why = isDefault ? `belongs to the DEFAULT branch "${branch.name}"` : `branch is named "${branch.name}"`;
    throw Object.assign(new GuardError(`Endpoint ${why} — refusing`), { result });
  }
  if (branch.name !== expectedBranch) {
    throw Object.assign(new GuardError(`Branch is "${branch.name}", expected "${expectedBranch}" — refusing`), { result });
  }
  return { ...result, explicitlyAuthorized: authorized };
}

/** Masks anything that looks like a connection string or Neon host in text. */
export function redact(text) {
  return String(text)
    .replace(/postgres(?:ql)?:\/\/\S+/gi, 'postgresql://<redacted>')
    .replace(/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.neon\.tech(?::\d+)?/gi, '<redacted-host>');
}
