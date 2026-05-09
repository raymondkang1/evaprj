// ═══════════════════════════════════════════════════════════════════════════
// EVA API Layer — src/api.js
// ─────────────────────────────────────────────────────────────────────────
// Current backend: localStorage (browser-only, no server)
// Swap-ready for: AWS (DynamoDB + S3 + Cognito + Lambda + API Gateway)
//
// HOW TO MIGRATE TO AWS:
// 1. Set BACKEND = 'aws'
// 2. Fill in AWS_CONFIG
// 3. Deploy the Lambda functions (see /infrastructure/ folder)
// 4. The React app does NOT need to change — only this file.
// ═══════════════════════════════════════════════════════════════════════════

export const BACKEND = 'local'; // 'local' | 'aws'

// ── AWS Configuration ─────────────────────────────────────────────────────
// Fill these in when you deploy the backend. Everything else is automatic.
export const AWS_CONFIG = {
  region: 'us-east-1',
  api: 'https://YOUR-API-ID.execute-api.us-east-1.amazonaws.com/prod',
  cognito: {
    userPoolId: 'us-east-1_XXXXXXXXX',
    clientId: 'your-cognito-app-client-id',
    domain: 'your-app.auth.us-east-1.amazoncognito.com',
  },
  s3: {
    bucket: 'eva-project-media',
    region: 'us-east-1',
    prefix: 'photos/',
  },
};

// ── Local Storage Keys ────────────────────────────────────────────────────
const KEYS = {
  projects: 'eva_projects_v4',
  intelligence: 'eva_intelligence_v2',
  auth: 'eva_auth_token',
  settings: 'eva_user_settings',
};

// ── Auth Module ────────────────────────────────────────────────────────────
// Local: token stored in localStorage
// AWS:   Cognito user pool with JWT / refresh tokens
export const Auth = {
  // Returns current user or null
  currentUser: async () => {
    if (BACKEND === 'aws') {
      const token = localStorage.getItem(KEYS.auth);
      if (!token) return null;
      try {
        const r = await fetch(`${AWS_CONFIG.api}/auth/me`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        return r.ok ? r.json() : null;
      } catch {
        return null;
      }
    }
    // Local: return a simulated user so the app works without login
    return {
      id: 'local-user',
      name: 'Local User',
      email: '',
      org: '',
      role: 'PM',
    };
  },

  // Sign in with email + password
  // AWS: POST /auth/signin → Cognito InitiateAuth
  signIn: async (email, password) => {
    if (BACKEND === 'aws') {
      const r = await fetch(`${AWS_CONFIG.api}/auth/signin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      if (!r.ok) throw new Error('Invalid credentials');
      const { token, user } = await r.json();
      localStorage.setItem(KEYS.auth, token);
      return user;
    }
    return {
      id: 'local-user',
      name: email.split('@')[0],
      email,
      org: '',
      role: 'PM',
    };
  },

  // Sign up
  // AWS: POST /auth/signup → Cognito SignUp + AdminConfirmSignUp
  signUp: async (email, password, name, org) => {
    if (BACKEND === 'aws') {
      const r = await fetch(`${AWS_CONFIG.api}/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, name, org }),
      });
      if (!r.ok) throw new Error('Sign up failed');
      return r.json();
    }
    return { id: 'local-user', name, email, org, role: 'PM' };
  },

  // Sign out
  signOut: async () => {
    localStorage.removeItem(KEYS.auth);
    if (BACKEND === 'aws') {
      await fetch(`${AWS_CONFIG.api}/auth/signout`, { method: 'POST' }).catch(
        () => {}
      );
    }
  },

  // Get auth header for API calls
  getHeader: () => {
    const token = localStorage.getItem(KEYS.auth);
    return token ? { Authorization: `Bearer ${token}` } : {};
  },
};

