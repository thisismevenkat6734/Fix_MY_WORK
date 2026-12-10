# FIX MY WORK

**We Find. They Fix.**

FIX MY WORK is a local-services marketplace with separate customer, professional and administrator experiences. It uses Firebase Authentication, Cloud Firestore, Cloud Functions, Firebase Storage and Firebase Hosting.

## Applications

- Customer: \`/customer/\`
- Professional: \`/worker/\`
- Administrator: \`/admin/\` (requires Firebase Auth custom claim \`admin: true\`)

## Customer features

- Email/password registration, login, logout and password reset.
- More than 100 service categories with search.
- Customer profile, mobile number, service address and optional GPS coordinates.
- Problem description and up to four JPG/PNG/WebP request photos (8 MB maximum each).
- Service request creation and real-time status updates.
- Assigned professional name, rating and phone after acceptance.
- Cancellation while SEARCHING or ACCEPTED.
- Request history, completion photo access, completed-job reviews and support tickets.
- Installable customer PWA and offline application shell.

## Professional features

- Email/password application and professional profile.
- Shared 140+ service catalogue, service areas, service radius, optional GPS location and profile photo.
- New accounts start PENDING and cannot receive requests until approved by an administrator.
- Online/offline availability controlled by a callable backend function.
- Private per-professional request inbox. Before acceptance, the inbox shows only service category, area and problem summary—not customer phone or exact address.
- Atomic request acceptance: the first eligible professional wins.
- Assigned customer details, address and navigation link.
- Controlled status progression: ACCEPTED → WORKER_ON_THE_WAY → ARRIVED → IN_PROGRESS → COMPLETED.
- Optional completion photo upload.
- Release assignment before arrival; the request returns to SEARCHING and is rematched.
- Completed job history.

## Administrator features

- Authentication restricted by Firebase custom claim.
- Professional approval, rejection and suspension.
- Customer and order visibility for operations.
- Support ticket review and resolution.

## Backend behaviour

- Firestore transactions protect first-professional-wins assignment.
- Callable functions enforce authentication, worker approval, service eligibility, assignment ownership and valid status transitions.
- Matching uses service IDs, availability, GPS distance when both sides have coordinates, and the professional's configured radius.
- Professionals coming online receive eligible pending requests.
- Released assignments are rematched.
- SEARCHING requests older than 24 hours are marked EXPIRED.
- Firestore and Storage rules deny access by default and scope records to the owner, assigned professional or administrator.

## Repository layout

\`\`\`
admin/                 Administrator portal
customer/              Customer PWA
worker/                Professional portal
shared/firebase.js     Shared Firebase client initialization
shared/services.js     Shared service catalogue and service ID helper
functions/index.js     Trusted server-side business operations
functions/set-admin.js Trusted first-admin custom-claim bootstrap
firestore.rules        Firestore authorization rules
firestore.indexes.json Composite query indexes
storage.rules          File upload/read authorization rules
storage.cors.json      Browser CORS policy for authenticated photo previews
firebase.json          Hosting, Functions, Firestore and Storage config
.firebaserc            Firebase project selection
\`\`\`

## Firebase setup

The client configuration points to the existing Firebase project \`fixmywork-d83ba\`. Firebase web configuration is public client configuration, not a server secret. Security depends on Authentication, Firestore/Storage rules, callable-function authorization and project controls.

Before deployment:

1. Enable **Authentication → Email/Password** in Firebase Console.
2. Under **Authentication → Settings → Authorized domains**, add `fix-my-work-alpha.vercel.app`, `fix-my-work-thisismevenkat6734.vercel.app` and (for branch previews) `fix-my-work-git-production-hardening-thisismevenkat6734.vercel.app`.
3. Create/enable the Cloud Firestore database.
4. Enable Firebase Storage and confirm the configured bucket is active.
5. Confirm the project is on the **Blaze plan**. Cloud Functions v2 and scheduled functions require billing-enabled configuration; usage may incur charges.
6. Confirm Node.js 22 is available for Functions and deployment to \`asia-south1\` is permitted.
7. Review the legal wording and support operations before accepting public users.

## Deploy

Install Firebase CLI and authenticate with an account that has deployment permissions. Authenticated photo previews use Storage SDK blob reads, so configure the bucket CORS policy once from an authenticated Google Cloud SDK environment:

\`\`\`bash
gsutil cors set storage.cors.json gs://fixmywork-d83ba.firebasestorage.app
firebase login
firebase use fixmywork-d83ba
cd functions
npm install
cd ..
firebase deploy --only firestore:rules,firestore:indexes,storage,functions,hosting
\`\`\`

The scheduled expiry function may ask to enable Cloud Scheduler. Review the associated billing before enabling it.

## Create the first administrator

Create the administrator account in Firebase Authentication first. Then run the trusted Admin SDK bootstrap script from a secure environment with Application Default Credentials configured for this Firebase project:

\`\`\`bash
cd functions
npm install
ADMIN_EMAIL=the-real-admin-account-email npm run set-admin
\`\`\`

Replace the value with the real administrator account email. Never commit service-account JSON, private keys or credentials to this repository. The administrator must sign out and sign in again after the claim is set. To revoke the claim, run:

\`\`\`bash
ADMIN_EMAIL=the-real-admin-account-email ADMIN_ACTION=revoke npm run set-admin
\`\`\`

## Security and production operations

- Never put service-account keys or private API secrets in frontend files.
- Configure API restrictions and Firebase App Check for the actual production domains. Add the real reCAPTCHA v3 site key to `shared/firebase.js` as `appCheckSiteKey`. Only after the site key is configured and legitimate traffic is validated, set `ENFORCE_APP_CHECK=true` in the Functions runtime environment and redeploy Functions. When using Firebase CLI, place `ENFORCE_APP_CHECK=true` in `functions/.env.fixmywork-d83ba` (do not add private secrets to this file). The current code deliberately leaves enforcement off until that project-specific setup is complete, to avoid locking out every user.
- Callable functions currently require Firebase Authentication and enforce role/ownership checks. Configure App Check and enforce it on callable functions after validating legitimate web traffic.
- Deploy the restrictive Firestore and Storage rules. Do not use permissive test rules with real users.
- Test with separate customer, pending professional, approved professional and administrator accounts.
- Test concurrent acceptance with two approved professionals and one SEARCHING request.
- Test worker rejection/suspension, customer cancellation, professional release/rematching, availability changes, upload permissions and expiry.
- Monitor Functions logs, Authentication abuse, Storage usage, Firestore costs and support tickets.
- Review applicable Indian consumer protection, professional licensing, safety, tax and local business requirements for every launch location.

## Important production boundary

The repository now contains the application implementation and deployment configuration. This does **not** prove the live Firebase project has been deployed or that real users have completed acceptance testing. Production launch is not complete until deployment succeeds, the administrator claim is assigned, billing and App Check are configured, indexes finish building, and end-to-end tests pass against the live project. An APPROVED platform profile is not a claim that a professional is background-checked, licensed or guaranteed.

## Order states

\`SEARCHING\`, \`ACCEPTED\`, \`WORKER_ON_THE_WAY\`, \`ARRIVED\`, \`IN_PROGRESS\`, \`COMPLETED\`, \`CANCELLED\`, \`EXPIRED\`.

**FIX MY WORK — We Find. They Fix.**
