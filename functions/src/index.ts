import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { onRequest } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { initializeApp, getApps } from "firebase-admin/app";
import * as crypto from "crypto";
import sgMail from "@sendgrid/mail";

if (getApps().length === 0) initializeApp();
const db = getFirestore();
const sendgridApiKey = defineSecret("SENDGRID_API_KEY");
const alertEmailTo = defineSecret("ALERT_EMAIL_TO");
const alertEmailFrom = defineSecret("ALERT_EMAIL_FROM");
const ipSalt = defineSecret("IP_SALT");
const allowedOrigins = new Set([
  "https://vvscode.net", "https://www.vvscode.net",
  "https://vvscodeweb-c0453.web.app", "https://vvscodeweb-c0453.firebaseapp.com",
  "http://localhost:5000", "http://localhost:3000",
  "http://127.0.0.1:5000", "http://127.0.0.1:3000"
]);
const WINDOW_MS = 10 * 60 * 1000;
const MAX_MESSAGES = 5;

type ContactInput = { name: string; email: string; subject: string; message: string };
type ContactMessage = ContactInput & {
  status?: string; createdAt?: { toDate?: () => Date };
  honeypotHit?: boolean;
};
function cleanInput(value: unknown): ContactInput | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const limits: Record<keyof ContactInput, number> = {name:100, email:254, subject:160, message:5000};
  const output = {} as ContactInput;
  for (const key of Object.keys(limits) as (keyof ContactInput)[]) {
    const field = input[key];
    if (typeof field !== "string") return null;
    const clean = field.trim();
    if (!clean || clean.length > limits[key] || /\u0000/.test(clean)) return null;
    if (key !== "message" && /[\r\n]/.test(clean)) return null;
    output[key] = clean;
  }
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(output.email)) return null;
  return output;
}

export const contactForm = onRequest(
  {secrets:[ipSalt], cors:false, region:"us-west1"},
  async (req, res) => {
    const origin = req.headers.origin;
    res.set("Vary", "Origin");
    res.set("Cache-Control", "no-store");
    if (origin && !allowedOrigins.has(origin)) {
      res.status(403).json({error:"Origin not allowed"}); return;
    }
    if (origin) res.set("Access-Control-Allow-Origin", origin);
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") {res.status(204).send(""); return;}
    if (req.method !== "POST") {res.status(405).json({error:"Method not allowed"}); return;}
    if (!req.is("application/json")) {res.status(415).json({error:"Expected JSON"}); return;}
    if (typeof req.rawBody?.length === "number" && req.rawBody.length > 32000) {
      res.status(413).json({error:"Message too large"}); return;
    }
    if (req.body && typeof req.body.hp === "string" && req.body.hp.trim()) {
      res.status(200).json({ok:true}); return;
    }
    const input = cleanInput(req.body);
    if (!input) {res.status(400).json({error:"Invalid or missing contact fields"}); return;}
    try {
      // Use the platform's resolved client IP, not a user-supplied form field.
      // Store only an HMAC, never the raw IP address.
      const resolvedIp = req.ip || req.socket.remoteAddress || "unknown";
      const ipHash = crypto.createHmac("sha256", ipSalt.value()).update(resolvedIp).digest("hex");
      const limitRef = db.collection("contactRateLimits").doc(ipHash);
      const messageRef = db.collection("contactMessages").doc();
      const now = Date.now();
      const accepted = await db.runTransaction(async transaction => {
        const snapshot = await transaction.get(limitRef);
        const previous = snapshot.data();
        const currentWindow = typeof previous?.windowStart === "number" && now - previous.windowStart < WINDOW_MS;
        const count = currentWindow && typeof previous?.count === "number" ? previous.count : 0;
        if (count >= MAX_MESSAGES) return false;
        transaction.set(limitRef, {
          windowStart: currentWindow ? previous!.windowStart : now,
          count: count + 1,
          expiresAt: new Date(now + WINDOW_MS),
        });
        transaction.create(messageRef, {
          ...input, createdAt: FieldValue.serverTimestamp(),
          status:"received", ipHash, honeypotHit:false,
        });
        return true;
      });
      if (!accepted) {
        res.set("Retry-After", String(WINDOW_MS / 1000));
        res.status(429).json({error:"Too many submissions"}); return;
      }
      // The message is stored. Email notification is asynchronous and tracked separately.
      res.status(200).json({ok:true,messageId:messageRef.id});
    } catch {
      console.error("Contact message could not be stored");
      res.status(500).json({error:"Internal server error"});
    }
  }
);

export const onContactMessageCreated = onDocumentCreated(
  {document:"contactMessages/{docId}", secrets:[sendgridApiKey,alertEmailTo,alertEmailFrom],
    retry:true, region:"us-west1"},
  async event => {
    const docId = event.params.docId;
    const ref = db.collection("contactMessages").doc(docId);
    const snapshot = await ref.get();
    const data = snapshot.data() as ContactMessage | undefined;
    if (!data || data.honeypotHit || data.status === "notification_sent") return;
    const input = cleanInput(data);
    if (!input) {
      await ref.update({status:"invalid"});
      console.warn("Invalid contact document skipped", docId);
      return;
    }
    const text = [
      "New contact message from vvsCode.net",
      "", "Name: " + input.name, "Email: " + input.email,
      "Subject: " + input.subject, "", input.message,
      "", "Reference: " + docId,
    ].join("\n");
    try {
      sgMail.setApiKey(sendgridApiKey.value());
      // Plain text avoids treating visitor-supplied text as markup.
      await sgMail.send({
        to:alertEmailTo.value(),from:alertEmailFrom.value(),
        replyTo:input.email,subject:"Contact: " + input.subject,text,
      });
      await ref.update({status:"notification_sent",notifiedAt:FieldValue.serverTimestamp()});
      console.log("Contact notification accepted by mail provider",docId);
    } catch {
      console.error("Contact notification attempt failed",docId);
      throw new Error("Contact notification failed; retry requested");
    }
  }
);
