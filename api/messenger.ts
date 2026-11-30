// Vercel function: GET/POST /api/messenger, the webhook for the Disenyo Facebook Page.
// All logic lives in inquiry-app/server/messenger.ts; this file only wires it to the environment.
import { waitUntil } from '@vercel/functions';
import { messengerHandlerFromEnv } from '../inquiry-app/server/fromEnv.js';

let handler: ((request: Request) => Promise<Response>) | undefined;

function getHandler(): (request: Request) => Promise<Response> {
  // waitUntil lets the reply finish after Meta gets its answer (it wants one within 5 seconds).
  handler ??= messengerHandlerFromEnv(process.env, (work) => waitUntil(work));
  return handler;
}

export function GET(request: Request): Promise<Response> {
  return getHandler()(request);
}

export function POST(request: Request): Promise<Response> {
  return getHandler()(request);
}
