import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { createHandlers } from './core.mjs';
import { createFirestoreStore } from './firestore.mjs';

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
    sendGridApiKey: process.env.SENDGRID_API_KEY,
    alertEmailTo: process.env.ALERT_EMAIL_TO, alertEmailFrom: process.env.ALERT_EMAIL_FROM
  };
}

async function sendMail(mail, apiKey) {
  // Never log provider response bodies (they may include visitor content).
  const response = await fetch('https://api.sendgrid.com/v3/mail/send', {
    method: 'POST', signal: AbortSignal.timeout(5000),
    headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: mail.to }] }],
      from: { email: mail.from }, reply_to: { email: mail.replyTo }, subject: mail.subject,
      content: [{ type: 'text/plain', value: mail.text }]
    })
  });
  if (response.status !== 202) throw new Error('Email provider did not accept notification');
}

export const handlers = createHandlers({ getStore, getConfig, sendMail });
