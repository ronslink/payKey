# Authentication Feature

## Overview
JWT-based authentication for user registration and login.

## Environment Variables
```env
JWT_SECRET=your-super-secret-jwt-key-change-this-in-production
PASSWORD_EMAIL_PROVIDER=RESEND
RESEND_API_KEY=<production secret>
RESEND_FROM_EMAIL=noreply@paydome.co
```

In production, configure the GitHub `PROD` environment with a sending-only Resend key restricted to `paydome.co` as a secret and the password email provider and sender as variables. This override only affects reset codes and password change confirmations. Leave it empty to use the previous `EMAIL_PROVIDER` configuration. Validate the sender and API key before enabling delivery. When configuration is missing, both issuance endpoints return HTTP 503 before looking up an account, and the admin console hides the recovery controls. Authenticated password changes still work. Admin sessions are bound to the current password hash.

## API Endpoints

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| POST | `/auth/register` | Public | Register new user |
| POST | `/auth/login` | Public | Login and get JWT token |
| POST | `/auth/social` | Public | Sign in / register with Google or Apple ID token |
| GET | `/auth/password-reset/status` | Public | Whether recovery email is configured. This does not verify delivery. |
| POST | `/auth/forgot-password` | Public (throttled) | Email a 6-digit password reset code (15 min expiry, anti-enumeration) |
| POST | `/auth/reset-password` | Public (throttled) | Verify 6-digit code (max 5 attempts) and set a new password (min 8 chars) |
| POST | `/auth/change-password` | JWT | Change password while signed in (or set initial password for social accounts) |
| POST | `/api/admin/users/:id/reset-password` | Admin / Super Admin | Trigger a password reset email for a user (audit-logged) |

### Register Request
```json
{
  "email": "user@example.com",
  "password": "SecurePass123!",
  "firstName": "John",
  "lastName": "Doe"
}
```

### Login Request
```json
{
  "email": "user@example.com",
  "password": "SecurePass123!"
}
```

### Response (Both)
```json
{
  "access_token": "eyJhbGciOiJIUzI1NiIs...",
  "user": {
    "id": "uuid",
    "email": "user@example.com",
    "firstName": "John",
    "lastName": "Doe",
    "tier": "FREE"
  }
}
```

## Mobile UI
- **Login Page**: `mobile/lib/features/auth/presentation/pages/login_page.dart`
- **Register Page**: `mobile/lib/features/auth/presentation/pages/register_page.dart`
- **Forgot / Reset Password Page**: `mobile/lib/features/auth/presentation/pages/forgot_password_page.dart`
- **Change Password Dialog**: `mobile/lib/features/settings/widgets/change_password_dialog.dart`

## Database Entities
- `User` - `backend/src/modules/users/entities/user.entity.ts`
- `PasswordResetToken` - `backend/src/modules/auth/entities/password-reset-token.entity.ts` (migration `1784900000000-CreatePasswordResetTokensTable.ts`)

## Current Configuration Status
- ✅ JWT authentication working
- ✅ User registration with email validation
- ✅ Login with case-insensitive email lookup & password verification
- ✅ OAuth (Google & Apple Sign-In)
- ✅ Password Reset (6-digit bcrypt-hashed email code, 15-min TTL, 5 max attempts, 60s resend cooldown, admin trigger)
- ✅ In-app Change Password (Settings → Account → Change Password)
- ✅ Token stored in secure storage (mobile)

## Known Gaps
| Gap | Status |
|-----|--------|
| Email Verification on Signup | ❌ Not implemented |
| Employee Portal PIN Reset | ❌ Not implemented |
