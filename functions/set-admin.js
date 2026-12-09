const { initializeApp, applicationDefault } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");

async function main() {
  const email = process.env.ADMIN_EMAIL;
  if (!email) throw new Error("Set ADMIN_EMAIL to the email address of the administrator account.");
  initializeApp({ credential: applicationDefault() });
  const auth = getAuth();
  const user = await auth.getUserByEmail(email);
  const action = (process.env.ADMIN_ACTION || "grant").toLowerCase();
  const claims = { ...(user.customClaims || {}) };
  if (action === "revoke") delete claims.admin;
  else if (action === "grant") claims.admin = true;
  else throw new Error("ADMIN_ACTION must be grant or revoke.");
  await auth.setCustomUserClaims(user.uid, claims);
  console.log("Admin claim " + action + " applied to " + user.email + ". Ask the user to sign out and sign in again.");
}
main().catch((error) => { console.error(error.message); process.exitCode = 1; });
