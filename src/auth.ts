// Accounts are Supabase Auth (email and password): sign-up, login, logout and password reset happen in
// the browser. The API only checks the access token each request carries.
import type { NextFunction, Request, Response } from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";

// Tokens are signed with the project's asymmetric key (the default for new Supabase projects);
// its public half is published here. jose caches it.
const issuer = `${process.env.SUPABASE_URL}/auth/v1`;
const keys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));

/** 401 unless the request carries a valid access token; puts the user id in res.locals.userId. */
export async function requireUser(req: Request, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
  try {
    if (!token) throw new Error("no token");
    const { payload } = await jwtVerify(token, keys, { issuer, audience: "authenticated" });
    if (!payload.sub) throw new Error("no subject");
    res.locals.userId = payload.sub;
  } catch {
    return res.status(401).json({ error: "Please log in." });
  }
  next();
}