// ── Projects API ──────────────────────────────────────────────────────────
// Local:  localStorage (instant, offline)
// AWS:    DynamoDB table "eva-projects" via Lambda
//         Schema: { PK: userId, SK: projectId, ...project, updatedAt, createdAt }
export const Projects = {
  list: async () => {
    if (BACKEND === 'aws') {
      const r = await fetch(`${AWS_CONFIG.api}/projects`, {
        headers: Auth.getHeader(),
      });
      return r.json();
    }
    try {
      return JSON.parse(localStorage.getItem(KEYS.projects) || '[]');
    } catch {
      return [];
    }
  },

  get: async (id) => {
    if (BACKEND === 'aws') {
      const r = await fetch(`${AWS_CONFIG.api}/projects/${id}`, {
        headers: Auth.getHeader(),
      });
      return r.json();
    }
    const all = await Projects.list();
    return all.find((p) => p.id === id) || null;
  },

  save: async (project) => {
    const updated = { ...project, _updatedAt: new Date().toISOString() };
    if (BACKEND === 'aws') {
      const r = await fetch(`${AWS_CONFIG.api}/projects/${project.id}`, {
        method: 'PUT',
        headers: { ...Auth.getHeader(), 'Content-Type': 'application/json' },
        body: JSON.stringify(updated),
      });
      return r.json();
    }
    // Local: update in array and persist
    const all = await Projects.list();
    const exists = all.findIndex((p) => p.id === project.id);
    const next =
      exists >= 0
        ? all.map((p) => (p.id === project.id ? _stripBlobUrls(updated) : p))
        : [_stripBlobUrls(updated), ...all];
    _localSave(next);
    return updated;
  },

  create: async (project) => {
    const created = {
      ...project,
      _createdAt: new Date().toISOString(),
      _updatedAt: new Date().toISOString(),
    };
    if (BACKEND === 'aws') {
      const r = await fetch(`${AWS_CONFIG.api}/projects`, {
        method: 'POST',
        headers: { ...Auth.getHeader(), 'Content-Type': 'application/json' },
        body: JSON.stringify(created),
      });
      return r.json();
    }
    const all = await Projects.list();
    const next = [_stripBlobUrls(created), ...all];
    _localSave(next);
    return created;
  },

  delete: async (id) => {
    if (BACKEND === 'aws') {
      await fetch(`${AWS_CONFIG.api}/projects/${id}`, {
        method: 'DELETE',
        headers: Auth.getHeader(),
      });
      return;
    }
    const all = await Projects.list();
    _localSave(all.filter((p) => p.id !== id));
  },
};

// ── Photos / Media API ────────────────────────────────────────────────────
// Local:  base64 in localStorage (size-limited)
// AWS:    S3 pre-signed upload URL via Lambda
//         Files stored at: s3://eva-project-media/photos/{projectId}/{activityId}/{photoId}.jpg
//         DynamoDB record stores S3 key, not the raw data
export const Media = {
  // Upload a photo file
  // Returns: { url, key } — the key is stored in the activity record
  upload: async (file, projectId, activityId, photoId) => {
    if (BACKEND === 'aws') {
      // Step 1: Get pre-signed upload URL from Lambda
      const r = await fetch(`${AWS_CONFIG.api}/media/upload-url`, {
        method: 'POST',
        headers: { ...Auth.getHeader(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          activityId,
          photoId,
          fileName: file.name,
          contentType: file.type,
        }),
      });
      const { uploadUrl, key, viewUrl } = await r.json();
      // Step 2: Upload directly to S3
      await fetch(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': file.type },
        body: file,
      });
      return { url: viewUrl, key };
    }
    // Local: object URL (session-only) — no persistent storage for blobs
    return { url: URL.createObjectURL(file), key: null };
  },

  // Get a time-limited view URL for a stored photo
  getUrl: async (key) => {
    if (BACKEND === 'aws' && key) {
      const r = await fetch(
        `${AWS_CONFIG.api}/media/view-url?key=${encodeURIComponent(key)}`,
        {
          headers: Auth.getHeader(),
        }
      );
      const { url } = await r.json();
      return url;
    }
    return null;
  },
};

