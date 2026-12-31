import { jwtVerify } from "jose";
import type { FastifyReply, FastifyRequest } from "fastify";
import { HttpError } from "./errors.js";

export const AUDIENCE = "metasell-api";

export interface AuthContext {
  userId: string;
  orgId: string;
  roleId: string;
  permissions: string[];
}

declare module "fastify" {
  interface FastifyRequest {
    auth?: AuthContext;
    rawBody?: Buffer;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Bearer JWT (HS256, aud = metasell-api). Claims: sub, org_id, role_id, permissions[]. */
export async function authenticate(authHeader: string | undefined, secret: string): Promise<AuthContext> {
  if (!authHeader?.startsWith("Bearer ")) throw new HttpError(401, "unauthorized");
  let payload: Record<string, unknown>;
  try {
    ({ payload } = await jwtVerify(authHeader.slice(7), new TextEncoder().encode(secret), {
      audience: AUDIENCE,
      algorithms: ["HS256"],
    }));
  } catch {
    throw new HttpError(401, "unauthorized");
  }
  const { sub, org_id, role_id, permissions } = payload as Record<string, unknown>;
  if (
    typeof sub !== "string" || !UUID_RE.test(sub) ||
    typeof org_id !== "string" || !UUID_RE.test(org_id) ||
    typeof role_id !== "string" || !UUID_RE.test(role_id) ||
    !Array.isArray(permissions) || !permissions.every((p) => typeof p === "string")
  ) {
    throw new HttpError(401, "unauthorized", "malformed token claims");
  }
  return { userId: sub, orgId: org_id, roleId: role_id, permissions: permissions as string[] };
}

export function requirePermission(permission: string) {
  return async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    if (!req.auth) throw new HttpError(401, "unauthorized");
    if (!req.auth.permissions.includes(permission)) throw new HttpError(403, "forbidden", `missing ${permission}`);
  };
}
