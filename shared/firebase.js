import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { getFunctions } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-functions.js";
import { getStorage } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-storage.js";
import { initializeAppCheck, ReCaptchaV3Provider } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app-check.js";

const firebaseConfig = {
  apiKey: "AIzaSyCP8DGLQMXPUsv_p2zQ-NLkziwPQe1XkgU",
  authDomain: "fixmywork-d83ba.firebaseapp.com",
  projectId: "fixmywork-d83ba",
  storageBucket: "fixmywork-d83ba.firebasestorage.app",
  messagingSenderId: "207313302232",
  appId: "1:207313302232:web:73055348982ad84abeddad",
  // Set the real Firebase App Check reCAPTCHA v3 site key before enabling enforcement.
  appCheckSiteKey: ""
};
const app = initializeApp(firebaseConfig);
export const appCheck = firebaseConfig.appCheckSiteKey
  ? initializeAppCheck(app, { provider: new ReCaptchaV3Provider(firebaseConfig.appCheckSiteKey), isTokenAutoRefreshEnabled: true })
  : null;
export const auth = getAuth(app);
export const db = getFirestore(app);
export const functions = getFunctions(app, "asia-south1");
export const storage = getStorage(app);
export default app;
