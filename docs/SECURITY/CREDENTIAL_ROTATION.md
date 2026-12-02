# Credential Rotation Procedure

> **Historical document — superseded.** The current runtime is Neon PostgreSQL, self-managed Better Auth, Kysely/SQL and private Cloudflare R2. Do not follow Supabase, Drizzle push, or removed bootstrap instructions here. Use `README.md` and `docs/remediation/ENGINEERING_REMEDIATION_REPORT_NEON_BETTER_AUTH_R2_2026-12-02.md`.

## Overview

This document describes the mandatory credential rotation procedure following the discovery that `.env.local` was previously committed to Git history. **All credentials must be considered compromised.**

## Immediate Actions Required

### 1. Database Credentials

```bash
# Generate new database password
openssl rand -base64 32

# Update in Supabase Dashboard:
# Settings → Database → Connection string → Update password

# Update environment variables:
DATABASE_URL=postgresql://postgres:[NEW_PASSWORD]@db.[PROJECT].supabase.co:5432/postgres
DATABASE_URL_UNPOOLED=postgresql://postgres:[NEW_PASSWORD]@db.[PROJECT].supabase.co:5432/postgres
```

### 2. Authentication Secret

```bash
# Generate new AUTH_SECRET (minimum 32 characters)
openssl rand -base64 48

# Update in:
# - .env.local (local development)
# - Vercel environment variables (production/preview)
# - Any CI/CD secrets
```

### 3. API Keys

Rotate all API keys that were in the committed `.env.local`:

- **Beem SMS API**: Generate new keys in Beem dashboard
- **AzamPay credentials**: Contact AzamPay support for new merchant credentials
- **R2 Storage**: Generate new access keys in Cloudflare dashboard

### 4. Webhook Secrets

```bash
# Generate new webhook secrets
openssl rand -hex 32

# Update:
PLATFORM_WEBHOOK_SECRET=[NEW_SECRET]
SCHOOL_WEBHOOK_SECRET=[NEW_SECRET]
```

## Git History Cleanup

### Option 1: BFG Repo-Cleaner (Recommended)

```bash
# Install BFG
brew install bfg  # macOS
# or download from https://rtyley.github.io/bfg-repo-cleaner/

# Remove .env.local from all history
bfg --delete-files .env.local

# Clean up
git reflog expire --expire=now --all
git gc --prune=now --aggressive

# Force push (coordinate with team!)
git push --force --all
git push --force --tags
```

### Option 2: git-filter-repo

```bash
# Install git-filter-repo
pip install git-filter-repo

# Remove file from history
git filter-repo --path .env.local --invert-paths

# Force push
git push --force --all
```

**Warning**: History rewriting requires all team members to re-clone the repository.

## Verification Checklist

After rotation, verify:

- [ ] Database connections work with new credentials
- [ ] Authentication flows work (login, logout, password reset)
- [ ] SMS sending works with new Beem credentials
- [ ] Payment processing works with new AzamPay credentials
- [ ] File uploads work with new R2 credentials
- [ ] Webhooks are received and validated
- [ ] No old credentials remain in:
  - [ ] Environment variables
  - [ ] CI/CD secrets
  - [ ] Documentation
  - [ ] Code comments

## Ongoing Prevention

### 1. Secret Scanning

Enable GitHub secret scanning:
- Settings → Code security and analysis → Secret scanning
- Enable "Push protection"

### 2. Pre-commit Hooks

Install Gitleaks:

```bash
# Install gitleaks
brew install gitleaks  # macOS
# or: go install github.com/gitleaks/gitleaks/v8@latest

# Create .pre-commit-config.yaml
cat > .pre-commit-config.yaml << 'EOF'
repos:
  - repo: https://github.com/gitleaks/gitleaks
    rev: v8.18.0
    hooks:
      - id: gitleaks
EOF

# Install pre-commit
pip install pre-commit
pre-commit install
```

### 3. Environment Variable Management

- Never commit `.env*` files (already in `.gitignore`)
- Use a secrets manager for production (e.g., Vercel, Doppler, 1Password)
- Document required environment variables in `.env.example` (without values)

### 4. Regular Audits

Run monthly credential audits:

```bash
# Scan entire repository
gitleaks detect --source . --verbose

# Scan Git history
gitleaks detect --source . --log-opts="--all"
```

## Incident Response

If credentials are accidentally committed:

1. **Immediately** rotate the affected credentials
2. Remove from working directory: `rm .env.local`
3. Reset Git state: `git reset --hard HEAD`
4. Follow Git history cleanup procedure above
5. Notify team members
6. Document incident in security log

## Contact

For security incidents or questions:
- Security team: security@shuledesk.com
- Emergency: +255 XXX XXX XXX

---

**Last Updated**: 2026-12-02
**Next Review**: 2027-01-02