// ── EVM Observations / Analytics API ──────────────────────────────────────
// Local:  localStorage (eva_intelligence_v2)
// AWS:    DynamoDB table "eva-observations" — 90-day time series per project
//         Great for: CloudWatch dashboards, QuickSight analytics, trend reports
export const Analytics = {
  saveObservation: async (projectId, entry) => {
    if (BACKEND === 'aws') {
      await fetch(`${AWS_CONFIG.api}/analytics/observations`, {
        method: 'POST',
        headers: { ...Auth.getHeader(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, ...entry }),
      });
      return;
    }
    // Local: handled by EVA.js recordObservation()
  },

  getHistory: async (projectId, days = 90) => {
    if (BACKEND === 'aws') {
      const r = await fetch(
        `${AWS_CONFIG.api}/analytics/history/${projectId}?days=${days}`,
        {
          headers: Auth.getHeader(),
        }
      );
      return r.json();
    }
    try {
      const store = JSON.parse(localStorage.getItem(KEYS.intelligence) || '{}');
      return store[projectId]?.obs || [];
    } catch {
      return [];
    }
  },
};

// ── Helpers ───────────────────────────────────────────────────────────────
function _stripBlobUrls(project) {
  return {
    ...project,
    activities: (project.activities || []).map((a) => ({
      ...a,
      photos: (a.photos || []).map((ph) => ({
        ...ph,
        previewUrl: ph.previewUrl?.startsWith('blob:')
          ? ''
          : ph.previewUrl || '',
      })),
    })),
  };
}

function _localSave(projects) {
  try {
    localStorage.setItem(KEYS.projects, JSON.stringify(projects));
  } catch (e) {
    console.warn('EVA: localStorage save failed —', e.message);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// AWS INFRASTRUCTURE GUIDE
// ─────────────────────────────────────────────────────────────────────────
//
// SERVICES NEEDED:
//   Cognito User Pool    → authentication, JWT tokens
//   API Gateway HTTP     → REST API with Cognito authorizer
//   Lambda (Node 20)     → business logic (6 functions)
//   DynamoDB             → project data (2 tables)
//   S3                   → photo/document storage
//   CloudFront           → CDN for app + S3 media
//   Amplify Hosting      → CI/CD for the React app
//
// DYNAMODB TABLES:
//
//   eva-projects
//   ├── PK: userId (string)
//   ├── SK: projectId (string)
//   ├── name, code, company, ...
//   ├── activities: [...] (DynamoDB List — or separate table for large schedules)
//   ├── createdAt: ISO string
//   └── updatedAt: ISO string
//
//   eva-observations (EVM history)
//   ├── PK: projectId
//   ├── SK: date (YYYY-MM-DD)
//   ├── health, SPI, CPI, timePct, actualPct, AC, BAC
//   └── TTL: 90 days (auto-delete old observations)
//
// S3 STRUCTURE:
//   eva-project-media/
//   └── photos/{projectId}/{activityId}/{photoId}.{ext}
//
// LAMBDA FUNCTIONS:
//   eva-auth          → POST /auth/signin, /auth/signup, /auth/signout, GET /auth/me
//   eva-projects      → CRUD /projects, /projects/{id}
//   eva-activities    → CRUD /projects/{id}/activities (for large schedules)
//   eva-media         → POST /media/upload-url, GET /media/view-url
//   eva-analytics     → POST /analytics/observations, GET /analytics/history/{id}
//   eva-reports       → GET /reports/{projectId}/daily, /reports/{projectId}/evm
//
// ESTIMATED MONTHLY COST (100 active users):
//   Cognito:    $0 (free tier: 50K users)
//   API Gateway: ~$3.50 (3.5M calls)
//   Lambda:     ~$0 (free tier covers 100 users easily)
//   DynamoDB:   ~$1.25 (on-demand pricing)
//   S3:         ~$2.30 (photos, 10GB estimate)
//   CloudFront: ~$1.00
//   Total:      ~$8–15/month for 100 active users
//
// DEPLOYMENT:
//   cd infrastructure/
//   npm install -g aws-cdk
//   cdk deploy EVA-Stack
//   (CDK stack to be built in next phase)
//
// ═══════════════════════════════════════════════════════════════════════════
