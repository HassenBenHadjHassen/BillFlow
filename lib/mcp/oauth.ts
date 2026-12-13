import { createHash, timingSafeEqual } from "node:crypto";
import OAuth2Server from "@node-oauth/oauth2-server";
import db from "@/lib/db";
import { MCP_CLIENT_ID, MCP_SCOPE, validMcpScopes, type McpHttpConfig } from "./http-config";

const VERIFICATION_PREFIX = "billflow:mcp:";
const GRANTS = ["authorization_code", "refresh_token"];

export function findMcpOwner(config: McpHttpConfig) {
  return db.user.findFirst({ where: { email: config.ownerEmail, passwordHash: { not: null } }, select: { id: true } });
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function createMcpOAuth(config: McpHttpConfig, endpoint: "authorize" | "token" | "resource") {
  const client = { id: MCP_CLIENT_ID, grants: GRANTS, redirectUris: [config.redirectUri] };
  const namespace = VERIFICATION_PREFIX + digest(JSON.stringify([config.resource, config.clientSecret, config.ownerEmail, config.redirectUri]));
  const identifier = (kind: "code" | "access" | "refresh", value: string) => `${namespace}:${kind}:${digest(value)}`;

  const model: OAuth2Server.AuthorizationCodeModel & OAuth2Server.RefreshTokenModel = {
    async getClient(id, secret) {
      if (id !== client.id) return false;
      if (endpoint === "authorize") return client;
      if (!secret || !timingSafeEqual(Buffer.from(digest(secret)), Buffer.from(digest(config.clientSecret)))) return false;
      return client;
    },
    async validateScope(_user, _client, scope) {
      if (!scope?.length) return [MCP_SCOPE];
      return validMcpScopes(scope) ? scope : false;
    },
    async verifyScope(token, scopes) {
      return scopes.every((scope) => token.scope?.includes(scope));
    },
    async saveAuthorizationCode(code, client, user) {
      const { authorizationCode, expiresAt, ...data } = code;
      await db.verification.create({ data: {
        identifier: identifier("code", authorizationCode), expiresAt, value: JSON.stringify({ ...data, userId: user.id }),
      } });
      return { ...code, client, user };
    },
    async getAuthorizationCode(authorizationCode) {
      const row = await db.verification.findFirst({ where: { identifier: identifier("code", authorizationCode), expiresAt: { gt: new Date() } } });
      if (!row) return false;
      const data = JSON.parse(row.value) as Pick<OAuth2Server.AuthorizationCode, "redirectUri" | "scope" | "codeChallenge" | "codeChallengeMethod"> & { userId: string };
      return { ...data, authorizationCode, expiresAt: row.expiresAt, client, user: { id: data.userId } };
    },
    async revokeAuthorizationCode(code) {
      const consumed = await db.verification.deleteMany({ where: {
        identifier: identifier("code", code.authorizationCode), expiresAt: { gt: new Date() },
      } });
      return consumed.count === 1;
    },
    async saveToken(token, client, user) {
      const owner = await findMcpOwner(config);
      const { accessToken, accessTokenExpiresAt, refreshToken, refreshTokenExpiresAt, scope } = token;
      if (owner?.id !== user.id || !accessToken || !accessTokenExpiresAt || !refreshToken || !refreshTokenExpiresAt) return false;
      const value = JSON.stringify({ userId: user.id, scope, resource: config.resource });
      await db.$transaction([
        db.verification.deleteMany({ where: { identifier: { startsWith: VERIFICATION_PREFIX }, expiresAt: { lte: new Date() } } }),
        db.verification.createMany({ data: [
          { identifier: identifier("access", accessToken), expiresAt: accessTokenExpiresAt, value },
          { identifier: identifier("refresh", refreshToken), expiresAt: refreshTokenExpiresAt, value },
        ] }),
      ]);
      return { accessToken, accessTokenExpiresAt, refreshToken, refreshTokenExpiresAt, scope, client, user };
    },
    async getAccessToken(accessToken) {
      const token = await getToken("access", accessToken);
      return token && { accessToken, accessTokenExpiresAt: token.expiresAt, scope: token.scope, client, user: token.user };
    },
    async getRefreshToken(refreshToken) {
      const token = await getToken("refresh", refreshToken);
      return token && { refreshToken, refreshTokenExpiresAt: token.expiresAt, scope: token.scope, client, user: token.user };
    },
    async revokeToken(token) {
      const consumed = await db.verification.deleteMany({ where: {
        identifier: identifier("refresh", token.refreshToken), expiresAt: { gt: new Date() },
      } });
      return consumed.count === 1;
    },
  };

  async function getToken(kind: "access" | "refresh", value: string) {
    const row = await db.verification.findFirst({ where: { identifier: identifier(kind, value), expiresAt: { gt: new Date() } } });
    if (!row) return false;
    const data = JSON.parse(row.value) as { userId: string; scope: string[]; resource: string };
    if (data.resource !== config.resource || !data.scope?.includes(MCP_SCOPE)) return false;
    const owner = await findMcpOwner(config);
    if (owner?.id !== data.userId) return false;
    return { expiresAt: row.expiresAt, scope: data.scope, user: owner };
  }

  return new OAuth2Server({ model, requirePKCE: true, authorizationCodeLifetime: 300, accessTokenLifetime: 3600 });
}

export function oauthRequest(request: Request, query: URLSearchParams = new URLSearchParams(), body?: URLSearchParams) {
  const headers = new Headers(request.headers);
  if (body && !headers.has("content-length")) headers.set("content-length", String(Buffer.byteLength(body.toString())));
  return new OAuth2Server.Request({
    headers: Object.fromEntries(headers), method: request.method, query: Object.fromEntries(query), body: Object.fromEntries(body ?? []),
  });
}
