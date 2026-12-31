import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { createHandlers } from './core.mjs';
import { createFirestoreStore } from './firestore.mjs';
import { sendMail } from './resend.mjs';

const PROJECT = 'vvscodeweb-c0453';
const APP_NAME = 'vvscode-intake-vercel';
let store;

function getStore() {
  if (store) return store;
  const credentials = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '{}');
  if (credentials.project_id !== PROJECT || !credentials.client_email || !credentials.private_key) {
    throw new Error('Invalid intake service account configuration');
  }
  const app = getApps().find(item => item.name === APP_NAME) ||
    initializeApp({ projectId: PROJECT, credential: cert({
      projectId: credentials.project_id, clientEmail: credentials.client_email, privateKey: credentials.private_key
    }) }, APP_NAME);
  store = createFirestoreStore(getFirestore(app), FieldValue);
  return store;
}

function getConfig() {
  return {
    ipSalt: process.env.IP_SALT, cronSecret: process.env.CRON_SECRET,
    resendApiKey: process.env.RESEND_API_KEY,
    alertEmailTo: process.env.ALERT_EMAIL_TO, alertEmailFrom: process.env.ALERT_EMAIL_FROM
  };
}

export const handlers = createHandlers({ getStore, getConfig, sendMail });
