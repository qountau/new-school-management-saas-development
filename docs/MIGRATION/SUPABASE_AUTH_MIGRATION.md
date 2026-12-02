# Supabase Auth Migration Guide

> **Historical document — superseded.** The current runtime is Neon PostgreSQL, self-managed Better Auth, Kysely/SQL and private Cloudflare R2. Do not follow Supabase, Drizzle push, or removed bootstrap instructions here. Use `README.md` and `docs/remediation/ENGINEERING_REMEDIATION_REPORT_NEON_BETTER_AUTH_R2_2026-12-02.md`.

> **Implementation status (2026-12-02):** The production adapter, SSR cookies, PKCE callback, email recovery, owner provisioning, and fail-closed provider selection are implemented. This document is retained as migration/rollback background. Live Supabase configuration, user migration, MFA policy, email delivery, and Preview verification are **not verified** and remain release blockers.

## Overview

This guide describes the migration from the sandbox authentication implementation to Supabase Auth for production use.

## Why Migrate?

The current authentication system (`src/lib/auth.ts`) is explicitly marked as a sandbox implementation with these limitations:

1. **Password Reset**: Reset tokens are exposed via preview cookies instead of email
2. **Login Throttling**: Race condition in concurrent attempt counting
3. **Session Management**: Custom signed cookies instead of secure HTTP-only cookies
4. **No MFA**: Multi-factor authentication not supported
5. **No Email Verification**: Accounts can be created without email verification

## Migration Steps

### Phase 1: Setup Supabase Auth (Week 1)

#### 1.1 Enable Supabase Auth

```bash
# In Supabase Dashboard:
# Authentication → Settings → Enable Email Auth
# - Enable "Confirm email"
# - Set "Secure password change" to ON
# - Set "Secure password reset" to ON
```

#### 1.2 Configure Email Templates

Customize email templates in Supabase Dashboard:
- Authentication → Email Templates
- Customize: Confirmation, Recovery, Magic Link

#### 1.3 Set Up Redirect URLs

```
Site URL: https://your-domain.com
Redirect URLs:
  - https://your-domain.com/auth/callback
  - https://your-domain.com/auth/reset-password
  - http://localhost:3000/auth/callback (development)
```

### Phase 2: Implement Supabase Client (Week 2)

#### 2.1 Install Supabase Client

```bash
npm install @supabase/supabase-js
```

#### 2.2 Create Auth Client

Create `src/lib/supabase-auth.ts`:

```typescript
import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: true,
  },
});

export type User = {
  id: string;
  email: string;
  created_at: string;
};
```

#### 2.3 Environment Variables

Add to `.env.local`:

```bash
NEXT_PUBLIC_SUPABASE_URL=https://your-project.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=your-anon-key
SUPABASE_SERVICE_ROLE_KEY=your-service-role-key
```

### Phase 3: Replace Auth Functions (Week 3)

#### 3.1 Sign Up

Replace `src/app/(auth)/actions.ts`:

```typescript
'use server';

import { supabase } from '@/lib/supabase-auth';

export async function signUp(email: string, password: string) {
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: {
      emailRedirectTo: `${process.env.APP_URL}/auth/callback`,
    },
  });

  if (error) throw error;
  return data;
}
```

#### 3.2 Sign In

```typescript
export async function signIn(email: string, password: string) {
  const { data, error } = await supabase.auth.signInWithPassword({
    email,
    password,
  });

  if (error) throw error;
  return data;
}
```

#### 3.3 Password Reset

```typescript
export async function resetPassword(email: string) {
  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: `${process.env.APP_URL}/auth/reset-password`,
  });

  if (error) throw error;
}

export async function updatePassword(newPassword: string) {
  const { error } = await supabase.auth.updateUser({
    password: newPassword,
  });

  if (error) throw error;
}
```

#### 3.4 Sign Out

```typescript
export async function signOut() {
  const { error } = await supabase.auth.signOut();
  if (error) throw error;
}
```

### Phase 4: Update Middleware (Week 4)

#### 4.1 Create Auth Middleware

Create `src/middleware.ts`:

```typescript
import { createMiddlewareClient } from '@supabase/auth-helpers-nextjs';
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

export async function middleware(req: NextRequest) {
  const res = NextResponse.next();
  const supabase = createMiddlewareClient({ req, res });
  
  const { data: { session } } = await supabase.auth.getSession();

  // Protect routes
  if (req.nextUrl.pathname.startsWith('/dashboard') && !session) {
    return NextResponse.redirect(new URL('/auth/login', req.url));
  }

  return res;
}

export const config = {
  matcher: ['/dashboard/:path*', '/settings/:path*'],
};
```

### Phase 5: Implement MFA (Week 5)

#### 5.1 Enable MFA in Supabase

```bash
# Supabase Dashboard → Authentication → Settings
# Enable "Multi-factor authentication"
```

#### 5.2 Enroll User in MFA

```typescript
export async function enrollMFA() {
  const { data, error } = await supabase.auth.mfa.enroll({
    factorType: 'totp',
  });

  if (error) throw error;
  return data; // Contains QR code and secret
}
```

#### 5.3 Verify MFA

```typescript
export async function verifyMFA(code: string) {
  const { data, error } = await supabase.auth.mfa.verify({
    factorId: 'factor-id',
    code,
  });

  if (error) throw error;
  return data;
}
```

### Phase 6: Migration Script (Week 6)

#### 6.1 Create Migration Script

Create `scripts/migrate-auth.ts`:

```typescript
import { supabaseAdmin } from '@/lib/supabase-admin';
import { pool } from '@/db';

async function migrateUsers() {
  // Fetch all users from old system
  const users = await pool.query('SELECT id, email, password_hash FROM profiles');

  for (const user of users.rows) {
    // Create user in Supabase Auth
    const { data, error } = await supabaseAdmin.auth.admin.createUser({
      email: user.email,
      password: generateTemporaryPassword(), // User will reset
      email_confirm: true,
      user_metadata: {
        migrated_from: 'sandbox',
        original_id: user.id,
      },
    });

    if (error) {
      console.error(`Failed to migrate ${user.email}:`, error);
      continue;
    }

    // Update profile to reference new auth user
    await pool.query(
      'UPDATE profiles SET auth_user_id = $1 WHERE id = $2',
      [data.user.id, user.id]
    );

    // Send password reset email
    await supabaseAdmin.auth.resetPasswordForEmail(user.email);
  }
}

migrateUsers().catch(console.error);
```

#### 6.2 Run Migration

```bash
# In maintenance mode
npm run migrate:auth

# Verify migration
npm run verify:auth
```

### Phase 7: Testing & Rollout (Week 7-8)

#### 7.1 Test Checklist

- [ ] New user registration works
- [ ] Email verification sent and works
- [ ] Login works with new credentials
- [ ] Password reset flow works
- [ ] MFA enrollment works
- [ ] MFA verification works
- [ ] Session persistence works
- [ ] Logout works
- [ ] Protected routes redirect to login
- [ ] Existing users can reset password

#### 7.2 Rollout Plan

1. **Week 7**: Deploy to staging, test with team
2. **Week 8**: Deploy to production in maintenance mode
3. Run migration script
4. Verify all users migrated
5. Disable maintenance mode
6. Monitor for 24 hours

## Rollback Plan

If issues arise:

1. Revert deployment: `git revert HEAD`
2. Restore database from backup
3. Re-enable sandbox auth
4. Investigate and fix issues
5. Re-attempt migration

## Post-Migration

### Deprecate Sandbox Auth

After 30 days of successful production use:

1. Remove `src/lib/auth.ts`
2. Remove sandbox auth routes
3. Update documentation
4. Archive migration scripts

### Monitoring

Set up alerts for:
- Failed login attempts (>10 per minute)
- Password reset requests (>50 per hour)
- MFA failures (>5 per minute)
- Session creation failures

## Support

For migration issues:
- Supabase Auth docs: https://supabase.com/docs/guides/auth
- Community: https://github.com/supabase/supabase/discussions
- Emergency: devops@shuledesk.com

---

**Migration Lead**: [Name]
**Target Completion**: [Date]
**Status**: Planning
